/**
 * Planning runs and drafts over HTTP (§9.1, §13.3), with a temporary data
 * folder and the fake runtime: start a planning run, submit its draft with
 * the run token, read, accept and discard it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Draft,
  type DraftTicket,
  type GlobalConfig,
  permissionWait,
  type Run,
  type Ticket,
} from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Dispatcher } from "../dispatch/dispatcher.ts";
import { agentEngineUrl } from "../dispatch/engine-url.ts";
import { plainGit } from "../dispatch/git.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { type EngineServer, startServer } from "./server.ts";

const TOKEN = "human-token-0123456789";
const NOW = new Date("2026-12-01T12:00:00Z");

let dir: string;
let configDir: string;
let store: Store;
let server: EngineServer;
let runtime: FakeRuntime;
let nodes: NodesService;
let dispatcher: Dispatcher;

const TICKET_7 = (deps = "") =>
  [
    "---",
    "key: DASH-7",
    "type: task",
    "title: Existing",
    "status: todo",
    ...(deps ? [`depends_on: [${deps}]`] : []),
    "created: 2026-11-30T10:00:00Z",
    "updated: 2026-11-30T10:00:00Z",
    "---",
    "",
  ].join("\n");

/** The node's git, through `exec`: a home folder, and `fail` failing. */
function git(fail?: string) {
  return (_node: string, argv: string[]) => {
    if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
    if (fail && argv.includes(fail)) return { code: 1, stderr: "no route" };
    return {};
  };
}

async function open(
  global: GlobalConfig = {},
  ticket7 = TICKET_7(),
  more: Record<string, string> = {},
  onError?: () => void,
): Promise<void> {
  dir = await tempDir();
  configDir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
  );
  await writeFile(join(dir, "projects/dash/tickets/DASH-7.md"), ticket7);
  for (const [key, file] of Object.entries(more)) {
    await writeFile(join(dir, `projects/dash/tickets/${key}.md`), file);
  }
  const config: GlobalConfig = {
    worktree_root: "/work",
    agents: { planner: { argv: ["fake-planner"] } },
    ...global,
  };
  store = await Store.open({ dataDir: dir, global: config, watch: false });
  const topology = Topology.fromConfig(config);
  runtime = new FakeRuntime({ topology }).onExec(git());
  nodes = new NodesService(topology, runtime, { now: () => NOW });
  dispatcher = new Dispatcher({
    store,
    runtime,
    nodes,
    configDir,
    engineUrl: (node) =>
      agentEngineUrl(topology, node, {
        publicUrl: config.public_url,
        listenUrl: server.url.origin,
      }),
    now: () => NOW,
    onError: () => {},
  });
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    runtime,
    nodes,
    now: () => NOW,
    dispatcher,
    ...(onError ? { onError } : {}),
  });
}

