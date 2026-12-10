/** Integration tests of the person's write endpoints (§13.3) against `test/fixtures/read-api`. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  canTransition,
  DEFAULT_WORKFLOW,
  type InboxFile,
  parseWorkflowFile,
  type Ticket,
} from "@herdr-board/core";
import { ticketCapacity } from "../dispatch/placement.ts";
import { Topology } from "../nodes/topology.ts";
import { git } from "../store/git.ts";
import type { StatusChange } from "../store/history.ts";
import { Store, type StoreOptions } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import type { InboxEntry } from "../views/inbox.ts";
import { type TicketDetail, transitionContext } from "../views/tickets.ts";
import type { ErrorBody } from "./errors.ts";
import type { ProjectSettings } from "./read.ts";
import { type EngineServer, type ServerOptions, startServer } from "./server.ts";
import { mergePatch } from "./write.ts";

const FIXTURE = join(import.meta.dir, "../../../test/fixtures/read-api");
const TOKEN = "test-token-0123456789";
const START = new Date("2026-12-01T12:00:00Z");

let dir: string;
let store: Store | undefined;
let server: EngineServer | undefined;
let clock: Date;

beforeEach(async () => {
  dir = await tempDir();
  clock = START;
  await cp(FIXTURE, dir, { recursive: true });
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

async function start(
  options: Partial<ServerOptions> = {},
  storeOptions: Partial<StoreOptions> = {},
): Promise<Store> {
  store = await Store.open({ dataDir: dir, commitInterval: 3_600_000, ...storeOptions });
  // The fixture itself is committed first, as `manual`.
  await store.commit();
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    now: () => clock,
    ...options,
  });
  return store;
}

/** Advances the clock by `seconds`. */
function tick(seconds = 1): Date {
  clock = new Date(clock.getTime() + seconds * 1000);
  return clock;
}

