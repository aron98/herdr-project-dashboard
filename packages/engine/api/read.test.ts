/** Integration tests of the read endpoints (§13.3) against `test/fixtures/read-api`. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Board,
  BoardSchema,
  type Card,
  type Pulse,
  PulseSchema,
  type TargetCheck,
} from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import type { InboxEntry } from "../views/inbox.ts";
import { pruneStoredInbox } from "../views/inbox.ts";
import type { TicketDetail, TicketSummary, Transitions } from "../views/tickets.ts";
import type { ErrorBody } from "./errors.ts";
import { type EngineServer, type ServerOptions, startServer } from "./server.ts";

const FIXTURE = join(import.meta.dir, "../../../test/fixtures/read-api");
const TOKEN = "test-token-0123456789";
const NOW = new Date("2026-12-01T12:00:00Z");

let dir: string;
let store: Store | undefined;
let server: EngineServer | undefined;

beforeEach(async () => {
  dir = await tempDir();
  await cp(FIXTURE, dir, { recursive: true });
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

async function start(options: Partial<ServerOptions> = {}): Promise<void> {
  store = await Store.open({ dataDir: dir });
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    now: () => NOW,
    ...options,
  });
}

async function get<T>(path: string, status = 200): Promise<T> {
  if (!server) throw new Error("start the server first");
  const response = await fetch(new URL(path, server.url), {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  return (await response.json()) as T;
}

const keys = (cards: readonly Card[] | undefined) => (cards ?? []).map((c) => c.key);

test("the fixture loads without problems", async () => {
  await start();
  expect(store?.problems()).toEqual([]);
});

describe("GET /v1/pulse", () => {
  test("one row per project, with the inbox total", async () => {
    await start();
    const pulse = await get<Pulse>("/v1/pulse");
    expect(PulseSchema.parse(pulse)).toEqual(pulse);
    expect(pulse.rows).toEqual([
      {
        project: "dash",
        // Leaves DASH-3…12 without the cancelled DASH-10; only DASH-3 is done.
        progress: { done: 1, total: 9, percent: 11 },
        inbox: 6,
        running: 2,
        blocked: 1,
        next_run: null,
        state: "blocked",
      },
      {
        project: "gateway",
        progress: { done: 1, total: 2, percent: 50 },
        inbox: 0,
        running: 0,
        blocked: 0,
        next_run: null,
        state: "idle",
      },
    ]);
    expect(pulse.inbox).toBe(6);
  });

  test("the next scheduled run comes from the scheduler's hook", async () => {
    await start({
      nextRunOf: (s) => (s.id === "weekly-deps" ? new Date("2026-12-07T05:00:00Z") : null),
    });
    const pulse = await get<Pulse>("/v1/pulse");
    expect(PulseSchema.parse(pulse)).toEqual(pulse);
    expect(pulse.rows[0]?.next_run).toEqual({
      schedule: "weekly-deps",
      at: "2026-12-07T05:00:00.000Z",
    });
  });
});

describe("GET /v1/inbox", () => {
  test("ranked items with titles", async () => {
    await start();
    const { items } = await get<{ items: InboxEntry[] }>("/v1/inbox");
    expect(items.map((i) => [i.kind, i.ticket ?? i.draft, i.title, i.since, i.rank])).toEqual([
      ["agent_blocked", "DASH-11", "Next run column", "2026-12-01T09:00:00Z", 100],
      ["human_review", "DASH-7", "Inbox list", "2026-11-30T09:00:00Z", 80],
      ["state_removed", "DASH-12", "Moved by a workflow change", "2026-11-30T10:00:00Z", 70],
      ["due", "DASH-8", "Badge flickers", "2026-11-30T12:00:00.000Z", 60],
      ["draft", "2026-11-29-pulse", "Break down the pulse drawer", "2026-11-29T16:00:00Z", 50],
      ["triage", "DASH-9", "Discovered: flaky test", "2026-11-20T10:00:00Z", 40],
    ]);
    expect(items.find((i) => i.kind === "agent_blocked")?.run).toBe("r_11");
    // The notice of the deleted DASH-99 shows nothing.
    expect(items.some((i) => i.ticket === "DASH-99")).toBe(false);
  });

  test("filtered to a project", async () => {
    await start();
    expect((await get<{ items: InboxEntry[] }>("/v1/inbox?project=gateway")).items).toEqual([]);
    expect((await get<{ items: InboxEntry[] }>("/v1/inbox?project=dash")).items).toHaveLength(6);
    const error = await get<ErrorBody>("/v1/inbox?project=nope", 404);
    expect(error.error).toMatchObject({ code: "not_found", details: { project: "nope" } });
  });

  test("dismissed informational items are left out", async () => {
    const path = join(dir, "runtime/inbox.json");
    const inbox = JSON.parse(await readFile(path, "utf8"));
    inbox.dismissed = [
      { id: "state_removed:dash/DASH-12@2026-11-30T10:00:00Z", at: "2026-12-01T00:00:00Z" },
    ];
    await writeFile(path, JSON.stringify(inbox));
    await start();
    const { items } = await get<{ items: InboxEntry[] }>("/v1/inbox");
    expect(items.map((i) => i.kind)).not.toContain("state_removed");
  });
});

describe("projects", () => {
  test("GET /v1/projects lists settings without the workflow, and how each integrates", async () => {
    await start();
    const { projects } = await get<{ projects: Record<string, unknown>[] }>("/v1/projects");
    // pr is the default; example.com isn't a forge the board supports (§8.5).
    const integration = {
      mode: "pr",
      effective: "none",
      problem: "example.com isn't a supported forge: tickets close without a pull request",
    };
    expect(projects).toEqual([
      {
        slug: "dash",
        name: "Dashboard",
        key_prefix: "DASH",
        repo: "git@example.com:example/dash.git",
        integration,
      },
      {
        slug: "gateway",
        name: "Gateway",
        key_prefix: "GW",
        repo: "git@example.com:example/gateway.git",
        integration,
      },
    ]);
  });

  test("GET /v1/projects/:slug", async () => {
    await start();
    const body = await get<{ project: Record<string, unknown>; integration: unknown }>(
      "/v1/projects/gateway",
    );
    const { project } = body;
    expect(project).toMatchObject({ slug: "gateway", key_prefix: "GW" });
    expect(project).not.toHaveProperty("workflow");
    expect(body.integration).toMatchObject({ mode: "pr", effective: "none" });
    const error = await get<ErrorBody>("/v1/projects/nope", 404);
    expect(error.error.code).toBe("not_found");
  });

  test("GET /v1/projects/:slug/workflow: built-in or the project's own", async () => {
    await start();
    const dash = await get<{
      workflow: { states: { id: string }[] };
      customised: boolean;
      global: boolean;
    }>("/v1/projects/dash/workflow");
    expect(dash.customised).toBe(false);
    expect(dash.global).toBe(false);
    expect(dash.workflow.states.map((s) => s.id)).toEqual([
      "triage",
      "todo",
      "refined",
      "in_progress",
      "agent_review",
      "human_review",
      "merging",
      "done",
      "cancelled",
    ]);
    const gateway = await get<typeof dash>("/v1/projects/gateway/workflow");
    expect(gateway.customised).toBe(true);
    expect(gateway.workflow.states.map((s) => s.id)).toEqual(["todo", "doing", "done"]);
    // The profiles the editor offers for effects: built-in ones and the project's own.
    const { profiles } = await get<{ profiles: string[] }>("/v1/projects/dash/workflow");
    expect(profiles).toEqual(expect.arrayContaining(["implementer", "reviewer"]));
    await get<ErrorBody>("/v1/projects/nope/workflow", 404);
  });
});

describe("GET /v1/projects/:slug/board", () => {
  test("columns without hidden states; triage collapsed", async () => {
    await start();
    const board = await get<Board>("/v1/projects/dash/board");
    expect(BoardSchema.parse(board)).toEqual(board);
    expect(board.columns.map((c) => [c.id, c.collapsed])).toEqual([
      ["triage", true],
      ["todo", false],
      ["refined", false],
      ["in_progress", false],
      ["agent_review", false],
      ["human_review", false],
      ["merging", false],
      ["done", false],
    ]);
  });

  test("lanes are the leaf tickets' parents in key order, then No parent", async () => {
    await start();
    const board = await get<Board>("/v1/projects/dash/board");
    expect(board.lanes.map((l) => [l.parent, l.title, l.progress.percent])).toEqual([
      ["DASH-1", "Board", 0],
      ["DASH-2", "Pulse drawer", 20],
      [null, null, 0],
    ]);
    const [epic, story, none] = board.lanes;
    // A leaf story sits in its epic's lane; a story with tasks is a lane, not a card.
    expect(keys(epic?.cells.human_review)).toEqual(["DASH-7"]);
    expect(
      Object.values(story?.cells ?? {})
        .flat()
        .map((c) => c.key),
    ).not.toContain("DASH-2");
    expect(Object.keys(none?.cells ?? {})).toEqual(board.columns.map((c) => c.id));
    // The cancelled DASH-10 is on no column.
    expect(
      Object.values(none?.cells ?? {})
        .flat()
        .map((c) => c.key),
    ).toEqual(["DASH-9", "DASH-8", "DASH-12"]);
  });

  test("cells are in dispatch order", async () => {
    await start();
    const [, story, none] = (await get<Board>("/v1/projects/dash/board")).lanes;
    // Priority first: DASH-5 (1) before DASH-4 (2).
    expect(keys(story?.cells.refined)).toEqual(["DASH-5", "DASH-4"]);
    // Equal priority: DASH-6 unblocks DASH-5.
    expect(keys(story?.cells.in_progress)).toEqual(["DASH-6", "DASH-11"]);
    // Equal priority, no dependents: a due date first.
    expect(keys(none?.cells.todo)).toEqual(["DASH-8", "DASH-12"]);
  });

  test("cards carry their state and badges", async () => {
    await start();
    const cards = new Map(
      (await get<Board>("/v1/projects/dash/board")).lanes
        .flatMap((l) => Object.values(l.cells).flat())
        .map((c) => [c.key, c]),
    );
    const states = Object.fromEntries([...cards].map(([key, c]) => [key, c.state]));
    expect(states).toEqual({
      "DASH-3": "done",
      "DASH-4": "ready",
      "DASH-5": "blocked",
      "DASH-6": "working",
      "DASH-7": "review",
      "DASH-8": "deferred",
      "DASH-9": "ready",
      "DASH-11": "blocked",
      "DASH-12": "ready",
    });
    expect(cards.get("DASH-5")).toMatchObject({
      dimmed: true,
      depends_on: ["DASH-6"],
      waiting_for: ["DASH-6"],
      priority: 1,
    });
    expect(cards.get("DASH-6")).toMatchObject({ run: "r_6", dimmed: false });
    expect(cards.get("DASH-11")).toMatchObject({ run: "r_11", dimmed: true });
    expect(cards.get("DASH-8")).toMatchObject({
      node: "gpu-box",
      labels: ["node:gpu-box", "area:mods"],
      not_before: "2099-01-01",
      due: "2026-12-02T12:00:00Z",
      deferred: true,
      overdue: false,
      no_criteria: false,
    });
    expect(cards.get("DASH-7")?.risk).toBe("med");
    expect(cards.get("DASH-12")?.no_criteria).toBe(true);
  });

  test("a project with its own workflow", async () => {
    await start();
    const board = await get<Board>("/v1/projects/gateway/board");
    expect(board.columns.map((c) => c.id)).toEqual(["todo", "doing", "done"]);
    expect(board.lanes).toHaveLength(1);
    expect(keys(board.lanes[0]?.cells.todo)).toEqual(["GW-1"]);
    expect(keys(board.lanes[0]?.cells.done)).toEqual(["GW-2"]);
    await get<ErrorBody>("/v1/projects/nope/board", 404);
  });
});

describe("GET /v1/projects/:slug/tickets", () => {
  const search = async (query: string) =>
    (await get<{ tickets: TicketSummary[] }>(`/v1/projects/dash/tickets${query}`)).tickets.map(
      (t) => t.key,
    );

  test("all tickets in key order, without bodies", async () => {
    await start();
    const { tickets } = await get<{ tickets: TicketSummary[] }>("/v1/projects/dash/tickets");
    expect(tickets.map((t) => t.key)).toEqual([
      "DASH-1",
      "DASH-2",
      "DASH-3",
      "DASH-4",
      "DASH-5",
      "DASH-6",
      "DASH-7",
      "DASH-8",
      "DASH-9",
      "DASH-10",
      "DASH-11",
      "DASH-12",
    ]);
    expect(tickets[0]).not.toHaveProperty("body");
    expect(tickets[3]).toMatchObject({ title: "Inbox count", depends_on: ["DASH-3"] });
  });

  test("by status, type and text", async () => {
    await start();
    expect(await search("?status=refined")).toEqual(["DASH-4", "DASH-5"]);
    expect(await search("?status=refined,done")).toEqual(["DASH-3", "DASH-4", "DASH-5"]);
    expect(await search("?status=refined&status=done")).toEqual(["DASH-3", "DASH-4", "DASH-5"]);
    expect(await search("?type=bug")).toEqual(["DASH-8"]);
    expect(await search("?type=story,epic")).toEqual(["DASH-1", "DASH-2", "DASH-7"]);
    expect(await search("?q=COUNT")).toEqual(["DASH-4", "DASH-5", "DASH-6"]);
    expect(await search("?q=running%20count")).toEqual(["DASH-6"]);
    expect(await search("?q=area:mods")).toEqual(["DASH-8"]);
    expect(await search("?q=checklist")).toEqual(["DASH-12"]);
    expect(await search("?q=count&status=refined&type=task")).toEqual(["DASH-4", "DASH-5"]);
    expect(await search("?status=nowhere")).toEqual([]);
  });

  test("an unknown type is a bad request", async () => {
    await start();
    const error = await get<ErrorBody>("/v1/projects/dash/tickets?type=story,nope", 400);
    expect(error.error).toMatchObject({ code: "invalid_query", details: { type: ["nope"] } });
    await get<ErrorBody>("/v1/projects/nope/tickets", 404);
  });
});

describe("GET /v1/tickets/:key", () => {
  test("the ticket with its body, checklist and related tickets", async () => {
    await start();
    const detail = await get<TicketDetail>("/v1/tickets/DASH-5");
    expect(detail.project).toBe("dash");
    expect(detail.ticket).toMatchObject({ key: "DASH-5", status: "refined", parent: "DASH-2" });
    expect(detail.ticket.body).toContain("## Acceptance criteria");
    expect(detail.criteria).toEqual([{ text: "It works", checked: false }]);
    expect(detail.entered_at).toBeNull();
    expect(detail.dependencies).toEqual([
      { key: "DASH-6", title: "Running count", status: "in_progress", done: false },
    ]);
    expect(detail.dependents).toEqual([]);

    const six = await get<TicketDetail>("/v1/tickets/DASH-6");
    expect(six.dependents.map((d) => d.key)).toEqual(["DASH-5"]);
    const two = await get<TicketDetail>("/v1/tickets/DASH-2");
    expect(two.children.map((c) => c.key)).toEqual([
      "DASH-3",
      "DASH-4",
      "DASH-5",
      "DASH-6",
      "DASH-11",
    ]);
    expect((await get<TicketDetail>("/v1/tickets/DASH-12")).criteria).toBeNull();
    expect((await get<TicketDetail>("/v1/tickets/GW-1")).project).toBe("gateway");
  });

  test("a dependency on a missing ticket counts as not done", async () => {
    const path = join(dir, "projects/dash/tickets/DASH-4.md");
    await writeFile(path, (await readFile(path, "utf8")).replace("[DASH-3]", "[DASH-3, DASH-50]"));
    await start();
    const detail = await get<TicketDetail>("/v1/tickets/DASH-4");
    expect(detail.dependencies).toEqual([
      { key: "DASH-3", title: "Progress bar", status: "done", done: true },
      { key: "DASH-50", title: null, status: null, done: false },
    ]);
  });

  test("unknown keys are 404; an invalid file says why", async () => {
    await writeFile(join(dir, "projects/dash/tickets/DASH-13.md"), "---\nkey: DASH-13\n---\n");
    await start();
    expect((await get<ErrorBody>("/v1/tickets/DASH-77", 404)).error.code).toBe("not_found");
    expect((await get<ErrorBody>("/v1/tickets/NOPE-1", 404)).error.code).toBe("not_found");
    const invalid = await get<ErrorBody>("/v1/tickets/DASH-13", 404);
    expect(invalid.error.details?.problems).toEqual(
      store?.problems().filter((p) => p.path === "projects/dash/tickets/DASH-13.md"),
    );
    expect(invalid.error.details?.problems).not.toEqual([]);
  });
});

describe("GET /v1/tickets/:key/transitions", () => {
  const byTarget = (t: Transitions) => new Map(t.transitions.map((c) => [c.to, c]));

  test("every other state, allowed or why not, for the person", async () => {
    await start();
    const result = await get<Transitions>("/v1/tickets/DASH-5/transitions");
    expect(result.ticket).toBe("DASH-5");
    expect(result.status).toBe("refined");
    expect(result.transitions.map((t) => t.to)).toEqual([
      "triage",
      "todo",
      "in_progress",
      "agent_review",
      "human_review",
      "merging",
      "done",
      "cancelled",
    ]);
    const targets = byTarget(result);
    expect(targets.get("cancelled")?.allowed).toBe(true);
    expect(targets.get("in_progress")).toMatchObject({
      allowed: false,
      reasons: [{ code: "guard_failed", guard: "deps_done", message: "waiting for DASH-6" }],
    });
    expect(targets.get("merging")).toMatchObject({
      allowed: false,
      reasons: [{ code: "no_transition" }],
    });
    // A pull request merged by hand closes a ticket from any state (§8.5): the engine's move.
    expect(targets.get("done")).toMatchObject({
      allowed: false,
      reasons: [{ code: "actor_not_allowed" }],
    });
    const four = byTarget(await get<Transitions>("/v1/tickets/DASH-4/transitions"));
    expect(four.get("in_progress")?.allowed).toBe(true);
  });

  test("the latest review feeds the review guards", async () => {
    await start();
    const targets = byTarget(await get<Transitions>("/v1/tickets/DASH-7/transitions"));
    // human_review → merging and → in_progress are the person's.
    expect(targets.get("merging")?.allowed).toBe(true);
    expect(targets.get("in_progress")?.allowed).toBe(true);
    expect(targets.get("agent_review")).toMatchObject({ allowed: false });
  });

  test("capacity: the project's max_agents by default", async () => {
    const path = join(dir, "projects/dash/project.toml");
    await writeFile(path, `${await readFile(path, "utf8")}max_agents = 2\n`);
    await start();
    const check = byTarget(await get<Transitions>("/v1/tickets/DASH-4/transitions")).get(
      "in_progress",
    ) as TargetCheck;
    expect(check).toMatchObject({
      allowed: false,
      reasons: [
        {
          code: "guard_failed",
          guard: "capacity",
          message: "the project's limit of 2 agents is reached",
        },
      ],
    });
  });

  test("capacity: the max_agents of the node the ticket would run on", async () => {
    const topology = Topology.fromConfig({
      nodes: {
        self: { roles: ["control", "worker"], max_agents: 2 },
        "gpu-box": { roles: ["worker"] },
      },
    });
    await start({ nodes: new NodesService(topology, new FakeRuntime({ topology })) });
    const check = byTarget(await get<Transitions>("/v1/tickets/DASH-4/transitions")).get(
      "in_progress",
    );
    expect(check).toMatchObject({
      allowed: false,
      reasons: [{ guard: "capacity", message: "node self's limit of 2 agents is reached" }],
    });
  });

  test("capacity: the engine's hook when given", async () => {
    await start({ capacity: () => "node gpu-box is full" });
    const check = byTarget(await get<Transitions>("/v1/tickets/DASH-4/transitions")).get(
      "in_progress",
    );
    expect(check).toMatchObject({ allowed: false, reasons: [{ guard: "capacity" }] });
    await get<ErrorBody>("/v1/tickets/DASH-77/transitions", 404);
  });
});

test("read endpoints need the token", async () => {
  await start();
  for (const path of [
    "/v1/pulse",
    "/v1/inbox",
    "/v1/projects",
    "/v1/projects/dash",
    "/v1/projects/dash/workflow",
    "/v1/projects/dash/board",
    "/v1/projects/dash/tickets",
    "/v1/tickets/DASH-1",
    "/v1/tickets/DASH-1/transitions",
  ]) {
    const response = await fetch(new URL(path, server?.url));
    expect(response.status).toBe(401);
  }
});

describe("pruning runtime/inbox.json (§11)", () => {
  test("drops notices of deleted tickets, keeps open ones and unreadable tickets'", async () => {
    const path = join(dir, "runtime/inbox.json");
    const inbox = JSON.parse(await readFile(path, "utf8"));
    // DASH-13's file exists but can't be loaded: its notice stays.
    await writeFile(join(dir, "projects/dash/tickets/DASH-13.md"), "---\nkey: DASH-13\n---\n");
    const unreadable = { ...inbox.notices[0], ticket: "DASH-13" };
    // A project that isn't loaded, with a ticket file: kept.
    const unloaded = { ...inbox.notices[0], project: "broken", ticket: "BR-1" };
    inbox.notices.push(unreadable, unloaded);
    inbox.dismissed = [
      { id: "auto_done:dash/DASH-99@2026-11-28T10:00:00Z", at: "2026-11-29T00:00:00Z" },
    ];
    await writeFile(path, JSON.stringify(inbox));
    await mkdir(join(dir, "projects/broken/tickets"), { recursive: true });
    await writeFile(join(dir, "projects/broken/project.toml"), "name = \n");
    await writeFile(join(dir, "projects/broken/tickets/BR-1.md"), "");

    store = await Store.open({ dataDir: dir });
    const pruned = await pruneStoredInbox(store, NOW);
    expect(pruned.notices?.map((n) => n.ticket)).toEqual(["DASH-12", "DASH-13", "BR-1"]);
    expect(pruned.dismissed).toEqual([]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(pruned);
    expect(store.inbox()).toEqual(pruned);
  });

  test("drops resolved notices; leaves the file alone when nothing changes", async () => {
    const path = join(dir, "runtime/inbox.json");
    store = await Store.open({ dataDir: dir });
    await pruneStoredInbox(store, NOW);
    const once = await readFile(path, "utf8");
    await store.close();

    // DASH-12 leaves `todo`: its notice is resolved.
    const ticket = join(dir, "projects/dash/tickets/DASH-12.md");
    await writeFile(
      ticket,
      (await readFile(ticket, "utf8"))
        .replace("status: todo", "status: refined")
        .replace("updated: 2026-11-25T10:00:00Z", "updated: 2026-12-01T10:00:00Z"),
    );
    store = await Store.open({ dataDir: dir });
    expect((await pruneStoredInbox(store, NOW)).notices).toEqual([]);
    const pruned = await readFile(path, "utf8");
    expect(pruned).not.toBe(once);
    await writeFile(path, pruned);
    const { mtimeMs } = await Bun.file(path).stat();
    await pruneStoredInbox(store, NOW);
    expect((await Bun.file(path).stat()).mtimeMs).toBe(mtimeMs);
  });
});
