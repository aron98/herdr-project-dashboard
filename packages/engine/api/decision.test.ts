/**
 * `POST /v1/tickets/:key/decision` (§8.4, §13.3): the person's decision in
 * human review. Approve closes the ticket, Cancel cancels it, and Request
 * changes moves it back to its `active` state, where the dispatcher starts a
 * rework run whose task and brief include the comment, also after
 * `review_exhausted`. Each decision is stored as
 * `reviews/<KEY>/decision-<n>.json`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Decision, GlobalConfig, Review, Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Dispatcher } from "../dispatch/dispatcher.ts";
import { plainGit } from "../dispatch/git.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { git } from "../store/git.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import { type ApiContext, apiRouter, createHandler } from "./server.ts";

const HUMAN = "human-token-0123456789";
const RUN_TOKEN = "implementer-token-0123456789";
const LIVE_TOKEN = "live-run-token-0123456789";
const NOW = new Date("2026-12-01T12:00:00Z");
const GLOBAL: GlobalConfig = {
  default_node: "gpu-box",
  nodes: {
    self: { roles: ["control"] },
    "gpu-box": { roles: ["worker"] },
    "big-box": { roles: ["worker"] },
  },
};
const topology = Topology.fromConfig(GLOBAL);
const COMMENT = "Use the event feed, not a timer.\n\nAnd keep the old test.";

let dir: string;
let configDir: string;
let store: Store;
let runtime: FakeRuntime;
let handle: (request: Request) => Promise<Response>;

function ticket(key: string, status: string): string {
  return [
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
}

/** A rejected review of `key`, round `round`. */
function rejected(key: string, round: number): (n: number) => Review {
  return () => ({
    ticket: key,
    round,
    run: `r_rev_${round}`,
    profile: "reviewer",
    base: "main@3f2c1a0",
    head: `board/${key}@9e8d7b6`,
    verdict: "reject",
    risk: "med",
    criteria: [],
    findings: [{ severity: "major", file: "src/a.ts", line: 3, title: "Off by one" }],
    submitted: `2026-12-01T11:${10 + round}:00Z`,
  });
}

beforeEach(async () => {
  dir = await tempDir();
  configDir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
  );
  for (const [key, status] of Object.entries({
    "DASH-1": "human_review",
    "DASH-2": "agent_review",
    "DASH-3": "todo",
  })) {
    await writeFile(join(dir, `projects/dash/tickets/${key}.md`), ticket(key, status));
  }
  await openStore();
  // DASH-1 was implemented on big-box and rejected in every round (§8.3).
  await store.writeRun(
    {
      id: "r_impl",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "big-box",
      terminal: "big-box/t1",
      worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1",
      branch: "board/DASH-1",
      state: "submitted",
      submitted_at: "2026-12-01T11:00:00Z",
      head: "board/DASH-1@9e8d7b6",
      started_at: "2026-12-01T10:00:00Z",
      ended_at: "2026-12-01T11:01:00Z",
    },
    { token: RUN_TOKEN },
  );
  for (let round = 1; round <= 3; round++) {
    await store.addReview("dash", "DASH-1", rejected("DASH-1", round), `agent:r_rev_${round}`);
  }
});

async function openStore(): Promise<void> {
  store = await Store.open({ dataDir: dir, global: GLOBAL, watch: false });
  runtime = new FakeRuntime({ topology }).onExec((_node, argv) => {
    const line = plainGit(argv).join(" ");
    if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
    const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
    if (commit !== undefined) {
      return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
    }
    if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
    if (line.includes("rev-list --count")) return { stdout: "2\n" };
    return {};
  });
  const context: ApiContext = {
    store,
    startedAt: NOW,
    feed: DEFAULT_FEED_OPTIONS,
    now: () => NOW,
    runtime,
  };
  handle = createHandler(
    apiRouter(context),
    HUMAN,
    () => {},
    (t) => store.runOfToken(t),
  );
}

afterEach(async () => {
  await store.close();
  await removeDir(dir);
  await removeDir(configDir);
});