async function call<T>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
  if (!server) throw new Error("start the server first");
  const response = await fetch(new URL(path, server.url), {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const json = (await response.json()) as T;
  if (response.status !== status) {
    throw new Error(
      `${method} ${path}: ${response.status}, expected ${status}: ${JSON.stringify(json)}`,
    );
  }
  return json;
}

const post = <T>(path: string, body?: unknown, status = 200) => call<T>("POST", path, body, status);
const patch = <T>(path: string, body: unknown, status = 200) =>
  call<T>("PATCH", path, body, status);
const put = <T>(path: string, body: unknown, status = 200) => call<T>("PUT", path, body, status);
const get = <T>(path: string, status = 200) => call<T>("GET", path, undefined, status);

/** The code of a rejected transition's first reason. */
function firstReason(error: ErrorBody): string | undefined {
  const reasons = (error.error.details?.reasons ?? []) as { code: string }[];
  return reasons[0]?.code;
}

/** Commits now and returns the latest commit's message. */
async function lastCommit(): Promise<string> {
  await store?.commit();
  return (await git(dir, ["log", "-1", "--format=%B"])).trim();
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const until = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/**
 * Writes to tickets deleted by hand (§5.6, §13.3): `write` sends the write to
 * one ticket and expects `status`. DASH-8's deletion is still pending (the
 * watcher waits a minute), and DASH-12's is handled first, in a second store.
 */
async function deletedByHand(write: (key: string, status: number) => Promise<ErrorBody>) {
  await start({}, { watchDebounce: 60_000 });
  const pending = join(dir, "projects/dash/tickets/DASH-8.md");
  await rm(pending);
  const error = await write("DASH-8", 409);
  expect(error.error).toMatchObject({
    code: "ticket_deleted",
    details: { path: "projects/dash/tickets/DASH-8.md" },
  });
  expect(await Bun.file(pending).exists()).toBe(false);
  expect(store?.ticket("dash", "DASH-8")).toBeUndefined();

  await server?.stop();
  await store?.close();
  await start();
  const handled = join(dir, "projects/dash/tickets/DASH-12.md");
  await rm(handled);
  await waitFor(() => store?.ticket("dash", "DASH-12") === undefined, "the deletion");
  const again = await write("DASH-12", 409);
  expect(again.error.code).toBe("ticket_deleted");
  expect(await Bun.file(handled).exists()).toBe(false);

  // A key the engine never knew is a 404, in a project or not.
  expect((await write("DASH-999", 404)).error.code).toBe("not_found");
  expect((await write("NOPE-1", 404)).error.code).toBe("not_found");
}

async function isClean(): Promise<boolean> {
  return (await git(dir, ["status", "--porcelain"])) === "";
}

async function inboxFile(): Promise<InboxFile> {
  return JSON.parse(await readFile(join(dir, "runtime/inbox.json"), "utf8"));
}

describe("POST /v1/projects", () => {
  const config = { slug: "api", name: "API", key_prefix: "API", repo: "git@example.com:x/api.git" };

  test("creates the project and commits its settings", async () => {
    await start();
    const { project } = await post<{ project: ProjectSettings }>("/v1/projects", config, 201);
    expect(project).toEqual({
      slug: "api",
      name: "API",
      key_prefix: "API",
      repo: "git@example.com:x/api.git",
    });
    expect(
      (await get<{ projects: ProjectSettings[] }>("/v1/projects")).projects.map((p) => p.slug),
    ).toEqual(["api", "dash", "gateway"]);
    expect(await lastCommit()).toContain("projects/api/project.toml: human");
    expect(await isClean()).toBe(true);
    // A ticket can be created in it at once.
    const created = await post<TicketDetail>(
      "/v1/projects/api/tickets",
      { type: "task", title: "First" },
      201,
    );
    expect(created.ticket.key).toBe("API-1");
  });

  test("an existing slug, a taken prefix and invalid settings are refused", async () => {
    await start();
    const exists = await post<ErrorBody>("/v1/projects", { ...config, slug: "dash" }, 409);
    expect(exists.error.code).toBe("project_exists");
    const taken = await post<ErrorBody>("/v1/projects", { ...config, key_prefix: "DASH" }, 409);
    expect(taken.error).toMatchObject({
      code: "key_prefix_taken",
      details: { key_prefix: "DASH", project: "dash" },
    });
    const bad = await post<ErrorBody>("/v1/projects", { ...config, key_prefix: "api" }, 400);
    expect(bad.error.code).toBe("invalid_settings");
    expect(bad.error.details?.problems).toEqual([
      { field: "key_prefix", message: expect.any(String) },
    ]);
    const slug = await post<ErrorBody>("/v1/projects", { ...config, slug: "Not ok" }, 400);
    expect(slug.error.code).toBe("invalid_project");
    const noSlug = await post<ErrorBody>("/v1/projects", { name: "x" }, 400);
    expect(noSlug.error.code).toBe("invalid_project");
    // Nothing was written.
    expect(store?.project("api")).toBeUndefined();
    expect(await isClean()).toBe(true);
  });

  test("a body that isn't a JSON object is refused", async () => {
    await start();
    expect((await post<ErrorBody>("/v1/projects", "[1]", 400)).error.code).toBe("invalid_request");
    expect((await post<ErrorBody>("/v1/projects", "{", 400)).error.code).toBe("invalid_json");
  });
});

describe("PATCH /v1/projects/:slug", () => {
  test("merges the change into the settings and commits it", async () => {
    await start();
    const { project } = await patch<{ project: ProjectSettings }>("/v1/projects/dash", {
      name: "Dash board",
      max_agents: 5,
      review: { human: "always" },
    });
    expect(project).toMatchObject({ slug: "dash", name: "Dash board", max_agents: 5 });
    expect(project.review).toEqual({ human: "always" });
    const cleared = await patch<{ project: ProjectSettings }>("/v1/projects/dash", {
      max_agents: null,
      review: { human: null },
    });
    expect(cleared.project.max_agents).toBeUndefined();
    expect(cleared.project.review).toEqual({});
    expect(await lastCommit()).toContain("projects/dash/project.toml: human");
    expect(await readFile(join(dir, "projects/dash/project.toml"), "utf8")).toContain(
      'name = "Dash board"',
    );
  });

  test("the key prefix and the slug can't change; invalid values are refused", async () => {
    await start();
    const prefix = await patch<ErrorBody>("/v1/projects/dash", { key_prefix: "DB" }, 400);
    expect(prefix.error).toMatchObject({
      code: "not_editable",
      details: { setting: "key_prefix" },
    });
    const slug = await patch<ErrorBody>("/v1/projects/dash", { slug: "other" }, 400);
    expect(slug.error).toMatchObject({ code: "not_editable", details: { setting: "slug" } });
    const bad = await patch<ErrorBody>("/v1/projects/dash", { max_agents: 0 }, 400);
    expect(bad.error.details?.problems).toEqual([
      { field: "max_agents", message: expect.any(String) },
    ]);
    await patch<ErrorBody>("/v1/projects/nope", { name: "x" }, 404);
    expect(store?.project("dash")?.name).toBe("Dashboard");
  });

  test("a change that would break the workflow is refused", async () => {
    await start();
    // A workflow that uses a profile only the project defines.
    // A profile without a sandbox needs confirmation (§12.5).
    await patch("/v1/projects/gateway", {
      patch: { agents: { builder: { argv: ["build"] } } },
      confirm: ["agents.builder.sandbox"],
    });
    const workflow = structuredClone(store?.project("gateway")?.workflow);
    if (!workflow) throw new Error("no workflow");
    workflow.states[1] = {
      ...workflow.states[1],
      id: "doing",
      name: "Doing",
      category: "active",
      on_enter: [{ effect: "dispatch", profile: "builder" }],
    };
    await put("/v1/projects/gateway/workflow", { workflow });
    const error = await patch<ErrorBody>("/v1/projects/gateway", { agents: null }, 400);
    expect(error.error.code).toBe("invalid_workflow");
  });
});

describe("PUT /v1/projects/:slug/workflow", () => {
  test("an invalid workflow is refused with the validation problems", async () => {
    await start();
    const workflow = {
      states: [{ id: "todo", name: "To do", category: "todo" }],
      transitions: [{ from: "todo", to: "nowhere", actor: ["human"] }],
    };
    const error = await put<ErrorBody>("/v1/projects/gateway/workflow", { workflow }, 400);
    expect(error.error.code).toBe("invalid_workflow");
    const problems = error.error.details?.problems as { field?: string; message: string }[];
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.some((p) => p.field?.startsWith("transitions.0"))).toBe(true);
    const shape = await put<ErrorBody>("/v1/projects/gateway/workflow", { workflow: 3 }, 400);
    expect(shape.error.code).toBe("invalid_workflow");
    expect(store?.project("gateway")?.workflow.transitions).toHaveLength(3);
  });

  test("replaces the project's workflow and commits it", async () => {
    await start();
    const before = await get<{ customised: boolean }>("/v1/projects/dash/workflow");
    expect(before.customised).toBe(false);
    const workflow = {
      states: DEFAULT_WORKFLOW.states,
      transitions: DEFAULT_WORKFLOW.transitions,
      layout: { refined: { x: 240, y: 80 } },
    };
    const result = await put<{ customised: boolean; moved: unknown[] }>(
      "/v1/projects/dash/workflow",
      { workflow },
    );
    expect(result).toMatchObject({ project: "dash", customised: true, global: false, moved: [] });
    const text = await readFile(join(dir, "projects/dash/workflow.toml"), "utf8");
    expect(parseWorkflowFile(text, "project")).toEqual({ ok: true, value: workflow });
    expect(await lastCommit()).toContain("projects/dash/workflow.toml: human");
  });

  test("tickets in removed states move to the first todo state with a notice", async () => {
    await start();
    await post("/v1/inbox/state_removed:dash%2FDASH-12@2026-11-30T10:00:00Z/dismiss");
    const at = tick(60);
    const workflow = {
      states: [
        { id: "todo", name: "To do", category: "todo" },
        { id: "doing", name: "Doing", category: "active" },
        { id: "done", name: "Done", category: "done" },
      ],
      transitions: [
        { from: "todo", to: "doing", actor: ["human"] },
        { from: "doing", to: "done", actor: ["human"] },
      ],
    };
    const result = await put<{ moved: { ticket: string; from: string; to: string }[] }>(
      "/v1/projects/gateway/workflow",
      { workflow },
    );
    expect(result.moved).toEqual([]);

    const dash = await put<{ moved: { ticket: string; from: string; to: string }[] }>(
      "/v1/projects/dash/workflow",
      { workflow },
    );
    expect(dash.moved).toEqual([
      { ticket: "DASH-10", from: "cancelled", to: "todo" },
      { ticket: "DASH-11", from: "in_progress", to: "todo" },
      { ticket: "DASH-2", from: "in_progress", to: "todo" },
      { ticket: "DASH-4", from: "refined", to: "todo" },
      { ticket: "DASH-5", from: "refined", to: "todo" },
      { ticket: "DASH-6", from: "in_progress", to: "todo" },
      { ticket: "DASH-7", from: "human_review", to: "todo" },
      { ticket: "DASH-9", from: "triage", to: "todo" },
    ]);
    expect(store?.ticket("dash", "DASH-7")).toMatchObject({
      status: "todo",
      updated: at.toISOString(),
    });
    const inbox = await inboxFile();
    // The new notices are there; the old DASH-12 notice is resolved (the
    // ticket stayed in todo, but its dismissal is kept with it) and DASH-99's
    // ticket is gone, so it was pruned.
    const notices = inbox.notices ?? [];
    expect(notices.filter((n) => n.since === at.toISOString()).map((n) => n.ticket)).toEqual(
      dash.moved.map((m) => m.ticket),
    );
    expect(notices.some((n) => n.ticket === "DASH-99")).toBe(false);
    const message = await lastCommit();
    expect(message).toContain("DASH-7: system");
    expect(message).toContain("projects/dash/workflow.toml: human");
    const { items } = await get<{ items: InboxEntry[] }>("/v1/inbox?project=dash");
    expect(items.filter((i) => i.kind === "state_removed")).toHaveLength(8);
  });

  const DOING = {
    states: [
      { id: "todo", name: "To do", category: "todo" },
      { id: "doing", name: "Doing", category: "active" },
      { id: "done", name: "Done", category: "done" },
    ],
    transitions: [
      { from: "todo", to: "doing", actor: ["human"] },
      { from: "doing", to: "done", actor: ["human"] },
    ],
  };

  test("tickets of deleted states go where the editor chose (moves)", async () => {
    await start();
    // Every state taken away that tickets are in needs a place: the engine
    // names the ones without, and changes nothing.
    const partial = { in_progress: "doing", human_review: "done" };
    const refused = await put<ErrorBody>(
      "/v1/projects/dash/workflow",
      { workflow: DOING, moves: partial },
      409,
    );
    expect(refused.error.code).toBe("unplaced_tickets");
    const states = refused.error.details?.states as Record<string, string[]>;
    expect(states.refined).toContain("DASH-4");
    expect(Object.keys(states)).not.toContain("in_progress");
    const problems = refused.error.details?.problems as { field: string }[];
    expect(problems.map((p) => p.field).sort()).toEqual(
      Object.keys(states)
        .map((id) => `moves.${id}`)
        .sort(),
    );
    expect(store?.hasProjectWorkflow("dash")).toBe(false);
    expect(store?.ticket("dash", "DASH-2")?.status).toBe("in_progress");

    const moves = {
      ...partial,
      ...Object.fromEntries(Object.keys(states).map((id) => [id, "todo"])),
    };
    const dash = await put<{ moved: { ticket: string; from: string; to: string }[] }>(
      "/v1/projects/dash/workflow",
      { workflow: DOING, moves },
    );
    expect(dash.moved).toContainEqual({ ticket: "DASH-2", from: "in_progress", to: "doing" });
    expect(dash.moved).toContainEqual({ ticket: "DASH-7", from: "human_review", to: "done" });
    expect(dash.moved).toContainEqual({ ticket: "DASH-4", from: "refined", to: "todo" });
    expect(store?.ticket("dash", "DASH-6")?.status).toBe("doing");
    const notices = (await inboxFile()).notices ?? [];
    expect(notices.find((n) => n.ticket === "DASH-7" && n.status === "done")?.reason).toBe(
      "state human_review no longer exists in the workflow; moved to done",
    );
  });

  // The editor counted no tickets in `refined` when it was deleted, so it
  // sends no move for it; a ticket moved there by hand since (not yet seen
  // by the watcher) isn't moved where nobody chose.
  test("a ticket that got into a deleted state after the editor looked isn't moved silently", async () => {
    await start({}, { watchDebounce: 60_000 });
    const moves: Record<string, string> = {
      in_progress: "doing",
      human_review: "done",
      refined: "todo",
    };
    const tickets = await get<{ tickets: { key: string; status: string }[] }>(
      "/v1/projects/dash/tickets",
    );
    for (const t of tickets.tickets) {
      if (!["todo", "done", ...Object.keys(moves)].includes(t.status)) moves[t.status] = "todo";
    }
    // A state of the default workflow no ticket is in, so no move is sent for it.
    const empty = DEFAULT_WORKFLOW.states
      .map((st) => st.id)
      .find((id) => !(id in moves) && !DOING.states.some((st) => st.id === id)) as string;
    expect(empty).toBeDefined();
    const path = join(dir, "projects/dash/tickets/DASH-1.md");
    const text = await readFile(path, "utf8");
    const from = /status: (\w+)/.exec(text)?.[1] as string;
    expect(from).toBe("todo");
    await writeFile(path, text.replace("status: todo", `status: ${empty}`));
    const refused = await put<ErrorBody>(
      "/v1/projects/dash/workflow",
      { workflow: DOING, moves },
      409,
    );
    expect(refused.error.code).toBe("unplaced_tickets");
    expect(refused.error.details?.states).toEqual({ [empty]: ["DASH-1"] });
    expect(store?.hasProjectWorkflow("dash")).toBe(false);
    expect(store?.ticket("dash", "DASH-1")?.status).toBe(empty);
  });

  test("invalid moves are refused and nothing changes", async () => {
    await start();
    const workflow = {
      states: [
        { id: "todo", name: "To do", category: "todo" },
        { id: "done", name: "Done", category: "done" },
      ],
      transitions: [{ from: "todo", to: "done", actor: ["human"] }],
    };
    for (const moves of [{ todo: "done" }, { refined: "nowhere" }, ["todo"], { refined: 3 }]) {
      const error = await put<ErrorBody>("/v1/projects/dash/workflow", { workflow, moves }, 400);
      expect(error.error.code).toBe("invalid_workflow");
      const problems = error.error.details?.problems as { field?: string }[];
      expect(problems.every((p) => p.field?.startsWith("moves"))).toBe(true);
    }
    expect(store?.hasProjectWorkflow("dash")).toBe(false);
    expect(store?.ticket("dash", "DASH-4")?.status).toBe("refined");
  });

  test("pending hand edits of tickets are handled before they are moved", async () => {
    // The watcher waits a minute, so both edits are still pending at the PUT;
    // each move is decided from the ticket as the person left it.
    await start({}, { watchDebounce: 60_000 });
    const edit = async (key: string, from: string, to: string) => {
      const path = join(dir, `projects/dash/tickets/${key}.md`);
      const text = await readFile(path, "utf8");
      expect(text).toContain(`status: ${from}`);
      await writeFile(path, text.replace(`status: ${from}`, `status: ${to}`));
      return path;
    };
    // DASH-7 was moved by hand into a state the new workflow keeps; DASH-6
    // into another state it removes.
    const kept = await edit("DASH-7", "human_review", "done");
    await edit("DASH-6", "in_progress", "triage");
    const at = tick(60);
    const workflow = {
      states: [
        { id: "todo", name: "To do", category: "todo" },
        { id: "doing", name: "Doing", category: "active" },
        { id: "done", name: "Done", category: "done" },
      ],
      transitions: [
        { from: "todo", to: "doing", actor: ["human"] },
        { from: "doing", to: "done", actor: ["human"] },
      ],
    };
    const dash = await put<{ moved: { ticket: string; from: string; to: string }[] }>(
      "/v1/projects/dash/workflow",
      { workflow },
    );
    expect(dash.moved.map((m) => m.ticket)).not.toContain("DASH-7");
    expect(dash.moved).toContainEqual({ ticket: "DASH-6", from: "triage", to: "todo" });
    expect(store?.ticket("dash", "DASH-7")?.status).toBe("done");
    expect(await readFile(kept, "utf8")).toContain("status: done");
    expect(store?.ticket("dash", "DASH-6")?.status).toBe("todo");
    const notices = (await inboxFile()).notices ?? [];
    const raised = notices.filter((n) => n.since === at.toISOString());
    expect(raised.some((n) => n.ticket === "DASH-7")).toBe(false);
    expect(raised.find((n) => n.ticket === "DASH-6")?.reason).toContain("state triage");
    expect(await lastCommit()).toContain("DASH-7: manual");
  });

  test("a change that moves tickets is refused while runtime/inbox.json is invalid", async () => {
    const inboxPath = join(dir, "runtime/inbox.json");
    await writeFile(inboxPath, '{"dismissed": "no"}');
    await start();
    const workflowPath = join(dir, "projects/dash/workflow.toml");
    const workflow = {
      states: [
        { id: "todo", name: "To do", category: "todo" },
        { id: "done", name: "Done", category: "done" },
      ],
      transitions: [{ from: "todo", to: "done", actor: ["human"] }],
    };
    const error = await put<ErrorBody>("/v1/projects/dash/workflow", { workflow }, 409);
    expect(error.error).toMatchObject({
      code: "invalid_file",
      details: { path: "runtime/inbox.json" },
    });
    // Nothing moved and nothing was written.
    expect(store?.ticket("dash", "DASH-7")?.status).toBe("human_review");
    expect(await Bun.file(workflowPath).exists()).toBe(false);
    expect(await readFile(inboxPath, "utf8")).toBe('{"dismissed": "no"}');
    expect(await isClean()).toBe(true);
    // A change that moves nothing needs no notices, so it is made.
    const result = await put<{ moved: unknown[] }>("/v1/projects/dash/workflow", {
      workflow: { layout: { refined: { x: 240, y: 80 } } },
    });
    expect(result.moved).toEqual([]);
    expect(await lastCommit()).toContain("projects/dash/workflow.toml: human");
  });

  test("an unknown project is a 404", async () => {
    await start();
    const error = await put<ErrorBody>("/v1/projects/nope/workflow", { workflow: {} }, 404);
    expect(error.error.code).toBe("not_found");
  });
});

describe("POST /v1/projects/:slug/tickets", () => {
  test("creates a ticket with the next key in the first quiet todo state", async () => {
    await start();
    const created = await post<TicketDetail>(
      "/v1/projects/dash/tickets",
      {
        type: "task",
        title: "New thing",
        body: "## Description\n\nIt.\n\n## Acceptance criteria\n\n- [ ] Done\n",
        parent: "DASH-2",
        depends_on: ["DASH-3"],
        labels: ["area:api"],
        priority: 1,
        due: "2026-12-20",
        risk: null,
      },
      201,
    );
    expect(created.ticket).toEqual({
      key: "DASH-13",
      type: "task",
      title: "New thing",
      status: "todo",
      parent: "DASH-2",
      depends_on: ["DASH-3"],
      labels: ["area:api"],
      priority: 1,
      due: "2026-12-20",
      created: START.toISOString(),
      updated: START.toISOString(),
      body: "## Description\n\nIt.\n\n## Acceptance criteria\n\n- [ ] Done\n",
    });
    expect(created.criteria).toEqual([{ text: "Done", checked: false }]);
    expect(created.entered_at).toBe(START.toISOString());
    expect(await readFile(join(dir, "projects/dash/tickets/DASH-13.md"), "utf8")).toContain(
      "key: DASH-13",
    );
    expect(await lastCommit()).toContain("DASH-13: human");
    expect(await isClean()).toBe(true);
  });

  test("a todo state may be chosen; other states are refused", async () => {
    await start();
    const refined = await post<TicketDetail>(
      "/v1/projects/dash/tickets",
      { type: "bug", title: "B", status: "refined" },
      201,
    );
    expect(refined.ticket.status).toBe("refined");
    const error = await post<ErrorBody>(
      "/v1/projects/dash/tickets",
      { type: "bug", title: "B", status: "in_progress" },
      400,
    );
    expect(error.error).toMatchObject({ code: "invalid_ticket" });
    expect(error.error.details?.problems).toEqual([
      { field: "status", message: expect.stringContaining("triage, todo, refined") },
    ]);
  });

  test("invalid tickets are refused and use up no key", async () => {
    await start();
    const cases: [unknown, string][] = [
      [{ title: "No type" }, "type"],
      [{ type: "task", title: " " }, "title"],
      [{ type: "task", title: "T", parent: "DASH-3" }, "parent"],
      [{ type: "story", title: "T", parent: "DASH-99" }, "parent"],
      [{ type: "epic", title: "T", parent: "DASH-1" }, "parent"],
      [{ type: "task", title: "T", key: "DASH-50" }, "key"],
      [{ type: "task", title: "T", created: "2026-01-01T00:00:00Z" }, "created"],
      [{ type: "task", title: "T", labels: ["node:Bad Name"] }, "labels.0"],
    ];
    for (const [body, field] of cases) {
      const error = await post<ErrorBody>("/v1/projects/dash/tickets", body, 400);
      expect(error.error.code).toBe("invalid_ticket");
      const problems = error.error.details?.problems as { field?: string }[];
      expect(problems.map((p) => p.field)).toContain(field);
    }
    const created = await post<TicketDetail>(
      "/v1/projects/dash/tickets",
      { type: "task", title: "T" },
      201,
    );
    expect(created.ticket.key).toBe("DASH-13");
    await post<ErrorBody>("/v1/projects/nope/tickets", { type: "task", title: "T" }, 404);
  });

  test("tickets created at the same time get different keys", async () => {
    await start();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        post<TicketDetail>("/v1/projects/dash/tickets", { type: "task", title: `T${i}` }, 201),
      ),
    );
    const keys = results.map((r) => r.ticket.key).sort();
    expect(new Set(keys).size).toBe(8);
    expect(store?.tickets("dash")).toHaveLength(20);
  });

  test("a ticket file made by hand at the next key is kept, not overwritten (§5.6)", async () => {
    await start();
    // Made by hand just now, before the watcher has handled them: a valid
    // file at the next key and an invalid one after it.
    const hand = join(dir, "projects/dash/tickets/DASH-13.md");
    const handText = [
      "---",
      "key: DASH-13",
      "type: task",
      "title: HAND MADE",
      "status: todo",
      "created: 2026-12-01T11:00:00Z",
      "updated: 2026-12-01T11:00:00Z",
      "---",
      "hand body",
      "",
    ].join("\n");
    await writeFile(hand, handText);
    const invalid = join(dir, "projects/dash/tickets/DASH-14.md");
    await writeFile(invalid, "---\nkey: DASH-14\ntype: nonsense\n---\n");
    const created = await post<TicketDetail>(
      "/v1/projects/dash/tickets",
      { type: "task", title: "api" },
      201,
    );
    expect(created.ticket.key).toBe("DASH-15");
    expect(await readFile(hand, "utf8")).toBe(handText);
    expect(await readFile(invalid, "utf8")).toBe("---\nkey: DASH-14\ntype: nonsense\n---\n");
    expect(store?.ticket("dash", "DASH-13")).toMatchObject({ title: "HAND MADE" });
    expect(store?.ticket("dash", "DASH-15")).toMatchObject({ title: "api" });
    const message = await lastCommit();
    expect(message).toContain("DASH-13: manual");
    expect(message).toContain("DASH-15: human");
  });
});

