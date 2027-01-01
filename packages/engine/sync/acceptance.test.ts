/**
 * A ticket made of an outsider's issue waits until the person accepts it
 * (§14.7), whatever state it is in and whoever else moves it: no run starts
 * on it, and no answer, prompt or file of a run has its body or criteria.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_WORKFLOW, type Run, type Ticket } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { restartRun } from "../dispatch/actions.ts";
import { briefFor } from "../dispatch/brief.ts";
import { Dispatcher } from "../dispatch/dispatcher.ts";
import { startRun } from "../dispatch/start.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { git } from "../store/git.ts";
import { APP, OUTSIDER, PERSON, RUN_TOKEN, SyncHarness } from "./harness.test-helpers.ts";

const topology = Topology.fromConfig({});
const TITLE = "Outside request";
const BODY = "Evil words.\n\n## Acceptance criteria\n\n- [ ] Evil criterion\n";
const EVIL = /evil/i;

let h: SyncHarness;
let runtime: FakeRuntime;
beforeEach(async () => {
  runtime = new FakeRuntime({ topology }).onExec((_node, argv) => {
    const line = argv.join(" ");
    if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
    const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
    if (commit) return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
    if (line.includes("rev-parse --verify")) return { code: 1 };
    if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
    if (line.includes("rev-list --count")) return { stdout: "2\n" };
    return {};
  });
  h = await SyncHarness.create();
  h.api = { runtime };
});
afterEach(() => h.close());

const WORK = { "DASH-1": [{ type: "task", title: "Work", status: "in_progress" }] } as const;

const RUN: Run = {
  id: "r_work",
  kind: "implement",
  project: "dash",
  ticket: "DASH-1",
  profile: "implementer",
  node: "self",
  terminal: "t1",
  worktree: "/home/dev/wt",
  branch: "board/DASH-1",
  state: "working",
  started_at: "2026-12-16T10:00:00Z",
  ended_at: null,
};

/** Links with an outsider's issue there before; answers its ticket's key. */
async function imported(into: string, options: Record<string, unknown> = {}): Promise<string> {
  const tickets = Object.fromEntries(
    Object.entries(WORK).map(([key, [fields]]) => [key, [{ ...fields }]]),
  );
  await h.setUp(tickets as unknown as Parameters<SyncHarness["setUp"]>[0]);
  await h.store.writeRun(RUN);
  const { number } = h.opened({ title: TITLE, body: BODY, author: OUTSIDER });
  await h.link({ into, ...options });
  return h.ticketOf(number)?.key as string;
}

const startOptions = () => ({
  store: h.store,
  runtime,
  topology,
  configDir: h.dir,
  engineUrl: "http://127.0.0.1:7317",
  now: () => h.clock,
});

function dispatcher(): Dispatcher {
  return new Dispatcher({
    ...startOptions(),
    nodes: new NodesService(topology, runtime, { now: () => h.clock }),
    onError: () => {},
    delivery: { timeoutMs: 200 },
  });
}

/** What a run that discovers `title` again is answered of the ticket that has it. */
async function discovered(as: Run, title = TITLE): Promise<string> {
  h.run = as;
  const response = await h.call(
    "POST",
    "/v1/projects/dash/tickets",
    { type: "task", title, body: "Seen too.", discovered_from: as.ticket },
    RUN_TOKEN,
  );
  expect(response.status).toBe(200);
  return response.text();
}

/** Nothing of `key`'s text gets out: an answer, the dispatcher, a planning run. */
async function expectWaits(key: string): Promise<void> {
  expect(h.ticket(key).from_outside).toBe("waiting");
  const answer = await discovered(RUN);
  expect(answer).toContain(`"key":"${key}"`);
  expect(answer).not.toMatch(EVIL);
  h.run = { ...RUN, ticket: key };
  const own = await h.call("GET", `/v1/tickets/${key}`, undefined, RUN_TOKEN);
  expect(own.status).toBe(200);
  expect(await own.text()).not.toMatch(EVIL);

  const d = dispatcher();
  await d.pass();
  const project = h.store.project("dash");
  if (!project) throw new Error("no project");
  await d.plan(project, "Plan it");
  expect(h.store.runs().filter((r) => r.ticket === key)).toEqual([]);
  expect(h.store.runs().some((r) => r.kind === "plan" && r.state === "working")).toBe(true);
  expect(JSON.stringify(runtime.calls)).not.toMatch(EVIL);
}

/** A run reads it now. */
async function expectRead(key: string): Promise<void> {
  expect(h.ticket(key).from_outside).toBe("accepted");
  const answer = await discovered(RUN);
  expect(answer).toContain("Evil words.");
  expect(answer).toContain('"text":"Evil criterion"');
}

