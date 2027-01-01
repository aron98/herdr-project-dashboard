/**
 * Sign-off through the API (§7.12, §13.3): the person approves and refuses,
 * a run asks for its own ticket only, and who may do which. The behaviour
 * behind it is tested in `dispatch/elevation.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentProfile, GlobalConfig, RunKind } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import { apiRouter, createHandler } from "./server.ts";

const HUMAN = "human-token-0123456789";
const TOKENS = {
  implement: "implementer-token-0123456789",
  review: "reviewer-token-0123456789",
} as const;
const omac: AgentProfile = { argv: ["claude"], sandbox: "omac" };
const GLOBAL: GlobalConfig = {
  agents: { implementer: omac, reviewer: omac, planner: omac, chat: omac },
  permissions: { mail: { skills: ["mail"] }, push: { git_push: true } },
};
const NOW = new Date("2026-12-01T12:00:00Z");

let dir: string;
let store: Store;
let runtime: FakeRuntime;
let handle: (request: Request) => Promise<Response>;

const ticketFile = (key: string, status: string, extra: string[] = []) =>
  [
    "---",
    `key: ${key}`,
    "type: task",
    `title: Ticket ${key}`,
    `status: ${status}`,
    ...extra,
    "created: 2026-11-30T10:00:00Z",
    "updated: 2026-11-30T10:00:00Z",
    "---",
    "",
  ].join("\n");

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "https://example.com/dash.git"\n',
  );
  const tickets = join(dir, "projects/dash/tickets");
  await writeFile(join(tickets, "DASH-1.md"), ticketFile("DASH-1", "in_progress"));
  await writeFile(
    join(tickets, "DASH-2.md"),
    ticketFile("DASH-2", "refined", ["permissions: [mail, push]"]),
  );
  store = await Store.open({ dataDir: dir, watch: false, global: GLOBAL });
  runtime = new FakeRuntime({ topology: Topology.fromConfig(GLOBAL) });
  const agent = await runtime.start("self", ["agent"], {});
  for (const kind of ["implement", "review"] as const) await run(kind, agent.address);
  handle = createHandler(
    apiRouter({ store, runtime, startedAt: NOW, feed: DEFAULT_FEED_OPTIONS, now: () => NOW }),
    HUMAN,
    () => {},
    (t) => store.runOfToken(t),
  );
});

afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

async function run(kind: Extract<RunKind, "implement" | "review">, terminal: string) {
  await store.writeRun(
    {
      id: `r_${kind}`,
      kind,
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "self",
      terminal,
      worktree: "/home/dev/wt/DASH-1",
      branch: "board/DASH-1",
      state: "working",
      permissions: { sets: ["default"], pre_approved: [], enforced: false },
      started_at: "2026-12-01T11:00:00Z",
      ended_at: null,
    },
    { token: TOKENS[kind] },
  );
}

async function call(key: string, action: string, body?: unknown, token: string = HUMAN) {
  const response = await handle(
    new Request(`http://127.0.0.1/v1/tickets/${key}/permissions/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  // biome-ignore lint/suspicious/noExplicitAny: the assertions check the shape
  const value = (await response.json()) as any;
  return { status: response.status, body: value, code: value.error?.code as string | undefined };
}

describe("the person's sign-off", () => {
  test("approve and refuse name their sets and answer with the ticket", async () => {
    const approved = await call("DASH-2", "approve", { sets: ["mail"] });
    expect(approved).toMatchObject({ status: 200, body: { approved: ["mail"] } });
    expect(
      approved.body.permissions.requests.map((r: { set: string; state: string }) => [
        r.set,
        r.state,
      ]),
    ).toEqual([
      ["mail", "approved"],
      ["push", "needs_sign_off"],
    ]);
    // Without a body: every set that needs sign-off.
    const refused = await call("DASH-2", "refuse");
    expect(refused).toMatchObject({ status: 200, body: { refused: ["push"] } });
    expect(refused.body.ticket.permissions).toEqual(["mail"]);
  });

  test("without a body, only what the item asks for: not the sets a restart keeps", async () => {
    await store.updateRun("r_implement", (r) => ({
      ...r,
      permissions: {
        sets: ["default", "mail"],
        pre_approved: [],
        enforced: true,
        elevation: {
          sets: ["mail"],
          approved_at: "2026-12-01T11:00:00Z",
          how: "elevation",
          asked: [{ set: "mail", by: "human" }],
        },
      },
    }));
    await store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({ ...t, permissions: ["mail", "push"] }),
      "human",
    );
    const refused = await call("DASH-1", "refuse");
    expect(refused).toMatchObject({ status: 200, body: { refused: ["push"] } });
    expect(refused.body.ticket.permissions).toEqual(["mail"]);
  });

  test("the errors of §13.3", async () => {
    expect(await call("DASH-9", "approve")).toMatchObject({ status: 404 });
    expect(await call("DASH-1", "approve")).toMatchObject({ status: 400, code: "not_requested" });
    expect(await call("DASH-2", "approve", { sets: [] })).toMatchObject({
      status: 400,
      code: "invalid_request",
    });
    expect(await call("DASH-2", "approve")).toMatchObject({
      status: 409,
      code: "needs_ssh_remote",
      body: { error: { details: { sets: ["push"] } } },
    });
    store.setGlobal({ permissions: GLOBAL.permissions });
    expect(await call("DASH-2", "approve", { sets: ["mail"] })).toMatchObject({
      status: 409,
      code: "needs_sandbox",
    });
  });

  test("a run token can neither approve nor refuse, not even for its own ticket", async () => {
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, permissions: ["mail"] }), "human");
    for (const action of ["approve", "refuse"]) {
      expect((await call("DASH-1", action, {}, TOKENS.implement)).status).toBe(403);
    }
    expect(store.grants.all()).toEqual([]);
    expect(store.ticket("dash", "DASH-1")?.permissions).toEqual(["mail"]);
  });
});

describe("a run's request", () => {
  const ask = { sets: ["mail"], reason: "Mail the notes" };

  test("adds the set to its ticket and ends the run", async () => {
    const answer = await call("DASH-1", "request", ask, TOKENS.implement);
    expect(answer).toMatchObject({
      status: 200,
      body: { granted: false, requested: ["mail"], run: { id: "r_implement", state: "stopped" } },
    });
    expect(store.ticket("dash", "DASH-1")?.permissions).toEqual([
      { set: "mail", by: "agent:r_implement", reason: "Mail the notes" },
    ]);
  });

  test("is refused for another ticket, another kind of run and the person", async () => {
    expect((await call("DASH-2", "request", ask, TOKENS.implement)).status).toBe(403);
    expect(await call("DASH-1", "request", ask, TOKENS.review)).toMatchObject({
      status: 403,
      code: "run_token_refused",
    });
    expect((await call("DASH-1", "request", ask)).status).toBe(403);
    expect(store.ticket("dash", "DASH-1")?.permissions).toBeUndefined();
  });

  test("needs a reason and known sets", async () => {
    expect(
      await call("DASH-1", "request", { sets: ["mail"], reason: " " }, TOKENS.implement),
    ).toMatchObject({ status: 400, code: "invalid_request" });
    expect(
      await call("DASH-1", "request", { ...ask, sets: ["nope"] }, TOKENS.implement),
    ).toMatchObject({ status: 400, code: "unknown_permission_set" });
    expect(store.run("r_implement")?.ended_at).toBeNull();
  });
});