describe("PATCH /v1/tickets/:key", () => {
  test("changes fields and the body; null clears a field", async () => {
    await start();
    const at = tick(30);
    const updated = await patch<TicketDetail>("/v1/tickets/DASH-4", {
      title: "Inbox count, renamed",
      depends_on: null,
      labels: ["area:mods"],
      body: "## Description\n\nNew.\n",
    });
    expect(updated.ticket).toMatchObject({
      key: "DASH-4",
      title: "Inbox count, renamed",
      status: "refined",
      labels: ["area:mods"],
      updated: at.toISOString(),
      body: "## Description\n\nNew.\n",
    });
    expect(updated.ticket.depends_on).toBeUndefined();
    expect(updated.criteria).toBeNull();
    const text = await readFile(join(dir, "projects/dash/tickets/DASH-4.md"), "utf8");
    expect(text).not.toContain("depends_on");
    expect(text).toContain("created: 2026-11-20T10:00:00Z");
    expect(await lastCommit()).toContain("DASH-4: human");
  });

  test("the state, the key and invalid changes are refused", async () => {
    await start();
    const status = await patch<ErrorBody>("/v1/tickets/DASH-4", { status: "done" }, 400);
    expect(status.error.details?.problems).toEqual([
      { field: "status", message: "use POST /v1/tickets/:key/transition" },
    ]);
    const key = await patch<ErrorBody>("/v1/tickets/DASH-4", { key: "DASH-40" }, 400);
    expect(key.error.code).toBe("invalid_ticket");
    // DASH-3 → DASH-4 → DASH-3.
    const cycle = await patch<ErrorBody>("/v1/tickets/DASH-3", { depends_on: ["DASH-4"] }, 400);
    expect(cycle.error.details?.problems).toEqual([
      { field: "depends_on", message: expect.stringContaining("DASH-3 → DASH-4 → DASH-3") },
    ]);
    // DASH-2 is the parent of tasks, so it can't become a task.
    const type = await patch<ErrorBody>("/v1/tickets/DASH-2", { type: "task" }, 400);
    expect(type.error.details?.problems).toEqual([
      { field: "type", message: expect.stringContaining("DASH-3") },
    ]);
    // A story under an epic can't become an epic.
    const epic = await patch<ErrorBody>("/v1/tickets/DASH-7", { type: "epic" }, 400);
    expect(epic.error.code).toBe("invalid_ticket");
    await patch<ErrorBody>("/v1/tickets/DASH-999", { title: "x" }, 404);
    expect(store?.ticket("dash", "DASH-3")?.depends_on).toBeUndefined();
  });

  test("a ticket deleted by hand is a 409 ticket_deleted, pending or handled", async () => {
    await deletedByHand((key, status) =>
      patch<ErrorBody>(`/v1/tickets/${key}`, { title: "x" }, status),
    );
  });

  test("a ticket whose file is invalid on disk is refused", async () => {
    await start();
    const path = join(dir, "projects/dash/tickets/DASH-8.md");
    await writeFile(path, (await readFile(path, "utf8")).replace("type: bug", "type: nonsense"));
    const error = await patch<ErrorBody>("/v1/tickets/DASH-8", { title: "x" }, 409);
    expect(error.error).toMatchObject({
      code: "invalid_file",
      details: { path: "projects/dash/tickets/DASH-8.md" },
    });
    expect(await readFile(path, "utf8")).toContain("type: nonsense");
  });
});