async function call(
  path: string,
  body: unknown = undefined,
  { method = "POST", token = HUMAN } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handle(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const errorOf = (body: Record<string, unknown>) =>
  body.error as { code: string; details?: Record<string, unknown> };

function dispatcher(at: Date): Dispatcher {
  return new Dispatcher({
    store,
    runtime,
    nodes: new NodesService(topology, runtime, { now: () => at }),
    configDir,
    engineUrl: "http://127.0.0.1:7317",
    now: () => at,
    onError: () => {},
    delivery: { timeoutMs: 200 },
  });
}

const implementRuns = (): Run[] =>
  store.runs().filter((r) => r.kind === "implement" && r.ticket === "DASH-1");

/** A dispatcher pass at `at`: what it did for DASH-1 (DASH-2 waits for its reviewer). */
async function passFor(at: Date) {
  return (await dispatcher(at).pass()).filter((r) => r.run.ticket === "DASH-1");
}

describe("Request changes", () => {
  test("after review_exhausted, starts a rework run whose task includes the comment", async () => {
    const { status, body } = await call("/v1/tickets/DASH-1/decision", {
      decision: "changes",
      comment: COMMENT,
    });
    expect(status).toBe(200);
    expect((body.ticket as { status: string }).status).toBe("in_progress");
    const expected: Decision = {
      ticket: "DASH-1",
      number: 1,
      decision: "changes",
      comment: COMMENT,
      round: 3,
      from: "human_review",
      to: "in_progress",
      at: NOW.toISOString(),
    };
    expect(body.decision).toEqual(expected);
    expect(body.decisions).toEqual([expected]);
    const file = join(dir, "projects/dash/reviews/DASH-1/decision-1.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);

    // The dispatcher starts the rework run a minute later: same profile,
    // node and worktree, the ticket staying where the person put it.
    const later = new Date(NOW.getTime() + 60_000);
    const results = await passFor(later);
    expect(results.map((r) => [r.started, r.run.kind, r.run.ticket])).toEqual([
      [true, "implement", "DASH-1"],
    ]);
    expect(results[0]?.run).toMatchObject({
      profile: "implementer",
      node: "big-box",
      worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1",
    });
    expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");

    // The task (the last argument, `task = "argv"`) quotes the comment.
    const task =
      runtime
        .callsOf("start")
        .find((c) => c.options.labels?.["board.ticket"] === "DASH-1")
        ?.argv.at(-1) ?? "";
    expect(task).toContain(
      "## Requested changes\n\n> Use the event feed, not a timer.\n>\n> And keep the old test.",
    );
    // So does `.board/ticket.md`, with the last review's findings.
    const brief = runtime
      .callsOf("exec")
      .map((c) => plainGit(c.argv).join(" "))
      .find((l) => l.includes("# DASH-1: Ticket DASH-1"));
    expect(brief).toContain("> Use the event feed, not a timer.");
    expect(brief).toContain("Off by one");

    // One rework run per request, even once it has ended.
    const rework = results[0]?.run as Run;
    await store.updateRun(rework.id, (r) => ({
      ...r,
      state: "failed",
      ended_at: later.toISOString(),
    }));
    expect(await passFor(new Date(later.getTime() + 60_000))).toEqual([]);
    expect(implementRuns()).toHaveLength(2);
  });

  test("the decision is kept across a restart", async () => {
    await call("/v1/tickets/DASH-1/decision", { decision: "changes", comment: COMMENT });
    await store.close();
    await openStore();
    expect(store.decisions("dash").map((d) => [d.ticket, d.number, d.decision])).toEqual([
      ["DASH-1", 1, "changes"],
    ]);
    const { body } = await call("/v1/tickets/DASH-1", undefined, { method: "GET" });
    expect((body.decisions as Decision[]).map((d) => d.comment)).toEqual([COMMENT]);
  });

  test("the move and the decision are one commit", async () => {
    await store.commit();
    await call("/v1/tickets/DASH-1/decision", { decision: "changes", comment: COMMENT });
    await store.commit();
    const files = await git(dir, ["show", "--name-only", "--format=", "HEAD"]);
    expect(files.trim().split("\n").sort()).toEqual([
      "projects/dash/reviews/DASH-1/decision-1.json",
      "projects/dash/tickets/DASH-1.md",
    ]);
  });

  test("needs a comment", async () => {
    for (const comment of [undefined, "", "   "]) {
      const { status, body } = await call("/v1/tickets/DASH-1/decision", {
        decision: "changes",
        ...(comment === undefined ? {} : { comment }),
      });
      expect(status).toBe(400);
      expect(errorOf(body).code).toBe("invalid_decision");
      expect(errorOf(body).details?.problems).toEqual([
        { field: "comment", message: "Request changes takes a comment: what to change" },
      ]);
    }
    expect(store.ticket("dash", "DASH-1")?.status).toBe("human_review");
    expect(store.decisions("dash")).toEqual([]);
  });
});

describe("Approve and Cancel", () => {
  test("approve closes the ticket and starts nothing", async () => {
    const { status, body } = await call("/v1/tickets/DASH-1/decision", { decision: "approve" });
    expect(status).toBe(200);
    expect((body.ticket as { status: string }).status).toBe("done");
    // Through merging, which a project without a pull request leaves at once (§8.5).
    expect(body.decision).toMatchObject({
      decision: "approve",
      from: "human_review",
      to: "merging",
    });
    expect(body.decision).not.toHaveProperty("comment");
    expect(await passFor(new Date(NOW.getTime() + 60_000))).toEqual([]);
  });

  test("cancel cancels the ticket, keeping a comment", async () => {
    const { status, body } = await call("/v1/tickets/DASH-1/decision", {
      decision: "cancel",
      comment: "Not needed after all.",
    });
    expect(status).toBe(200);
    expect((body.ticket as { status: string }).status).toBe("cancelled");
    expect(body.decision).toMatchObject({
      number: 1,
      decision: "cancel",
      comment: "Not needed after all.",
      to: "cancelled",
    });
  });

  test("each decision gets the next number", async () => {
    await call("/v1/tickets/DASH-1/decision", { decision: "changes", comment: "Again" });
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "human_review" }), "human");
    const { body } = await call("/v1/tickets/DASH-1/decision", { decision: "approve" });
    expect((body.decisions as Decision[]).map((d) => [d.number, d.decision])).toEqual([
      [1, "changes"],
      [2, "approve"],
    ]);
  });
});