beforeEach(() => {
  dir = "";
  configDir = "";
});
afterEach(() => cleanup());
async function cleanup(): Promise<void> {
  await dispatcher?.stop();
  await server?.stop();
  await store?.close();
  if (dir) await removeDir(dir);
  if (configDir) await removeDir(configDir);
  dir = "";
  configDir = "";
}

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  status = 200,
  token = TOKEN,
): Promise<T> {
  const response = await fetch(new URL(path, server.url), {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await response.json()) as T;
  if (response.status !== status) {
    throw new Error(
      `${method} ${path}: ${response.status}, expected ${status}: ${JSON.stringify(json)}`,
    );
  }
  return json;
}

const DRAFT: { tickets: DraftTicket[] } = {
  tickets: [
    {
      ref: "health",
      type: "story",
      title: "Add a health check",
      body: "Expose it.\n\n## Acceptance criteria\n\n- [ ] `GET /health` answers 200\n",
      labels: ["api"],
      children: [
        { ref: "endpoint", type: "task", title: "Add /health", body: "", depends_on: ["DASH-7"] },
        {
          ref: "docs",
          type: "task",
          title: "Document /health",
          body: "",
          depends_on: ["endpoint"],
        },
        { ref: "later", type: "task", title: "Maybe later", body: "", checked: false },
      ],
    },
  ],
};

/** Starts a planning run; returns it and its token from the terminal's environment. */
async function plan(
  prompt = "Add a health check\n\nWith docs.",
): Promise<{ run: Run; token: string }> {
  const { run } = await call<{ run: Run }>("POST", "/v1/projects/dash/plan", { prompt }, 201);
  const start = runtime.callsOf("start").at(-1);
  return { run, token: start?.options.env?.BOARD_TOKEN as string };
}

describe("POST /v1/projects/:slug/plan", () => {
  test("starts a planner in a worktree of its own, with the request in .board/request.md", async () => {
    await open();
    const { run, token } = await plan();
    expect(run).toMatchObject({
      kind: "plan",
      project: "dash",
      ticket: null,
      profile: "planner",
      node: "self",
      state: "working",
      worktree: `/work/dash/plan-${run.id}`,
      branch: null,
      prompt: "Add a health check\n\nWith docs.",
      // Planning runs are read-only (§7.12).
      permissions: { sets: ["readonly"], pre_approved: [], enforced: false },
    });
    expect(token).toMatch(/.{20,}/);
    const execs = runtime.callsOf("exec").map((c) => plainGit(c.argv));
    expect(execs).toContainEqual([
      "git",
      "-C",
      "~/.herdr-board/repos/dash".replace("~", "/home/dev"),
      "worktree",
      "add",
      "--detach",
      `/work/dash/plan-${run.id}`,
      "origin/main",
    ]);
    const write = execs.find(
      (a) => a[0] === "sh" && a.includes(".board/request.md") && a.length === 7,
    );
    expect(write?.slice(4)).toEqual([
      `/work/dash/plan-${run.id}`,
      ".board/request.md",
      "# Request\n\nAdd a health check\n\nWith docs.\n",
    ]);
    const [start] = runtime.callsOf("start");
    expect(start?.argv[0]).toBe("fake-planner");
    expect(start?.argv.at(-1)).toContain('board draft submit --file "$TMPDIR/draft.json"');
    expect(start?.argv.at(-1)).toContain("Read `.board/request.md`");
    expect(start?.options).toMatchObject({
      cwd: `/work/dash/plan-${run.id}`,
      labels: {
        "board.run": run.id,
        "board.project": "dash",
        "herdr.space": "board-dash",
        "herdr.tab": "plan",
      },
      env: { BOARD_RUN: run.id, BOARD_TICKET: "" },
    });
    expect(start?.options.labels?.["board.ticket"]).toBeUndefined();
  });

  test("needs a prompt and a known project", async () => {
    await open();
    await call("POST", "/v1/projects/dash/plan", { prompt: " " }, 400);
    await call("POST", "/v1/projects/nope/plan", { prompt: "x" }, 404);
  });

  test("counts against max_agents: a full project refuses another", async () => {
    await open({ max_agents: 1 });
    await plan();
    const error = await call<{ error: { code: string } }>(
      "POST",
      "/v1/projects/dash/plan",
      { prompt: "Another" },
      409,
    );
    expect(error.error.code).toBe("at_capacity");
    expect(store.runs()).toHaveLength(1);
  });

  test("takes turns with dispatcher passes and restarts, so only one of them gets the last slot", async () => {
    const ticket = (key: string, status: string) =>
      [
        "---",
        `key: ${key}`,
        "type: task",
        `title: Ticket ${key}`,
        `status: ${status}`,
        "created: 2026-11-30T10:00:00Z",
        "updated: 2026-11-30T10:00:00Z",
        "---",
        "Do it.",
        "",
      ].join("\n");
    await open({ max_agents: 1 }, TICKET_7(), {
      "DASH-8": ticket("DASH-8", "refined"),
      "DASH-9": ticket("DASH-9", "in_progress"),
    });
    const failed = await store.writeRun({
      id: "r_old",
      kind: "implement",
      project: "dash",
      ticket: "DASH-9",
      profile: "implementer",
      node: "self",
      terminal: null,
      worktree: "/work/dash/DASH-9",
      branch: "board/DASH-9",
      state: "failed",
      error: "it stopped",
      started_at: "2026-12-01T11:00:00Z",
      ended_at: "2026-12-01T11:30:00Z",
    });
    // Hold every run's recording, so that each start has checked the limits
    // before any of them is recorded, unless they take turns.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writeRun = store.writeRun.bind(store);
    store.writeRun = async (...args) => {
      await held;
      return writeRun(...args);
    };
    const planned = fetch(new URL("/v1/projects/dash/plan", server.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Plan it" }),
    });
    await Bun.sleep(20);
    const passed = dispatcher.pass();
    const restarted = dispatcher.restart(failed).catch((error: unknown) => error);
    await Bun.sleep(20);
    release();
    const response = await planned;
    await passed;
    const restart = await restarted;
    expect(response.status).toBe(201);
    const active = store.runs().filter((r) => r.state === "starting" || r.state === "working");
    expect(active.map((r) => r.kind)).toEqual(["plan"]);
    expect(store.ticket("dash", "DASH-8")?.status).toBe("refined");
    expect(restart).toMatchObject({ code: "at_capacity" });
  });

  test("a checkout that fails fails the run with its error", async () => {
    await open();
    runtime.onExec(git("fetch"));
    const { run } = await call<{ run: Run }>(
      "POST",
      "/v1/projects/dash/plan",
      { prompt: "x" },
      201,
    );
    expect(run).toMatchObject({ state: "failed", ended_at: NOW.toISOString() });
    expect(run.error).toContain("fetch on self failed for the remote origin");
    expect(run.error).toContain("no route");
    const items = inboxItems(store, NOW).map((i) => [i.kind, i.run]);
    expect(items).toContainEqual(["agent_stopped", run.id]);
  });

  test("a worker gets BOARD_URL from public_url, and fails with only a loopback one (§7.6)", async () => {
    const workers = {
      default_node: "gpu-box",
      nodes: { self: { roles: ["control" as const] }, "gpu-box": { roles: ["worker" as const] } },
    };
    await open(workers);
    const { run } = await call<{ run: Run }>(
      "POST",
      "/v1/projects/dash/plan",
      { prompt: "x" },
      201,
    );
    expect(run).toMatchObject({ state: "failed", node: "gpu-box" });
    expect(run.error).toContain(`can't reach the engine at ${server.url.origin}`);
    expect(runtime.callsOf("start")).toEqual([]);
    await cleanup();

    await open({ ...workers, public_url: "https://homelab.example:7317/" });
    const started = await call<{ run: Run }>(
      "POST",
      "/v1/projects/dash/plan",
      { prompt: "x" },
      201,
    );
    expect(started.run.state).toBe("working");
    expect(runtime.callsOf("start")[0]?.options.env?.BOARD_URL).toBe(
      "https://homelab.example:7317",
    );
  });

  test("a node that isn't a worker can't plan", async () => {
    await open({ nodes: { self: { roles: ["control"] } } });
    const error = await call<{ error: { code: string } }>(
      "POST",
      "/v1/projects/dash/plan",
      { prompt: "x" },
      503,
    );
    expect(error.error.code).toBe("node_unavailable");
  });
});

describe("POST /v1/drafts (board draft submit)", () => {
  test("stores the draft for the planning run and shows it in the inbox", async () => {
    await open();
    const { run, token } = await plan();
    const { draft } = await call<{ draft: Draft; run: Run }>(
      "POST",
      "/v1/drafts",
      DRAFT,
      201,
      token,
    );
    expect(draft).toMatchObject({
      id: "2026-12-01-add-a-health-check",
      project: "dash",
      run: run.id,
      prompt: "Add a health check\n\nWith docs.",
      created: NOW.toISOString(),
      tickets: DRAFT.tickets,
    });
    const file = JSON.parse(
      await readFile(join(dir, `projects/dash/drafts/${draft.id}.json`), "utf8"),
    );
    expect(file).toEqual(draft);
    expect(store.run(run.id)).toMatchObject({
      submitted_at: NOW.toISOString(),
      summary: `draft ${draft.id}: 4 tickets`,
    });
    const { items } = await call<{ items: { kind: string; draft?: string; title: string }[] }>(
      "GET",
      "/v1/inbox",
    );
    expect(items.find((i) => i.kind === "draft")).toMatchObject({
      draft: draft.id,
      title: "Add a health check",
    });
    expect(await call<{ draft: Draft }>("GET", `/v1/drafts/${draft.id}`)).toEqual({ draft });
    // One draft per run.
    const again = await call<{ error: { code: string } }>("POST", "/v1/drafts", DRAFT, 409, token);
    expect(again.error.code).toBe("already_submitted");
  });

  test("refuses the human token, an invalid draft, a cycle and an unknown key", async () => {
    await open();
    const { token } = await plan();
    const human = await call<{ error: { code: string } }>("POST", "/v1/drafts", DRAFT, 403);
    expect(human.error.code).toBe("run_token_required");
    const bad = await call<{ error: { code: string; details: { problems: unknown[] } } }>(
      "POST",
      "/v1/drafts",
      { tickets: [{ ref: "x", type: "task", title: "X", body: "", extra: 1 }] },
      400,
      token,
    );
    expect(bad.error.code).toBe("invalid_draft");
    const cycle = await call<{ error: { details: { problems: { message: string }[] } } }>(
      "POST",
      "/v1/drafts",
      {
        tickets: [
          { ref: "a", type: "task", title: "A", body: "", depends_on: ["b", "DASH-99"] },
          { ref: "b", type: "task", title: "B", body: "", depends_on: ["a"] },
        ],
      },
      400,
      token,
    );
    expect(cycle.error.details.problems.map((p) => p.message)).toEqual([
      "no ticket DASH-99 in the project",
      "the dependencies have a cycle: a → b → a",
    ]);
    // Nothing was stored; the run may still submit.
    expect(store.drafts("dash")).toEqual([]);
    await call("POST", "/v1/drafts", DRAFT, 201, token);
  });

  test("an implementation run's token can't submit a draft", async () => {
    await open();
    const run = await store.writeRun(
      {
        id: "r_impl",
        kind: "implement",
        project: "dash",
        ticket: "DASH-7",
        profile: "implementer",
        node: "self",
        terminal: null,
        worktree: null,
        branch: null,
        state: "starting",
        started_at: NOW.toISOString(),
        ended_at: null,
      },
      { token: "impl-token-0123456789" },
    );
    const error = await call<{ error: { code: string } }>(
      "POST",
      "/v1/drafts",
      DRAFT,
      403,
      "impl-token-0123456789",
    );
    expect(error.error.code).toBe("not_submittable");
    expect(run.kind).toBe("implement");
  });
});

describe("accepting and discarding drafts", () => {
  async function submitted(): Promise<{ draft: Draft; run: Run }> {
    const { run, token } = await plan();
    const { draft } = await call<{ draft: Draft }>("POST", "/v1/drafts", DRAFT, 201, token);
    return { draft, run };
  }

  test("accept creates the checked tickets in todo, keeping structure and dependencies", async () => {
    await open();
    const { draft, run } = await submitted();
    const answer = await call<{ tickets: Ticket[]; keys: Record<string, string> }>(
      "POST",
      `/v1/drafts/${draft.id}/accept`,
    );
    expect(answer.keys).toEqual({ health: "DASH-8", endpoint: "DASH-9", docs: "DASH-10" });
    expect(
      answer.tickets.map((t) => [t.key, t.type, t.status, t.parent ?? null, t.depends_on ?? []]),
    ).toEqual([
      ["DASH-8", "story", "todo", null, []],
      ["DASH-9", "task", "todo", "DASH-8", ["DASH-7"]],
      ["DASH-10", "task", "todo", "DASH-8", ["DASH-9"]],
    ]);
    expect(store.ticket("dash", "DASH-8")).toMatchObject({
      labels: ["api"],
      body: DRAFT.tickets[0]?.body,
    });
    expect(store.drafts("dash")).toEqual([]);
    await call("GET", `/v1/drafts/${draft.id}`, undefined, 404);
    expect(inboxItems(store, NOW).some((i) => i.kind === "draft")).toBe(false);
    // The planning run's worktree goes.
    const deadline = Date.now() + 2000;
    const removed = () =>
      runtime
        .callsOf("exec")
        .some(
          (c) =>
            c.argv[0] === "sh" &&
            c.argv.includes(`/work/dash/plan-${run.id}`) &&
            c.argv[2]?.includes("worktree remove"),
        );
    while (!removed() && Date.now() < deadline) await Bun.sleep(10);
    expect(removed()).toBe(true);
    // Accepting twice finds nothing.
    await call("POST", `/v1/drafts/${draft.id}/accept`, undefined, 404);
  });

  test("a write that fails partway takes back the tickets, so a retry makes each once", async () => {
    await open({}, TICKET_7(), {}, () => {});
    const { draft } = await submitted();
    // The second ticket's write fails, after the first is written.
    const internals = store as unknown as {
      putTicket: (slug: string, ticket: Ticket, author: string) => Promise<void>;
    };
    const putTicket = internals.putTicket.bind(store);
    let writes = 0;
    internals.putTicket = async (...args) => {
      if (++writes === 2) throw new Error("disk full");
      return putTicket(...args);
    };
    await call("POST", `/v1/drafts/${draft.id}/accept`, undefined, 500);
    expect(store.tickets("dash").map((t) => t.key)).toEqual(["DASH-7"]);
    expect(await Bun.file(join(dir, "projects/dash/tickets/DASH-8.md")).exists()).toBe(false);
    expect(store.drafts("dash").map((d) => d.id)).toEqual([draft.id]);
    // The retry makes the tickets once, under new keys (the old ones are used up).
    internals.putTicket = putTicket;
    const { tickets } = await call<{ tickets: Ticket[] }>("POST", `/v1/drafts/${draft.id}/accept`);
    expect(tickets.map((t) => t.key)).toEqual(["DASH-10", "DASH-11", "DASH-12"]);
    expect(store.tickets("dash").map((t) => t.title)).toEqual([
      "Existing",
      "Add a health check",
      "Add /health",
      "Document /health",
    ]);
    expect(store.drafts("dash")).toEqual([]);
  });

  test("when taking the tickets back fails too, the draft is deleted with both errors", async () => {
    await open({}, TICKET_7(), {}, () => {});
    const { draft } = await submitted();
    const internals = store as unknown as {
      putTicket: (slug: string, ticket: Ticket, author: string) => Promise<void>;
      unwriteTickets: () => Promise<void>;
    };
    const putTicket = internals.putTicket.bind(store);
    let writes = 0;
    internals.putTicket = async (...args) => {
      if (++writes === 2) throw new Error("disk full");
      return putTicket(...args);
    };
    internals.unwriteTickets = async () => {
      throw new Error("read-only file system");
    };
    const existing = store.ticket("dash", "DASH-7") as Ticket;
    const make = (keys: string[]) => keys.map((key) => ({ ...existing, key, title: key }));
    const accept = store.acceptDraft("dash", draft.id, () => ({ count: 2, make }), "human");
    await expect(accept).rejects.toThrow(
      `disk full; taking back the tickets written failed too (read-only file system), so draft ${draft.id} is deleted`,
    );
    // The first ticket stays; the draft is gone, so no retry can make it twice.
    expect(store.tickets("dash").map((t) => t.key)).toEqual(["DASH-7", "DASH-8"]);
    expect(store.drafts("dash")).toEqual([]);
    expect(await Bun.file(join(dir, `projects/dash/drafts/${draft.id}.json`)).exists()).toBe(false);
  });

  test("accept takes the person's edits: titles, bodies, checks and dependencies", async () => {
    await open();
    const { draft } = await submitted();
    const edited = structuredClone(DRAFT.tickets);
    const story = edited[0] as DraftTicket;
    const children = story.children as DraftTicket[];
    story.title = "Health check";
    (children[1] as DraftTicket).depends_on = [];
    (children[2] as DraftTicket).checked = true;
    const { tickets } = await call<{ tickets: Ticket[] }>("POST", `/v1/drafts/${draft.id}/accept`, {
      tickets: edited,
    });
    expect(tickets.map((t) => [t.key, t.title, t.depends_on ?? []])).toEqual([
      ["DASH-8", "Health check", []],
      ["DASH-9", "Add /health", ["DASH-7"]],
      ["DASH-10", "Document /health", []],
      ["DASH-11", "Maybe later", []],
    ]);
  });

  test("accepting never creates a dependency cycle, and uses up no key when refused", async () => {
    // DASH-7 already names DASH-9, the key `endpoint` would get, which
    // depends on DASH-7.
    await open({}, TICKET_7("DASH-9"));
    const { draft } = await submitted();
    const error = await call<{
      error: { code: string; details: { problems: { message: string }[] } };
    }>("POST", `/v1/drafts/${draft.id}/accept`, {}, 400);
    expect(error.error.code).toBe("invalid_draft");
    expect(error.error.details.problems[0]?.message).toBe(
      "the dependencies would have a cycle: DASH-9 → DASH-7 → DASH-9",
    );
    expect(store.tickets("dash").map((t) => t.key)).toEqual(["DASH-7"]);
    expect(store.drafts("dash")).toHaveLength(1);
    // Edited without that dependency, it is accepted, from the next key.
    const edited = structuredClone(DRAFT.tickets);
    (((edited[0] as DraftTicket).children as DraftTicket[])[0] as DraftTicket).depends_on = [];
    const { tickets } = await call<{ tickets: Ticket[] }>("POST", `/v1/drafts/${draft.id}/accept`, {
      tickets: edited,
    });
    expect(tickets.map((t) => t.key)).toEqual(["DASH-8", "DASH-9", "DASH-10"]);
  });

  test("accept skips keys a hand-made ticket file already has", async () => {
    await open();
    const { draft } = await submitted();
    await writeFile(
      join(dir, "projects/dash/tickets/DASH-9.md"),
      TICKET_7().replace("DASH-7", "DASH-9").replace("Existing", "By hand"),
    );
    const { tickets } = await call<{ tickets: Ticket[] }>("POST", `/v1/drafts/${draft.id}/accept`);
    expect(tickets.map((t) => t.key)).toEqual(["DASH-10", "DASH-11", "DASH-12"]);
    expect(store.ticket("dash", "DASH-9")?.title).toBe("By hand");
  });

  test("accept refuses a draft with nothing checked and other fields", async () => {
    await open();
    const { draft } = await submitted();
    const none = structuredClone(DRAFT.tickets).map((t) => ({
      ...t,
      checked: false,
      children: [],
    }));
    await call("POST", `/v1/drafts/${draft.id}/accept`, { tickets: none }, 400);
    await call("POST", `/v1/drafts/${draft.id}/accept`, { title: "x" }, 400);
    expect(store.drafts("dash")).toHaveLength(1);
  });

  test("discard deletes the draft and creates nothing", async () => {
    await open();
    const { draft } = await submitted();
    expect(await call("DELETE", `/v1/drafts/${draft.id}`)).toEqual({ id: draft.id, deleted: true });
    expect(store.drafts("dash")).toEqual([]);
    expect(store.tickets("dash").map((t) => t.key)).toEqual(["DASH-7"]);
    await call("DELETE", `/v1/drafts/${draft.id}`, undefined, 404);
  });
});

describe("a draft's permission sets (§9.1, §7.12)", () => {
  const SETS: GlobalConfig = {
    permissions: {
      registries: { network: ["registry.npmjs.org"] },
      mail: { skills: ["mail"] },
    },
  };
  const ASKING: { tickets: DraftTicket[] } = {
    tickets: [
      {
        ref: "report",
        type: "task",
        title: "Send the report",
        body: "",
        permissions: [{ set: "mail", reason: "it mails the team" }],
      },
      {
        ref: "client",
        type: "task",
        title: "Add the client",
        body: "",
        permissions: [{ set: "registries", reason: "install the client" }],
      },
    ],
  };

  test("submit keeps them; accept writes them asked by the run, granting nothing", async () => {
    await open(SETS);
    const { run, token } = await plan();
    const { draft } = await call<{ draft: Draft }>("POST", "/v1/drafts", ASKING, 201, token);
    expect(draft.tickets.map((t) => t.permissions)).toEqual([
      [{ set: "mail", reason: "it mails the team" }],
      [{ set: "registries", reason: "install the client" }],
    ]);
    expect(store.draft(draft.id)?.tickets[0]?.permissions).toEqual([
      { set: "mail", reason: "it mails the team" },
    ]);
    const { tickets } = await call<{ tickets: Ticket[] }>("POST", `/v1/drafts/${draft.id}/accept`);
    expect(tickets.map((t) => [t.key, t.permissions])).toEqual([
      ["DASH-8", [{ set: "mail", by: `agent:${run.id}`, reason: "it mails the team" }]],
      ["DASH-9", [{ set: "registries", by: `agent:${run.id}`, reason: "install the client" }]],
    ]);
    // Accepting grants nothing: each ticket waits for the person's sign-off.
    const project = store.project("dash");
    if (!project) throw new Error("no project");
    for (const key of ["DASH-8", "DASH-9"]) {
      const ticket = store.ticket("dash", key);
      expect(ticket?.permissions).toBeDefined();
      expect(permissionWait(ticket ?? {}, store.global, project)).toMatch(/sign-off/);
    }
  });

  test("an accepting edit may drop a set, not add one or reword its reason", async () => {
    await open(SETS);
    const { run, token } = await plan();
    const { draft } = await call<{ draft: Draft }>("POST", "/v1/drafts", ASKING, 201, token);
    const added = structuredClone(ASKING.tickets);
    (added[0] as DraftTicket).permissions = [
      { set: "mail", reason: "it mails the team" },
      { set: "registries", reason: "the person's" },
    ];
    const refused = await call<{ error: { code: string; details: { problems: unknown[] } } }>(
      "POST",
      `/v1/drafts/${draft.id}/accept`,
      { tickets: added },
      400,
    );
    expect(refused.error.code).toBe("invalid_draft");
    expect(refused.error.details.problems).toEqual([
      {
        field: "report.permissions",
        message:
          "the draft doesn't ask for registries here: ask for it on the ticket once it exists",
      },
    ]);
    const edited = structuredClone(ASKING.tickets);
    delete (edited[0] as DraftTicket).permissions;
    (edited[1] as DraftTicket).permissions = [{ set: "registries", reason: "reworded" }];
    const reworded = await call<{ error: { code: string; details: { problems: unknown[] } } }>(
      "POST",
      `/v1/drafts/${draft.id}/accept`,
      { tickets: edited },
      400,
    );
    expect(reworded.error.code).toBe("invalid_draft");
    expect(reworded.error.details.problems).toEqual([
      {
        field: `${(edited[1] as DraftTicket).ref}.permissions`,
        message:
          'the draft asks for registries because "install the client": an edit may drop it but not reword its reason',
      },
    ]);
    (edited[1] as DraftTicket).permissions = [{ set: "registries", reason: "install the client" }];
    const { tickets } = await call<{ tickets: Ticket[] }>("POST", `/v1/drafts/${draft.id}/accept`, {
      tickets: edited,
    });
    expect(tickets.map((t) => t.permissions ?? null)).toEqual([
      null,
      [{ set: "registries", by: `agent:${run.id}`, reason: "install the client" }],
    ]);
  });

  test("a set config.toml doesn't define, or a built-in one, is refused at submit", async () => {
    await open(SETS);
    const { token } = await plan();
    for (const set of ["ghost", "default", "readonly"]) {
      const ask = {
        tickets: [
          { ref: "a", type: "task", title: "A", body: "", permissions: [{ set, reason: "x" }] },
        ],
      };
      const refused = await call<{ error: { code: string; details: { sets: string[] } } }>(
        "POST",
        "/v1/drafts",
        ask,
        400,
        token,
      );
      expect(refused.error.code).toBe("unknown_permission_set");
      expect(refused.error.details.sets).toEqual([set]);
    }
    // Nothing was stored; the run may still submit.
    expect(store.drafts("dash")).toEqual([]);
    await call("POST", "/v1/drafts", ASKING, 201, token);
  });
});