describe("POST /v1/tickets/:key/transition", () => {
  test("a ticket deleted by hand is a 409 ticket_deleted, pending or handled", async () => {
    await deletedByHand((key, status) =>
      post<ErrorBody>(`/v1/tickets/${key}/transition`, { to: "refined" }, status),
    );
  });

  test("an allowed move is made as the person and committed", async () => {
    await start();
    const at = tick(10);
    const moved = await post<TicketDetail>("/v1/tickets/DASH-12/transition", { to: "refined" });
    expect(moved.ticket).toMatchObject({ status: "refined", updated: at.toISOString() });
    expect(moved.entered_at).toBe(at.toISOString());
    expect(store?.ticket("dash", "DASH-12")?.status).toBe("refined");
    expect(await lastCommit()).toContain("DASH-12: human");
  });

  test("a rejected move returns the reasons from the core", async () => {
    const s = await start();
    // DASH-5 waits for DASH-6, which isn't done.
    const error = await post<ErrorBody>(
      "/v1/tickets/DASH-5/transition",
      { to: "in_progress" },
      409,
    );
    const project = s.project("dash");
    const ticket = s.ticket("dash", "DASH-5") as Ticket;
    if (!project) throw new Error("no project");
    const expected = canTransition(
      ticket,
      "in_progress",
      { type: "human" },
      transitionContext(
        s,
        project,
        ticket,
        ticketCapacity(s, Topology.fromConfig(s.global), project, ticket),
        clock,
      ),
    );
    expect(expected.allowed).toBe(false);
    expect(error.error).toMatchObject({
      code: "transition_rejected",
      details: {
        ticket: "DASH-5",
        from: "refined",
        to: "in_progress",
        reasons: expected.allowed ? [] : expected.reasons,
      },
    });
    expect(error.error.details?.reasons).toContainEqual({
      code: "guard_failed",
      guard: "deps_done",
      message: "waiting for DASH-6",
    });

    // An agent-only move, a move to the same state and an unknown state.
    const actor = await post<ErrorBody>(
      "/v1/tickets/DASH-6/transition",
      { to: "agent_review" },
      409,
    );
    expect(firstReason(actor)).toBe("actor_not_allowed");
    const same = await post<ErrorBody>("/v1/tickets/DASH-4/transition", { to: "refined" }, 409);
    expect(firstReason(same)).toBe("same_state");
    const unknown = await post<ErrorBody>("/v1/tickets/DASH-4/transition", { to: "nope" }, 409);
    expect(firstReason(unknown)).toBe("unknown_state");
    expect(s.ticket("dash", "DASH-5")?.status).toBe("refined");
    expect(await isClean()).toBe(true);
  });

  test("the capacity guard uses the server's hook", async () => {
    await start({ capacity: () => "no capacity in this test" });
    const error = await post<ErrorBody>(
      "/v1/tickets/DASH-4/transition",
      { to: "in_progress" },
      409,
    );
    expect(error.error.details?.reasons).toEqual([
      { code: "guard_failed", guard: "capacity", message: "no capacity in this test" },
    ]);
  });

  test("a missing target and an unknown ticket", async () => {
    await start();
    const missing = await post<ErrorBody>("/v1/tickets/DASH-4/transition", {}, 400);
    expect(missing.error.code).toBe("invalid_request");
    await post<ErrorBody>("/v1/tickets/DASH-404/transition", { to: "todo" }, 404);
  });
});