/** A `PUT` of the workflow with these states and transitions. */
async function putWorkflow(change: Partial<typeof DEFAULT_WORKFLOW>, moves?: unknown) {
  const { states, transitions } = { ...DEFAULT_WORKFLOW, ...change };
  await h.ok("PUT", "/v1/projects/dash/workflow", {
    workflow: { states, transitions },
    ...(moves ? { moves } : {}),
  });
}

describe("an outsider's issue there before the link", () => {
  for (const into of ["triage", "todo", "refined"]) {
    test(`--into ${into}: waits, then the person accepts it where it is`, async () => {
      const key = await imported(into);
      expect(h.ticket(key).status).toBe(into);
      await expectWaits(key);
      // The person sees it, and is asked in whatever state it is.
      expect(JSON.stringify(await h.ok("GET", `/v1/tickets/${key}`))).toContain("Evil criterion");
      expect(h.inbox("triage").map((i) => i.ticket)).toEqual([key]);

      await h.ok("POST", `/v1/tickets/${key}/accept`);
      expect(h.ticket(key).status).toBe(into);
      expect(h.inbox("triage").map((i) => i.ticket)).toEqual(into === "triage" ? [key] : []);
      await expectRead(key);
      runtime.calls.length = 0;
      await dispatcher().pass();
      const runs = h.store.runs().filter((r) => r.ticket === key);
      expect(runs.map((r) => [r.kind, r.state])).toEqual(
        into === "refined" ? [["implement", "working"]] : [],
      );
      if (into === "refined") expect(JSON.stringify(runtime.calls)).toContain("Evil words.");
    });
  }

  test("the person's move accepts it, and it says so after a restart", async () => {
    const key = await imported("todo");
    await h.restart();
    await expectWaits(key);
    await h.move(key, "refined");
    await h.restart();
    await expectRead(key);
  });

  test("an issue of the person's own doesn't wait", async () => {
    await h.setUp();
    const { number } = h.opened({ title: "Mine", body: "Mine.", author: PERSON });
    await h.link({ into: "refined" });
    const mine = h.ticketOf(number) as Ticket;
    expect(mine.from_outside).toBeUndefined();
    await dispatcher().pass();
    expect(h.store.runs().map((r) => [r.ticket, r.state])).toEqual([[mine.key, "working"]]);
    expect(await h.refused("POST", `/v1/tickets/${mine.key}/accept`)).toEqual([
      409,
      "nothing_to_accept",
    ]);
  });
});

describe("what doesn't accept it", () => {
  test("a workflow change that adds an earlier triage state (the review's repro)", async () => {
    const key = await imported("triage");
    const inbox = {
      id: "incoming",
      name: "Incoming",
      category: "todo" as const,
      on_enter: [{ effect: "notify" as const }],
    };
    await putWorkflow({
      states: [inbox, ...DEFAULT_WORKFLOW.states],
      transitions: [
        ...DEFAULT_WORKFLOW.transitions,
        { from: "incoming", to: "todo", actor: ["human"] },
      ],
    });
    expect(h.ticket(key).status).toBe("triage");
    await expectWaits(key);
  });

  test("a workflow change that removes its state, also into one the person chose", async () => {
    const key = await imported("triage");
    const without = {
      states: DEFAULT_WORKFLOW.states.filter((s) => s.id !== "triage"),
      transitions: DEFAULT_WORKFLOW.transitions.filter(
        (t) => t.from !== "triage" && t.to !== "triage",
      ),
    };
    await putWorkflow(without, { triage: "refined" });
    expect(h.ticket(key).status).toBe("refined");
    await expectWaits(key);
  });

  test("a move the sync takes from GitHub, even the person's", async () => {
    const key = await imported("todo", { status: "label" });
    h.edit(key, { addLabels: ["status:refined"] }, PERSON);
    await h.pass();
    expect(h.ticket(key).status).toBe("refined");
    await expectWaits(key);
  });

  test("the engine's own move, an edit of the person's, a hand edit of the state", async () => {
    const key = await imported("todo");
    await h.store.updateTicket("dash", key, (t) => ({ ...t, status: "triage" }), "system");
    await h.patch(key, { priority: 1 });
    await h.sync.stop();
    await h.store.close();
    const file = Bun.file(h.ticketPath(key));
    await file.write((await file.text()).replace("status: triage", "status: refined"));
    await h.open();
    expect(h.ticket(key).status).toBe("refined");
    await expectWaits(key);
  });

  test("cancelling it", async () => {
    const key = await imported("todo");
    await h.move(key, "cancelled");
    expect(h.ticket(key).from_outside).toBe("waiting");
    expect(h.inbox("triage")).toEqual([]);
  });

  test("a write that names the field, by the person or a run", async () => {
    const key = await imported("todo");
    for (const from_outside of ["accepted", null]) {
      expect((await h.refused("PATCH", `/v1/tickets/${key}`, { from_outside }))[0]).toBe(400);
    }
    h.run = { ...RUN, ticket: key };
    for (const [method, path] of [
      ["POST", "accept"],
      ["POST", "transition"],
    ] as const) {
      const answer = await h.call(method, `/v1/tickets/${key}/${path}`, { to: "todo" }, RUN_TOKEN);
      expect(answer.status).toBe(403);
    }
    await expectWaits(key);
  });

  test("unlinking and linking again", async () => {
    const key = await imported("refined");
    await h.ok("POST", "/v1/projects/dash/sync/unlink");
    await expectWaits(key);
    await h.link({ into: "todo" });
    await expectWaits(key);
    await h.ok("POST", `/v1/tickets/${key}/accept`);
    await h.ok("POST", "/v1/projects/dash/sync/unlink");
    await h.link();
    await expectRead(key);
  });
});