describe("refusals", () => {
  test("a ticket outside a review state is a 409 not_in_review", async () => {
    const { status, body } = await call("/v1/tickets/DASH-3/decision", { decision: "approve" });
    expect(status).toBe(409);
    expect(errorOf(body)).toMatchObject({
      code: "not_in_review",
      details: { ticket: "DASH-3", status: "todo" },
    });
  });

  test("agent review takes no human decision: a 409 transition_rejected", async () => {
    const { status, body } = await call("/v1/tickets/DASH-2/decision", { decision: "approve" });
    expect(status).toBe(409);
    const error = errorOf(body);
    expect(error.code).toBe("transition_rejected");
    expect(error.details).toMatchObject({
      ticket: "DASH-2",
      from: "agent_review",
      decision: "approve",
    });
    expect(store.decisions("dash")).toEqual([]);
  });

  test("another decision or field, an unknown ticket, and a run token are refused", async () => {
    expect((await call("/v1/tickets/DASH-1/decision", { decision: "merge" })).status).toBe(400);
    expect(
      (await call("/v1/tickets/DASH-1/decision", { decision: "approve", to: "done" })).status,
    ).toBe(400);
    expect((await call("/v1/tickets/DASH-99/decision", { decision: "approve" })).status).toBe(404);
    // A working run's token (a finished run's is no token at all).
    await store.writeRun(
      {
        id: "r_live",
        kind: "implement",
        project: "dash",
        ticket: "DASH-1",
        profile: "implementer",
        node: "big-box",
        terminal: "big-box/t9",
        worktree: null,
        branch: null,
        state: "working",
        started_at: "2026-12-01T11:50:00Z",
        ended_at: null,
      },
      { token: LIVE_TOKEN },
    );
    const byRun = await call(
      "/v1/tickets/DASH-1/decision",
      { decision: "approve" },
      { token: LIVE_TOKEN },
    );
    expect(byRun.status).toBe(403);
    expect(errorOf(byRun.body).code).toBe("run_token_refused");
    expect(store.ticket("dash", "DASH-1")?.status).toBe("human_review");
  });
});

test("GET /v1/tickets/:key lists the review rounds and decisions", async () => {
  const { body } = await call("/v1/tickets/DASH-1", undefined, { method: "GET" });
  expect((body.reviews as Review[]).map((r) => r.round)).toEqual([1, 2, 3]);
  expect(body.decisions).toEqual([]);
  const other = await call("/v1/tickets/DASH-3", undefined, { method: "GET" });
  expect(other.body.reviews).toEqual([]);
});