describe("GET /v1/tickets/:key/history", () => {
  type History = { ticket: string; history: StatusChange[] };

  test("state changes, newest first, with who made them and when", async () => {
    await start();
    // The fixture was committed as `manual`, in its first state; it was
    // edited after it was created (`updated` is later than `created`), so
    // that state is only known to hold by then.
    tick(10);
    await post("/v1/tickets/DASH-12/transition", { to: "refined" });
    // A later edit in the same commit batch moves the version's `updated` on.
    const edited = tick(25);
    await patch("/v1/tickets/DASH-12", { title: "Renamed" });
    await store?.commit();
    const second = tick(10);
    await post("/v1/tickets/DASH-12/transition", { to: "cancelled" });
    // Not committed yet: the pending change and its author, timed exactly by
    // the engine's record; the change before only by its version, at or
    // after the change.
    const result = await get<History>("/v1/tickets/DASH-12/history");
    expect(result).toEqual({
      ticket: "DASH-12",
      history: [
        {
          at: second.toISOString(),
          exact: true,
          from: "refined",
          to: "cancelled",
          by: ["human"],
        },
        { at: edited.toISOString(), exact: false, from: "todo", to: "refined", by: ["human"] },
        { at: "2026-11-25T10:00:00Z", exact: false, from: null, to: "todo", by: ["manual"] },
      ],
    });
    // Committed, the same.
    await store?.commit();
    expect(await get<History>("/v1/tickets/DASH-12/history")).toEqual(result);
  });

  test("the change into the current state is timed by the transition, not a later edit", async () => {
    await start();
    const moved = tick(10);
    await post("/v1/tickets/DASH-12/transition", { to: "refined" });
    tick(25);
    await patch("/v1/tickets/DASH-12", { title: "Renamed" });
    await store?.commit();
    const { history } = await get<History>("/v1/tickets/DASH-12/history");
    expect(history[0]).toMatchObject({ at: moved.toISOString(), exact: true, to: "refined" });
  });

  test("a field edit isn't a state change; an unknown ticket is a 404", async () => {
    await start();
    await patch("/v1/tickets/DASH-4", { title: "Renamed" });
    await store?.commit();
    const result = await get<History>("/v1/tickets/DASH-4/history");
    expect(result.history).toEqual([
      { at: "2026-11-25T10:00:00Z", exact: false, from: null, to: "refined", by: ["manual"] },
    ]);
    await get<ErrorBody>("/v1/tickets/DASH-999/history", 404);
  });

  test("without git history, only the current state", async () => {
    await start();
    await rm(join(dir, ".git"), { recursive: true, force: true });
    const result = await get<History>("/v1/tickets/DASH-12/history");
    expect(result.history).toEqual([
      { at: "2026-11-25T10:00:00Z", exact: false, from: null, to: "todo", by: [] },
    ]);
  });
});