describe("a run of another way", () => {
  /** A workflow in which agents may do anything, and a ticket forced into `status`. */
  async function forced(status: string): Promise<string> {
    const key = await imported("todo");
    await h.store.updateTicket("dash", key, (t) => ({ ...t, status }), "system");
    return key;
  }

  test("no review, rework, restart or late start on it", async () => {
    const key = await forced("agent_review");
    await dispatcher().pass();
    expect(h.store.runs().filter((r) => r.ticket === key)).toEqual([]);

    // In progress after "Request changes" or a failed run, say.
    await h.store.updateTicket("dash", key, (t) => ({ ...t, status: "in_progress" }), "system");
    const failed: Run = {
      ...RUN,
      id: "r_failed",
      ticket: key,
      state: "failed",
      ended_at: "2026-12-16T10:05:00Z",
    };
    await h.store.writeRun(failed);
    await dispatcher().pass();
    await expect(restartRun(startOptions(), failed)).rejects.toMatchObject({
      code: "not_restartable",
    });

    // Planned before, by whatever plan: the start itself asks again.
    const project = h.store.project("dash");
    if (!project) throw new Error("no project");
    const node = topology.control;
    const again = await startRun({ ...startOptions(), restart: true }, project, {
      ticket: h.ticket(key),
      to: "in_progress",
      node,
    });
    expect(again).toMatchObject({ started: false, run: { state: "cancelled" } });
    await h.store.updateTicket("dash", key, (t) => ({ ...t, status: "refined" }), "system");
    const late = await startRun(startOptions(), project, {
      ticket: h.ticket(key),
      to: "in_progress",
      node,
    });
    expect(late).toMatchObject({ started: false, run: { state: "cancelled" } });
    expect(h.ticket(key).status).toBe("refined");
    expect(briefFor(h.store, project, h.ticket(key))).not.toMatch(EVIL);
    expect(JSON.stringify(runtime.calls)).not.toMatch(EVIL);
  });

  test("a hand-off after a usage limit waits", async () => {
    const key = await forced("in_progress");
    await h.store.writeRun({
      ...RUN,
      id: "r_limited",
      ticket: key,
      state: "stopped",
      ended_at: "2026-12-16T10:05:00Z",
      limit: { account: "a", reason: "session", until: "2026-12-16T10:06:00Z" },
    });
    await dispatcher().pass();
    expect(h.store.runs().filter((r) => r.ticket === key)).toHaveLength(1);
    await h.ok("POST", `/v1/tickets/${key}/accept`);
    await dispatcher().pass();
    expect(h.store.runs().find((r) => r.handed_off_from === "r_limited")?.ticket).toBe(key);
  });

  test("a review submitted for it isn't answered with its criteria", async () => {
    const key = await forced("agent_review");
    const review: Run = {
      ...RUN,
      id: "r_review",
      kind: "review",
      ticket: key,
      base: "main@3f2c1a0",
      head: `board/${key}@9e8d7b6`,
    };
    await h.store.writeRun(review);
    h.run = review;
    const body = { verdict: "pass", risk: "low", criteria: [], findings: [] };
    const answer = await h.call("POST", `/v1/tickets/${key}/reviews`, body, RUN_TOKEN);
    const text = await answer.text();
    expect([answer.status, text]).toEqual([409, expect.stringContaining("not_in_review")]);
    expect(text).not.toMatch(EVIL);
  });
});