describe("POST /v1/inbox/:id/dismiss", () => {
  const id = "state_removed:dash/DASH-12@2026-11-30T10:00:00Z";
  const path = `/v1/inbox/${encodeURIComponent(id)}/dismiss`;

  test("dismisses an informational item; again is fine", async () => {
    await start();
    const result = await post<{ id: string; dismissed_at: string }>(path);
    expect(result).toEqual({ id, dismissed_at: START.toISOString() });
    const { items } = await get<{ items: InboxEntry[] }>("/v1/inbox");
    expect(items.some((i) => i.id === id)).toBe(false);
    tick();
    expect(await post<{ dismissed_at: string }>(path)).toEqual(result);
    const inbox = await inboxFile();
    expect(inbox.dismissed).toEqual([{ id, at: START.toISOString() }]);
    // The notice of the deleted DASH-99 was pruned along the way (§11).
    expect(inbox.notices?.map((n) => n.ticket)).toEqual(["DASH-12"]);
  });

  test("a dismissal is in the change feed, once", async () => {
    await start();
    const before = store?.changes.cursor();
    await post(path);
    await post(path);
    const after = store?.changes.since(before);
    // One write (the dismissal and its pruning), one `inbox` change; the
    // second call writes nothing.
    expect(after?.changes.map((c) => c.kind)).toEqual(["inbox"]);
  });

  test("other kinds can't be dismissed; unknown items are a 404", async () => {
    await start();
    const { items } = await get<{ items: InboxEntry[] }>("/v1/inbox");
    const review = items.find((i) => i.kind === "human_review");
    if (!review) throw new Error("no human_review item");
    const error = await post<ErrorBody>(
      `/v1/inbox/${encodeURIComponent(review.id)}/dismiss`,
      undefined,
      409,
    );
    expect(error.error.code).toBe("not_dismissible");
    await post<ErrorBody>("/v1/inbox/nothing/dismiss", undefined, 404);
    expect((await inboxFile()).dismissed).toEqual([]);
  });

  test("dismissals made at the same time are all kept", async () => {
    await start();
    // Two more informational notices for DASH-8 and DASH-12, both still in todo.
    const inbox = await inboxFile();
    inbox.notices = [
      ...(inbox.notices ?? []),
      {
        kind: "auto_done",
        project: "dash",
        ticket: "DASH-8",
        status: "todo",
        since: "2026-11-30T11:00:00Z",
      },
      {
        kind: "state_removed",
        project: "dash",
        ticket: "DASH-8",
        status: "todo",
        since: "2026-11-30T12:00:00Z",
      },
    ];
    await store?.writeInbox(inbox);
    const ids = (await get<{ items: InboxEntry[] }>("/v1/inbox")).items
      .filter((i) => i.kind === "state_removed" || i.kind === "auto_done")
      .map((i) => i.id);
    expect(ids).toHaveLength(3);
    await Promise.all(ids.map((i) => post(`/v1/inbox/${encodeURIComponent(i)}/dismiss`)));
    expect((await inboxFile()).dismissed.map((d) => d.id).sort()).toEqual([...ids].sort());
  });
});

describe("state entry times survive a restart (§11)", () => {
  test("leaving a state and coming back within one commit batch", async () => {
    await start();
    // A notice from before GW-1 (in todo since the fixture) leaves todo.
    await store?.writeInbox({
      notices: [
        {
          kind: "state_removed",
          project: "gateway",
          ticket: "GW-1",
          status: "todo",
          since: "2026-11-30T10:00:00Z",
        },
      ],
      dismissed: [],
    });
    for (const to of ["doing", "done"]) {
      tick(10);
      await post("/v1/tickets/GW-1/transition", { to });
    }
    const back = tick(10);
    await post("/v1/tickets/GW-1/transition", { to: "todo" });
    await server?.stop();
    server = undefined;
    // Closing commits the moves in one batch: history alone shows todo → todo.
    await store?.close();
    store = await Store.open({ dataDir: dir, commitInterval: 3_600_000 });
    expect(store.enteredAt("gateway", "GW-1")).toBe(back.toISOString());
    const recorded = JSON.parse(await readFile(join(dir, "runtime/entered.json"), "utf8"));
    expect(recorded.gateway["GW-1"]).toEqual({ status: "todo", at: back.toISOString() });
    // So the notice from before the round trip no longer holds.
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", now: () => clock });
    const { items } = await get<{ items: InboxEntry[] }>("/v1/inbox?project=gateway");
    expect(items).toEqual([]);
  });

  test("a state changed by hand later wins over the recorded entry", async () => {
    const s = await start();
    const at = tick(10);
    await post("/v1/tickets/DASH-12/transition", { to: "refined" });
    expect(s.enteredAt("dash", "DASH-12")).toBe(at.toISOString());
    // Moved by hand to todo and committed: the record no longer holds.
    const path = join(dir, "projects/dash/tickets/DASH-12.md");
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace("status: refined", "status: todo"),
    );
    await s.processEdits([path]);
    await s.commit();
    const recorded = JSON.parse(await readFile(join(dir, "runtime/entered.json"), "utf8"));
    expect(recorded.dash?.["DASH-12"]).toBeUndefined();
  });

  test("an invalid runtime/entered.json is reported and never written", async () => {
    const path = join(dir, "runtime/entered.json");
    const broken = '{ "dash": { "DASH-12": "not an entry" ';
    await writeFile(path, broken);
    const s = await start();
    expect(s.problems()).toContainEqual(expect.objectContaining({ path: "runtime/entered.json" }));
    // The move still works, and its entry time is known while the engine runs.
    const at = tick(10);
    await post("/v1/tickets/DASH-12/transition", { to: "refined" });
    expect(s.enteredAt("dash", "DASH-12")).toBe(at.toISOString());
    expect(await readFile(path, "utf8")).toBe(broken);
    expect(s.problems()).toContainEqual(expect.objectContaining({ path: "runtime/entered.json" }));
  });
});

describe("mergePatch", () => {
  test("merges objects, removes nulls and replaces the rest", () => {
    expect(
      mergePatch({ a: 1, b: { c: 2, d: 3 }, e: [1] }, { b: { c: null, x: 1 }, e: [2] }),
    ).toEqual({ a: 1, b: { d: 3, x: 1 }, e: [2] });
    const patched = mergePatch({}, JSON.parse('{"__proto__": {"polluted": true}}')) as object;
    expect(Object.getPrototypeOf(patched)).toBe(Object.prototype);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});