describe("afterwards", () => {
  test("an outsider's later edit of an accepted issue isn't taken, and it stays accepted", async () => {
    const key = await imported("todo");
    await h.ok("POST", `/v1/tickets/${key}/accept`);
    h.edit(key, { body: "Worse words." }, OUTSIDER);
    await h.pass();
    expect(h.ticket(key).body).toBe(BODY);
    expect(h.issue(key).body).toContain("Evil words.");
    await expectRead(key);
    expect(await discovered(RUN)).not.toContain("Worse words.");
  });

  test("one whose issue is gone isn't posted as the App's until it is accepted", async () => {
    const key = await imported("todo");
    const { number } = h.issue(key);
    const issue = h.issues().find((i) => i.number === number);
    if (issue) issue.gone = true;
    h.tick(3700);
    await h.pass();
    expect(h.ticket(key).external ?? null).toBeNull();
    await h.sync.pass("dash", { poll: true });
    await h.ok("POST", "/v1/projects/dash/sync/now", { export: [key] });
    await h.pass();
    expect(h.ticket(key).external ?? null).toBeNull();
    expect(await h.ok("GET", `/v1/tickets/${key}`)).toMatchObject({ sync: { held: true } });
    await expectWaits(key);
    await h.ok("POST", `/v1/tickets/${key}/accept`);
    await h.pass();
    expect(h.issue(key).body).toContain("Evil words.");
  });
});

describe("tickets imported before this was recorded (data format 2)", () => {
  /** Puts the data folder back to format 2, whose tickets say nothing. */
  async function asFormat2(): Promise<void> {
    await h.sync.stop();
    await h.store.close();
    const data = join(h.dir, "data");
    for (const ticket of h.store.tickets("dash")) {
      const file = Bun.file(h.ticketPath(ticket.key));
      await file.write((await file.text()).replace(/^from_outside: .*\n/m, ""));
    }
    await writeFile(join(data, "data-format"), "2\n");
    await git(data, ["add", "--all"]);
    await git(data, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--quiet",
      "-m",
      "Old engine",
    ]);
    await h.open();
  }

  test("they wait from the start; the first poll says whose they are", async () => {
    const mine = h.opened({ title: "Mine", body: "Mine.", author: PERSON });
    const key = await imported("refined");
    const own = h.ticketOf(mine.number)?.key as string;
    await asFormat2();
    expect(h.ticket(key).from_outside).toBe("unknown");
    expect(h.ticket(own).from_outside).toBe("unknown");
    // The board's own ticket, whose issue the link made.
    expect(h.ticket("DASH-1").external).toBeDefined();
    expect(h.ticket("DASH-1").from_outside).toBeUndefined();
    await dispatcher().pass();
    expect(h.store.runs().filter((r) => r.ticket !== "DASH-1")).toEqual([]);
    expect(await discovered(RUN)).not.toMatch(EVIL);

    await h.sync.start();
    await h.pass();
    expect(h.ticket(own).from_outside).toBeUndefined();
    await expectWaits(key);
  });

  test("one whose issue the App opened waits when an outsider wrote its body since", async () => {
    const edited = h.opened({ title: "Edited", body: "Fine.", author: APP });
    const own = h.opened({ title: "Own", body: "Fine.", author: APP });
    h.github.issues.edit(h.github.knownRepo(h.repo), edited.number, OUTSIDER, {
      body: "Evil words.",
    });
    await h.setUp({});
    await h.link({ into: "refined" });
    const key = h.ticketOf(edited.number)?.key as string;
    const ours = h.ticketOf(own.number)?.key as string;
    expect(h.ticket(key).from_outside).toBe("waiting");
    await asFormat2();
    expect(h.ticket(key).from_outside).toBe("unknown");
    await h.sync.start();
    await h.pass();
    expect(h.ticket(key).from_outside).toBe("waiting");
    expect(h.ticket(ours).from_outside).toBeUndefined();
  });

  test("one of an unlinked project waits until it is accepted or linked again", async () => {
    const key = await imported("refined");
    await h.ok("POST", "/v1/projects/dash/sync/unlink");
    await asFormat2();
    expect(h.ticket(key).from_outside).toBe("unknown");
    await h.sync.start();
    await dispatcher().pass();
    expect(h.store.runs().filter((r) => r.ticket === key)).toEqual([]);
    await h.link();
    await expectWaits(key);
  });

  test("accepted before the poll, it stays accepted", async () => {
    const key = await imported("todo");
    await asFormat2();
    await h.ok("POST", `/v1/tickets/${key}/accept`);
    await h.sync.start();
    await h.pass();
    await expectRead(key);
  });
});
