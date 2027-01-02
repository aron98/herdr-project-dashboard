import { describe, expect, test } from "bun:test";
import { durationMs } from "../model/common.ts";
import type { InboxNotice } from "../model/inbox.ts";
import { DEFAULT_INBOX_WEIGHTS, type InboxItem, InboxItemSchema } from "../model/inbox.ts";
import type { Workflow } from "../model/workflow.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  deriveInbox,
  dismissInboxItem,
  dueTime,
  type InboxInput,
  type InboxProject,
  type InboxRun,
  type InboxTicket,
  inboxSubject,
  inboxWeights,
  newToastItems,
  noticeItemId,
  pruneInbox,
} from "./index.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const T0 = "2026-11-29T10:00:00Z";

function ticket(key: string, status: string, extra: Partial<InboxTicket> = {}): InboxTicket {
  return { key, status, created: T0, updated: T0, ...extra };
}

function run(id: string, ticketKey: string | null, extra: Partial<InboxRun> = {}): InboxRun {
  return {
    id,
    kind: ticketKey === null ? "plan" : "implement",
    ticket: ticketKey,
    state: "working",
    started_at: "2026-11-30T10:00:00Z",
    ended_at: null,
    ...extra,
  };
}

function project(extra: Partial<InboxProject> = {}): InboxProject {
  return {
    slug: "dash",
    workflow: DEFAULT_WORKFLOW,
    tickets: [],
    maxRounds: 3,
    dueWarning: "2d",
    timezone: "UTC",
    ...extra,
  };
}

function inbox(projects: InboxProject[], extra: Partial<InboxInput> = {}): InboxItem[] {
  const items = deriveInbox({ projects, now: NOW, ...extra });
  for (const item of items) expect(InboxItemSchema.safeParse(item).success).toBe(true);
  return items;
}

const kinds = (items: InboxItem[]) => items.map((i) => `${i.kind} ${i.ticket ?? i.draft ?? i.run}`);

describe("inbox kinds", () => {
  test("a chat run raises an item only while it is blocked, naming its chat (§9.3)", () => {
    const chat = "c_0123456789ab";
    const of = (state: InboxRun["state"]) =>
      inbox([project({ runs: [run("r_1", null, { kind: "chat", chat, state })] })]);
    for (const state of ["working", "stopped", "failed", "cancelled"] as const) {
      expect(of(state)).toEqual([]);
    }
    const [item, ...rest] = of("blocked");
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: "agent_blocked", run: "r_1", run_kind: "chat", chat });
    expect(inboxSubject(item as InboxItem)).toBe("dash chat");
  });

  test("human_review: a ticket in a review state with notify (D32)", () => {
    const items = inbox([
      project({
        tickets: [
          ticket("DASH-1", "human_review", { updated: "2026-11-30T09:00:00Z" }),
          ticket("DASH-2", "agent_review"),
          ticket("DASH-3", "in_progress"),
        ],
      }),
    ]);
    expect(items).toEqual([
      {
        id: "human_review:dash/DASH-1",
        kind: "human_review",
        project: "dash",
        ticket: "DASH-1",
        since: "2026-11-30T09:00:00Z",
        rank: 80,
      },
    ]);
  });

  test("human_review is as old as the latest review that sent the ticket there", () => {
    const items = inbox([
      project({
        tickets: [ticket("DASH-1", "human_review", { updated: "2026-11-30T12:00:00Z" })],
        reviews: [
          { ticket: "DASH-1", round: 2, verdict: "pass", submitted: "2026-11-30T11:00:00Z" },
          { ticket: "DASH-1", round: 1, verdict: "reject", submitted: "2026-11-30T08:00:00Z" },
        ],
      }),
    ]);
    expect(kinds(items)).toEqual(["human_review DASH-1"]);
    expect(items[0]?.since).toBe("2026-11-30T11:00:00Z");
  });

  test("ticket items are as old as the ticket's stay in its state, when known", () => {
    const entered = "2026-11-30T11:30:00Z";
    const reviews = [1, 2, 3].map((round) => ({
      ticket: "DASH-2",
      round,
      verdict: "reject" as const,
      submitted: `2026-11-30T0${round}:00:00Z`,
    }));
    const items = inbox([
      project({
        tickets: [
          ticket("DASH-1", "human_review", { entered_at: entered }),
          ticket("DASH-2", "human_review", { entered_at: entered }),
          ticket("DASH-3", "triage", { created: "2026-11-01T00:00:00Z", entered_at: entered }),
        ],
        reviews: [
          { ticket: "DASH-1", round: 1, verdict: "pass", submitted: "2026-11-30T11:00:00Z" },
          ...reviews,
        ],
      }),
    ]);
    expect(items.map((i) => [i.kind, i.ticket, i.since])).toEqual([
      ["human_review", "DASH-1", entered],
      ["review_exhausted", "DASH-2", entered],
      ["triage", "DASH-3", entered],
    ]);
  });

  test("review_exhausted: the latest review rejected and no rounds are left", () => {
    const reviews = [1, 2, 3].map((round) => ({
      ticket: "DASH-1",
      round,
      verdict: "reject" as const,
      submitted: `2026-11-30T0${round}:00:00Z`,
    }));
    const items = inbox([
      project({ tickets: [ticket("DASH-1", "human_review")], reviews: [...reviews].reverse() }),
    ]);
    expect(items).toEqual([
      {
        id: "review_exhausted:dash/DASH-1",
        kind: "review_exhausted",
        project: "dash",
        ticket: "DASH-1",
        reason: "review rejected 3 times",
        since: "2026-11-30T03:00:00Z",
        rank: 80,
      },
    ]);
    // With rounds left, the same rejection isn't exhausted (a human moved it there).
    const more = inbox([
      project({ tickets: [ticket("DASH-1", "human_review")], reviews, maxRounds: 4 }),
    ]);
    expect(kinds(more)).toEqual(["human_review DASH-1"]);
  });

  test("triage: a ticket in any other state with notify (D32)", () => {
    const items = inbox([
      project({ tickets: [ticket("DASH-5", "triage", { created: "2026-11-30T07:00:00Z" })] }),
    ]);
    expect(items).toEqual([
      {
        id: "triage:dash/DASH-5",
        kind: "triage",
        project: "dash",
        ticket: "DASH-5",
        since: "2026-11-30T07:00:00Z",
        rank: 40,
      },
    ]);
  });

  test("notify follows the project's workflow, not state names", () => {
    const workflow: Pick<Workflow, "states"> = {
      states: [
        { id: "inbox", name: "Inbox", category: "todo", on_enter: [{ effect: "notify" }] },
        { id: "qa", name: "QA", category: "review", on_enter: [{ effect: "notify" }] },
        { id: "human_review", name: "Human review", category: "review" },
        { id: "done", name: "Done", category: "done" },
      ],
    };
    const items = inbox([
      project({
        workflow,
        tickets: [
          ticket("DASH-1", "inbox"),
          ticket("DASH-2", "qa"),
          ticket("DASH-3", "human_review"),
          ticket("DASH-4", "gone"),
        ],
      }),
    ]);
    expect(kinds(items)).toEqual(["human_review DASH-2", "triage DASH-1"]);
  });

  test("agent_blocked: a blocked run, also of a planning run", () => {
    const items = inbox([
      project({
        tickets: [ticket("DASH-1", "in_progress")],
        runs: [
          run("r1", "DASH-1", { state: "blocked" }),
          run("r2", null, { state: "blocked" }),
          run("r3", "DASH-1", { state: "working" }),
          run("r4", "DASH-99", { state: "blocked" }),
        ],
      }),
    ]);
    expect(items.map((i) => [i.id, i.kind, i.ticket, i.run])).toEqual([
      ["agent_blocked:dash/r1", "agent_blocked", "DASH-1", "r1"],
      ["agent_blocked:dash/r2", "agent_blocked", null, "r2"],
    ]);
    expect(items[0]?.since).toBe("2026-11-30T10:00:00Z");
  });

  test("agent_stopped: a stopped or failed run, while it is the ticket's latest", () => {
    const ended = "2026-11-30T11:00:00Z";
    const stopped = run("r1", "DASH-1", { state: "stopped", ended_at: ended });
    const failed = run("r2", "DASH-2", { state: "failed", ended_at: ended });
    const items = inbox([
      project({
        tickets: [ticket("DASH-1", "in_progress"), ticket("DASH-2", "agent_review")],
        runs: [stopped, failed],
      }),
    ]);
    expect(items.map((i) => [i.kind, i.ticket, i.run, i.reason, i.since])).toEqual([
      ["agent_stopped", "DASH-1", "r1", "the run stopped without submitting", ended],
      ["agent_stopped", "DASH-2", "r2", "the run failed", ended],
    ]);
  });

  test("agent_stopped: a run that only the stop grace ended may have asked something (§7.8)", () => {
    const over = { state: "stopped", ended_at: "2026-11-30T11:00:00Z", rested: true } as const;
    const items = inbox([
      project({ tickets: [ticket("DASH-1", "agent_review")], runs: [run("r1", "DASH-1", over)] }),
    ]);
    expect(items).toMatchObject([
      {
        kind: "agent_stopped",
        rested: true,
        reason: "the agent stopped without submitting; it may have asked something",
      },
    ]);
  });

  test("agent_stopped: never for a run that stopped at a usage limit (§7.11)", () => {
    const ended = "2026-11-30T11:00:00Z";
    const limit = { account: "company", reason: "session" as const, until: "2026-12-01T15:00:00Z" };
    const items = inbox([
      project({
        tickets: [ticket("DASH-1", "in_progress")],
        runs: [
          run("r1", "DASH-1", { state: "stopped", ended_at: ended, limit }),
          run("r2", null, { state: "stopped", ended_at: ended, limit }),
        ],
      }),
    ]);
    expect(items).toEqual([]);
  });

  test("agent_stopped: a run at a usage limit on a ticket set to agent: never has no hand-off (§7.11)", () => {
    const ended = "2026-11-30T11:00:00Z";
    const limit = { account: "company", reason: "session" as const, until: "2026-12-01T15:00:00Z" };
    const never = { agent: "never" as const };
    const items = inbox([
      project({
        tickets: [
          { ...ticket("DASH-1", "in_progress"), ...never },
          { ...ticket("DASH-2", "refined"), ...never },
        ],
        runs: [
          run("r1", "DASH-1", { state: "stopped", ended_at: ended, limit }),
          run("r2", "DASH-2", { state: "stopped", ended_at: ended, limit }),
        ],
      }),
    ]);
    expect(items.map((i) => [i.kind, i.run, i.reason])).toEqual([
      [
        "agent_stopped",
        "r1",
        "the run stopped at a usage limit, and its ticket is set to agent: never",
      ],
    ]);
  });

  test("agent_stopped: a run whose hand-off was refused is the person's (§7.12)", () => {
    const ended = "2026-11-30T11:00:00Z";
    const limit = { account: "company", reason: "session" as const, until: "2026-12-01T15:00:00Z" };
    const handoff_refused = "needs sandboxed profiles: reviewer (review) runs without one";
    const items = inbox([
      project({
        tickets: [ticket("DASH-1", "in_progress")],
        runs: [run("r1", "DASH-1", { state: "stopped", ended_at: ended, limit, handoff_refused })],
      }),
    ]);
    expect(items.map((i) => [i.kind, i.reason])).toEqual([
      ["agent_stopped", `its hand-off can't start: ${handoff_refused}`],
    ]);
  });

  test("agent_stopped: a run whose hand-off waits for a login, of any kind, while it does (§7.8)", () => {
    const ended_at = "2026-11-30T11:00:00Z";
    const limit = { account: "company", reason: "session" as const, until: "2026-12-01T15:00:00Z" };
    const held = { state: "stopped" as const, ended_at, limit, handoff_held: "signed out" };
    const chat = "c_0123456789ab";
    const of = (...runs: Parameters<typeof run>[2][]) =>
      inbox([
        project({
          tickets: [ticket("DASH-1", "in_progress"), ticket("DASH-2", "agent_review")],
          runs: runs.map((fields, i) => run(`r${i}`, fields?.ticket ?? null, fields)),
        }),
      ]).map((i) => [i.kind, i.ticket ?? i.chat ?? i.run, i.run_kind, i.reason]);
    const reason = "its hand-off waits: signed out";
    expect(
      of(
        { ...held, ticket: "DASH-1" },
        { ...held, ticket: "DASH-2", kind: "review" },
        { ...held, kind: "plan" },
        { ...held, kind: "chat", chat },
      ).sort(),
    ).toEqual([
      ["agent_stopped", "DASH-1", "implement", reason],
      ["agent_stopped", "DASH-2", "review", reason],
      ["agent_stopped", chat, "chat", reason],
      ["agent_stopped", "r2", "plan", reason],
    ]);
    // Dropped: cancelled, or the chat ended.
    expect(
      of(
        { ...held, state: "cancelled", kind: "plan" },
        { ...held, kind: "chat", chat, ended: "idle" },
      ),
    ).toEqual([]);
  });

  test("accounts_exhausted: one item for the pool, with the earliest reset and what waits (§11)", () => {
    const waits = [
      {
        project: "dash",
        ticket: "DASH-2",
        title: "Two",
        run_kind: "implement" as const,
        run: null,
        handoff: false,
        until: "2026-12-01T15:00:00Z",
        since: "2026-12-01T11:00:00Z",
      },
      {
        project: "web",
        ticket: "WEB-1",
        title: "One",
        run_kind: "implement" as const,
        run: "r9",
        handoff: true,
        until: "2026-12-01T14:00:00Z",
        since: "2026-12-01T10:00:00Z",
      },
    ];
    const items = inbox([project()], { accountWaits: waits });
    expect(items).toEqual([
      {
        id: "accounts_exhausted",
        kind: "accounts_exhausted",
        project: null,
        ticket: null,
        reason: "2 runs wait for an account until 2026-12-01T14:00:00Z",
        until: "2026-12-01T14:00:00Z",
        waiting: [...waits].reverse(),
        since: "2026-12-01T10:00:00Z",
        rank: DEFAULT_INBOX_WEIGHTS.accounts_exhausted,
      },
    ]);
    expect(inbox([project()], { accountWaits: [] })).toEqual([]);
  });

  test("elevation: as the engine finds it, after the ticket's node notice (§7.12)", () => {
    const since = "2026-11-30T09:00:00Z";
    const elevations = [{ ticket: "DASH-1", sets: ["mail", "push"], since, subject: "r1" }];
    const tickets = [ticket("DASH-1", "refined")];
    expect(inbox([project({ tickets, elevations })])).toEqual([
      {
        id: "elevation:dash/r1",
        kind: "elevation",
        project: "dash",
        ticket: "DASH-1",
        reason: "asks for mail and push",
        since,
        rank: 85,
      },
    ]);
  });

  test("elevation: held back by a node notice, but not one a restart waits for", () => {
    const since = "2026-11-30T09:00:00Z";
    const status = "in_progress";
    const notices = [
      {
        kind: "agent_stopped",
        project: "dash",
        ticket: "DASH-1",
        status,
        reason: "needs gpu",
        since,
      },
    ] as const;
    const of = (restart: boolean) => {
      const elevations = [{ ticket: "DASH-1", sets: ["gpu"], since, subject: "r1", restart }];
      const tickets = [ticket("DASH-1", status)];
      return kinds(inbox([project({ tickets, elevations })], { notices: [...notices] }));
    };
    expect(of(false)).toEqual(["agent_stopped DASH-1"]);
    expect(of(true).sort()).toEqual(["agent_stopped DASH-1", "elevation DASH-1"]);
  });

  test("agent_stopped: not for a run that ended to ask for sets, until they are refused", () => {
    const asked = run("r1", "DASH-1", {
      state: "stopped",
      ended_at: "2026-11-30T11:00:00Z",
      elevation_requested: { sets: ["mail"], reason: "Mail" },
    });
    const of = (permissions?: string[]) =>
      kinds(
        inbox([
          project({
            tickets: [ticket("DASH-1", "in_progress", permissions ? { permissions } : {})],
            runs: [asked],
            permissionSets: ["mail"],
          }),
        ]),
      );
    expect(of(["mail"])).toEqual([]);
    expect(of()).toEqual(["agent_stopped DASH-1"]);
  });

  test("a run's item names the run's kind (§7.8)", () => {
    const ended = "2026-11-30T11:00:00Z";
    const items = inbox([
      project({
        tickets: [ticket("DASH-1", "in_progress"), ticket("DASH-2", "agent_review")],
        runs: [
          run("r1", "DASH-1", { state: "blocked" }),
          run("r2", "DASH-2", { kind: "review", state: "failed", ended_at: ended }),
          run("r3", null, { state: "stopped", ended_at: ended }),
        ],
      }),
    ]);
    expect(items.map((i) => [i.kind, i.run, i.run_kind, i.state_category])).toEqual([
      ["agent_blocked", "r1", "implement", "active"],
      ["agent_stopped", "r2", "review", "review"],
      ["agent_stopped", "r3", "plan", undefined],
    ]);
  });

  test("agent_stopped: a run that failed to start names why", () => {
    const failed = run("r1", "DASH-1", {
      state: "failed",
      ended_at: "2026-11-30T11:00:00Z",
      error: "fetch on gpu-box failed: no route",
    });
    const items = inbox([project({ tickets: [ticket("DASH-1", "in_progress")], runs: [failed] })]);
    expect(items.map((i) => i.reason)).toEqual([
      "the run failed: fetch on gpu-box failed: no route",
    ]);
  });

  test("agent_stopped is resolved by a restart, a take-over or a cancel (§7.8)", () => {
    const stopped = run("r1", "DASH-1", { state: "stopped", ended_at: "2026-11-30T11:00:00Z" });
    // Restarted: a newer run.
    const restarted = run("r2", "DASH-1", { started_at: "2026-11-30T12:00:00Z" });
    expect(
      inbox([project({ tickets: [ticket("DASH-1", "in_progress")], runs: [stopped, restarted] })]),
    ).toEqual([]);
    // Taken over: the ticket went back to refined.
    expect(inbox([project({ tickets: [ticket("DASH-1", "refined")], runs: [stopped] })])).toEqual(
      [],
    );
    // Cancelled.
    expect(inbox([project({ tickets: [ticket("DASH-1", "cancelled")], runs: [stopped] })])).toEqual(
      [],
    );
    // A stopped planning run stays until a later planning run starts or it is cancelled.
    const plan = run("p1", null, { state: "failed", ended_at: "2026-11-30T11:00:00Z" });
    expect(kinds(inbox([project({ runs: [plan] })]))).toEqual(["agent_stopped p1"]);
  });

  test("agent_stopped: on a tie in started_at, the run with the greater id is the latest, in any order", () => {
    const ended = { state: "failed", ended_at: "2026-11-30T11:00:00Z" } as const;
    const a = run("r_a", "DASH-1", ended);
    const b = run("r_b", "DASH-1", ended);
    for (const runs of [
      [a, b],
      [b, a],
    ]) {
      const items = inbox([project({ tickets: [ticket("DASH-1", "in_progress")], runs })]);
      expect(items.map((i) => [i.kind, i.run])).toEqual([["agent_stopped", "r_b"]]);
    }
  });

  test("due: within due_warning of the due date, until done or cancelled (§10)", () => {
    const items = inbox([
      project({
        tickets: [
          ticket("DASH-1", "refined", { due: "2026-12-03" }),
          ticket("DASH-2", "in_progress", { due: "2026-12-04" }),
          ticket("DASH-3", "done", { due: "2026-11-30" }),
          ticket("DASH-4", "cancelled", { due: "2026-11-30" }),
          ticket("DASH-5", "todo", { due: "2026-11-30T09:00:00Z" }),
        ],
      }),
    ]);
    expect(items.map((i) => [i.kind, i.ticket, i.reason, i.since])).toEqual([
      ["due", "DASH-5", "was due 2026-11-30T09:00:00Z", "2026-11-28T09:00:00.000Z"],
      ["due", "DASH-1", "due 2026-12-03", "2026-12-01T00:00:00.000Z"],
    ]);
    // A longer warning catches DASH-2 too.
    expect(
      kinds(
        inbox([
          project({
            dueWarning: "3d",
            tickets: [ticket("DASH-2", "in_progress", { due: "2026-12-04" })],
          }),
        ]),
      ),
    ).toEqual(["due DASH-2"]);
  });

  test("draft: a breakdown proposal waiting for acceptance (§9.1)", () => {
    const items = inbox([project({ drafts: [{ id: "2026-11-29-pulse", created: T0 }] })]);
    expect(items).toEqual([
      {
        id: "draft:dash/2026-11-29-pulse",
        kind: "draft",
        project: "dash",
        ticket: null,
        draft: "2026-11-29-pulse",
        since: T0,
        rank: 50,
      },
    ]);
  });

  describe("notices", () => {
    const notice = (extra: Partial<InboxNotice>): InboxNotice => ({
      kind: "state_removed",
      project: "dash",
      ticket: "DASH-1",
      status: "triage",
      since: "2026-11-30T10:00:00Z",
      ...extra,
    });

    test("state_removed: while the ticket is in the state it was moved to", () => {
      const n = notice({ reason: "state qa no longer exists in the workflow; moved to todo" });
      const n2 = { ...n, status: "todo" };
      const items = inbox([project({ tickets: [ticket("DASH-1", "todo")] })], {
        notices: [n2],
      });
      expect(items).toEqual([
        {
          id: "state_removed:dash/DASH-1@2026-11-30T10:00:00Z",
          kind: "state_removed",
          project: "dash",
          ticket: "DASH-1",
          reason: n.reason,
          since: n.since,
          rank: 70,
        },
      ]);
      expect(
        inbox([project({ tickets: [ticket("DASH-1", "refined")] })], { notices: [n2] }),
      ).toEqual([]);
      expect(inbox([project()], { notices: [n2] })).toEqual([]);
    });

    test("integration_failed: replaces human_review while the ticket waits there (§8.5)", () => {
      const n = notice({ kind: "integration_failed", status: "human_review", reason: "conflict" });
      const tickets = [ticket("DASH-1", "human_review")];
      expect(kinds(inbox([project({ tickets })], { notices: [n] }))).toEqual([
        "integration_failed DASH-1",
      ]);
      expect(
        kinds(inbox([project({ tickets: [ticket("DASH-1", "done")] })], { notices: [n] })),
      ).toEqual([]);
    });

    test("auto_done: while the ticket stays done; reopening resolves it (§8.4)", () => {
      const n = notice({ kind: "auto_done", status: "done" });
      expect(
        kinds(inbox([project({ tickets: [ticket("DASH-1", "done")] })], { notices: [n] })),
      ).toEqual(["auto_done DASH-1"]);
      expect(
        inbox([project({ tickets: [ticket("DASH-1", "in_progress")] })], { notices: [n] }),
      ).toEqual([]);
    });

    test("schedule_skipped: while the schedule's open ticket isn't done or cancelled (§10)", () => {
      const n = notice({ kind: "schedule_skipped", status: "todo", schedule: "weekly-deps" });
      const items = inbox([project({ tickets: [ticket("DASH-1", "refined")] })], { notices: [n] });
      expect(items.map((i) => [i.kind, i.ticket, i.schedule])).toEqual([
        ["schedule_skipped", "DASH-1", "weekly-deps"],
      ]);
      for (const status of ["done", "cancelled"]) {
        expect(inbox([project({ tickets: [ticket("DASH-1", status)] })], { notices: [n] })).toEqual(
          [],
        );
      }
    });

    test("agent_stopped: node unreachable, raised once while the ticket stays ready (§7.3)", () => {
      const n = notice({ kind: "agent_stopped", status: "refined", reason: "node unreachable" });
      const items = inbox([project({ tickets: [ticket("DASH-1", "refined")] })], { notices: [n] });
      expect(items.map((i) => [i.kind, i.reason])).toEqual([["agent_stopped", "node unreachable"]]);
      expect(
        inbox([project({ tickets: [ticket("DASH-1", "in_progress")] })], { notices: [n] }),
      ).toEqual([]);
    });

    test("only the notices of their own project, each occurrence once", () => {
      const n = notice({ status: "todo" });
      const items = inbox(
        [
          project({ tickets: [ticket("DASH-1", "todo")] }),
          project({ slug: "infra", tickets: [ticket("DASH-1", "todo")] }),
        ],
        { notices: [n, n, { ...n, since: "2026-11-30T11:00:00Z" }] },
      );
      expect(items.map((i) => i.id)).toEqual([
        "state_removed:dash/DASH-1@2026-11-30T10:00:00Z",
        "state_removed:dash/DASH-1@2026-11-30T11:00:00Z",
      ]);
    });
  });
});

describe("update items (§4.6)", () => {
  const update = {
    id: "update_failed:v0.14.0:checksum",
    kind: "update_failed" as const,
    version: "0.14.0",
    reason: "v0.14.0 was refused (checksum)",
    since: T0,
  };

  test("have no project or ticket, and rank by their kind", () => {
    const items = inbox([project({ tickets: [ticket("DASH-1", "backlog")] })], {
      updates: [
        update,
        { id: "update_available:v0.14.0", kind: "update_available", version: "0.14.0", since: T0 },
      ],
    });
    expect(items.map((i) => [i.kind, i.project, i.ticket, i.version, i.rank])).toEqual([
      ["update_failed", null, null, "0.14.0", 30],
      ["update_available", null, null, "0.14.0", 10],
    ]);
    expect(items[0]?.reason).toBe("v0.14.0 was refused (checksum)");
  });

  test("can be dismissed, and are toasted when they fail", () => {
    const items = inbox([], { updates: [update] });
    expect(dismissInboxItem(items, [], update.id, NOW).ok).toBe(true);
    expect(newToastItems([], items).map((i) => i.id)).toEqual([update.id]);
  });

  test("an item of a project must name it, and an update item must not", () => {
    const base = { id: "x", ticket: null, since: T0, rank: 1 };
    expect(InboxItemSchema.safeParse({ ...base, kind: "update_done", project: null }).success).toBe(
      true,
    );
    expect(
      InboxItemSchema.safeParse({ ...base, kind: "update_done", project: "dash" }).success,
    ).toBe(false);
    expect(
      InboxItemSchema.safeParse({ ...base, kind: "agent_blocked", project: null, run: "r_1" })
        .success,
    ).toBe(false);
  });
});

describe("ranking (§11)", () => {
  test("kind weight first, then unblock count, then age", () => {
    // DASH-1 blocks DASH-2 and DASH-3, DASH-4 blocks DASH-5.
    const tickets = [
      ticket("DASH-1", "human_review", { updated: "2026-11-30T12:00:00Z" }),
      ticket("DASH-2", "refined", { depends_on: ["DASH-1"] }),
      ticket("DASH-3", "refined", { depends_on: ["DASH-2"] }),
      ticket("DASH-4", "human_review", { updated: "2026-11-30T08:00:00Z" }),
      ticket("DASH-5", "refined", { depends_on: ["DASH-4"] }),
      ticket("DASH-6", "human_review", { updated: "2026-11-30T09:00:00Z" }),
      ticket("DASH-7", "human_review", { updated: "2026-11-30T07:00:00Z" }),
      ticket("DASH-8", "triage"),
      ticket("DASH-9", "in_progress"),
    ];
    const runs = [run("r1", "DASH-9", { state: "blocked" })];
    const drafts = [{ id: "d1", created: "2026-11-01T00:00:00Z" }];
    const items = inbox([project({ tickets, runs, drafts })]);
    expect(kinds(items)).toEqual([
      "agent_blocked DASH-9",
      "human_review DASH-1", // unblocks 2
      "human_review DASH-4", // unblocks 1
      "human_review DASH-7", // unblocks 0, oldest
      "human_review DASH-6",
      "draft d1",
      "triage DASH-8",
    ]);
    expect(items.map((i) => i.rank)).toEqual([100, 80, 80, 80, 80, 50, 40]);
  });

  test("done dependents don't count, and a missing dependency changes nothing", () => {
    const tickets = [
      ticket("DASH-1", "human_review", { updated: "2026-11-30T12:00:00Z" }),
      ticket("DASH-2", "done", { depends_on: ["DASH-1"] }),
      ticket("DASH-3", "human_review", { updated: "2026-11-30T11:00:00Z", depends_on: ["X-1"] }),
    ];
    expect(kinds(inbox([project({ tickets })]))).toEqual([
      "human_review DASH-3",
      "human_review DASH-1",
    ]);
  });

  test("items without a ticket rank with an unblock count of 0; ties go by id", () => {
    const drafts = [
      { id: "b", created: T0 },
      { id: "a", created: T0 },
    ];
    expect(kinds(inbox([project({ drafts })]))).toEqual(["draft a", "draft b"]);
  });

  test("across projects", () => {
    const items = inbox([
      project({ tickets: [ticket("DASH-1", "triage")] }),
      project({ slug: "infra", tickets: [ticket("INFRA-1", "human_review")] }),
    ]);
    expect(items.map((i) => [i.project, i.kind])).toEqual([
      ["infra", "human_review"],
      ["dash", "triage"],
    ]);
  });

  test("weights are configurable with [inbox.weights]", () => {
    expect(inboxWeights()).toEqual({ ...DEFAULT_INBOX_WEIGHTS });
    expect(inboxWeights({ triage: 90, due: undefined })).toEqual({
      ...DEFAULT_INBOX_WEIGHTS,
      triage: 90,
    });
    const items = inbox(
      [project({ tickets: [ticket("DASH-1", "triage"), ticket("DASH-2", "human_review")] })],
      { weights: { triage: 90 } },
    );
    expect(items.map((i) => [i.kind, i.rank])).toEqual([
      ["triage", 90],
      ["human_review", 80],
    ]);
  });
});

describe("regressions (PR #94 review)", () => {
  test("a restarted planning run clears its agent_stopped item", () => {
    const p0 = run("p0", null, {
      state: "submitted",
      started_at: "2026-11-30T08:00:00Z",
      ended_at: "2026-11-30T09:00:00Z",
    });
    const p1 = run("p1", null, { state: "failed", ended_at: "2026-11-30T11:00:00Z" });
    const p2 = run("p2", null, {
      state: "submitted",
      started_at: "2026-11-30T12:00:00Z",
      ended_at: "2026-11-30T13:00:00Z",
    });
    // An earlier planning run doesn't hide a later failure.
    expect(kinds(inbox([project({ runs: [p0, p1] })]))).toEqual(["agent_stopped p1"]);
    // A later one (the restart) clears it.
    expect(inbox([project({ runs: [p0, p1, p2] })])).toEqual([]);
    // Another project's planning runs don't.
    expect(kinds(inbox([project({ runs: [p1] }), project({ slug: "infra", runs: [p2] })]))).toEqual(
      ["agent_stopped p1"],
    );
  });

  test("due is raised for a ticket in a state the workflow doesn't have (D38)", () => {
    const items = inbox([project({ tickets: [ticket("DASH-1", "ghost", { due: "2026-11-30" })] })]);
    expect(kinds(items)).toEqual(["due DASH-1"]);
  });

  describe("a notice counts only while the ticket has stayed in its state", () => {
    const raised = "2026-11-30T10:00:00Z";
    const autoDone: InboxNotice = {
      kind: "auto_done",
      project: "dash",
      ticket: "DASH-1",
      status: "done",
      since: raised,
    };
    const removed: InboxNotice = { ...autoDone, kind: "state_removed", status: "todo" };

    test("from the ticket's history", () => {
      const stayed = ticket("DASH-1", "done", {
        entered_at: raised,
        updated: "2026-12-01T09:00:00Z",
      });
      expect(kinds(inbox([project({ tickets: [stayed] })], { notices: [autoDone] }))).toEqual([
        "auto_done DASH-1",
      ]);
      // Reopened, then approved by a human: done again, but not auto-done.
      const back = ticket("DASH-1", "done", { entered_at: "2026-12-01T09:00:00Z" });
      expect(inbox([project({ tickets: [back] })], { notices: [autoDone] })).toEqual([]);
      // Left todo and came back.
      const again = ticket("DASH-1", "todo", { entered_at: "2026-12-01T09:00:00Z" });
      expect(inbox([project({ tickets: [again] })], { notices: [removed] })).toEqual([]);
    });

    test("from `updated` when the history isn't given", () => {
      const same = ticket("DASH-1", "done", { updated: raised });
      expect(kinds(inbox([project({ tickets: [same] })], { notices: [autoDone] }))).toEqual([
        "auto_done DASH-1",
      ]);
      const later = ticket("DASH-1", "done", { updated: "2026-12-01T09:00:00Z" });
      expect(inbox([project({ tickets: [later] })], { notices: [autoDone] })).toEqual([]);
      expect(
        pruneInbox({ projects: [project({ tickets: [later] })], notices: [autoDone], now: NOW }),
      ).toEqual({ notices: [], dismissed: [] });
    });
  });

  test("pruning keeps notices whose project or ticket isn't in its input", () => {
    const at = "2026-12-01T13:00:00Z";
    const missingTicket: InboxNotice = {
      kind: "state_removed",
      project: "dash",
      ticket: "DASH-7",
      status: "todo",
      since: T0,
    };
    const missingProject: InboxNotice = { ...missingTicket, project: "infra", ticket: "INFRA-1" };
    const skipped: InboxNotice = {
      kind: "schedule_skipped",
      project: "dash",
      ticket: "DASH-8",
      schedule: "weekly-deps",
      since: T0,
    };
    const dismissed = [
      { id: noticeItemId(missingTicket), at },
      { id: noticeItemId(missingProject), at },
      { id: "auto_done:dash/DASH-9@2026-11-01T00:00:00Z", at },
    ];
    const pruned = pruneInbox({
      projects: [project({ tickets: [ticket("DASH-8", "done")] })],
      notices: [missingTicket, missingProject, skipped],
      dismissed,
      now: NOW,
    });
    expect(pruned).toEqual({
      notices: [missingTicket, missingProject],
      dismissed: dismissed.slice(0, 2),
    });
  });

  test("an unknown time zone falls back to the host's instead of throwing", () => {
    expect(dueTime("2026-12-20", "Not/AZone")).toBe(dueTime("2026-12-20"));
    const items = inbox([
      project({
        timezone: "Not/AZone",
        tickets: [ticket("DASH-1", "todo", { due: "2026-11-30" })],
      }),
      project({ slug: "infra", tickets: [ticket("INFRA-1", "triage")] }),
    ]);
    expect(kinds(items)).toEqual(["due DASH-1", "triage INFRA-1"]);
  });
});

describe("dismissals", () => {
  const notice: InboxNotice = {
    kind: "auto_done",
    project: "dash",
    ticket: "DASH-1",
    status: "done",
    since: "2026-11-30T10:00:00Z",
  };
  const tickets = [ticket("DASH-1", "done"), ticket("DASH-2", "human_review")];
  const at = new Date("2026-12-01T13:00:00Z");

  test("only informational kinds can be dismissed (§3.1)", () => {
    const items = inbox([project({ tickets })], { notices: [notice] });
    const id = noticeItemId(notice);
    expect(items.map((i) => i.id)).toEqual(["human_review:dash/DASH-2", id]);

    const ok = dismissInboxItem(items, [], id, at);
    expect(ok).toEqual({ ok: true, dismissed: [{ id, at: "2026-12-01T13:00:00.000Z" }] });
    if (!ok.ok) throw new Error("unreachable");
    expect(
      kinds(inbox([project({ tickets })], { notices: [notice], dismissed: ok.dismissed })),
    ).toEqual(["human_review DASH-2"]);

    expect(dismissInboxItem(items, [], "human_review:dash/DASH-2", at)).toMatchObject({
      ok: false,
      code: "not_dismissible",
    });
    expect(dismissInboxItem(items, [], "nope", at)).toMatchObject({ ok: false, code: "not_found" });
  });

  test("a dismissal of a kind that can't be dismissed is ignored", () => {
    const dismissed = [{ id: "human_review:dash/DASH-2", at: at.toISOString() }];
    expect(kinds(inbox([project({ tickets })], { dismissed }))).toEqual(["human_review DASH-2"]);
  });

  test("a new occurrence of a dismissed kind shows again", () => {
    const dismissed = [{ id: noticeItemId(notice), at: at.toISOString() }];
    const again = { ...notice, since: "2026-12-01T12:00:00Z" };
    const items = inbox([project({ tickets })], { notices: [notice, again], dismissed });
    expect(items.map((i) => i.id)).toEqual([
      "human_review:dash/DASH-2",
      "auto_done:dash/DASH-1@2026-12-01T12:00:00Z",
    ]);
  });

  test("pruning drops resolved notices and dismissals of items that are gone", () => {
    const resolved: InboxNotice = { ...notice, ticket: "DASH-2", status: "done" };
    const dismissed = [
      { id: noticeItemId(notice), at: at.toISOString() },
      { id: noticeItemId(resolved), at: at.toISOString() },
    ];
    expect(
      pruneInbox({
        projects: [project({ tickets })],
        notices: [notice, resolved],
        dismissed,
        now: NOW,
      }),
    ).toEqual({ notices: [notice], dismissed: dismissed.slice(0, 1) });
    expect(pruneInbox({ projects: [], now: NOW })).toEqual({ notices: [], dismissed: [] });
  });
});

describe("toasts (§3.2, D32)", () => {
  test("only new items of the toast kinds", () => {
    const before = inbox([project({ tickets: [ticket("DASH-1", "human_review")] })]);
    const after = inbox([
      project({
        tickets: [
          ticket("DASH-1", "human_review"),
          ticket("DASH-2", "human_review"),
          ticket("DASH-3", "triage"),
          ticket("DASH-4", "todo", { due: "2026-12-02" }),
        ],
        drafts: [{ id: "d1", created: T0 }],
      }),
    ]);
    expect(kinds(newToastItems(before, after))).toEqual(["human_review DASH-2", "due DASH-4"]);
  });
});

describe("the issue sync's items (§11, §14)", () => {
  const conflicts = [{ field: "title", board: "Ours", github: "Theirs" }];
  const at = "2026-11-30T10:00:00Z";
  const input = (extra: Partial<InboxInput>): InboxInput => ({
    projects: [project({ tickets: [ticket("DASH-1", "todo")] })],
    now: NOW,
    ...extra,
  });

  test("a ticket with waiting fields has a sync_conflict item with both values", () => {
    const sync = { conflicts, since: at };
    const items = deriveInbox(
      input({ projects: [project({ tickets: [ticket("DASH-1", "todo", { sync })] })] }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "sync_conflict",
      ticket: "DASH-1",
      since: at,
      rank: 75,
    });
    expect(items[0]?.conflicts).toEqual(conflicts);
    expect(InboxItemSchema.safeParse(items[0]).success).toBe(true);
    expect(newToastItems([], items)).toHaveLength(1);
    const settled = { conflicts: [], since: at };
    expect(
      deriveInbox(
        input({ projects: [project({ tickets: [ticket("DASH-1", "todo", { sync: settled })] })] }),
      ),
    ).toEqual([]);
  });

  test("sync_failed is the project's, and can't be dismissed", () => {
    const n: InboxNotice = { kind: "sync_failed", project: "dash", ticket: null, since: at };
    const items = deriveInbox(input({ notices: [n], dismissed: [{ id: noticeItemId(n), at }] }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: `sync_failed:dash@${at}`, ticket: null });
    expect(InboxItemSchema.safeParse(items[0]).success).toBe(true);
    expect(pruneInbox(input({ notices: [n] })).notices).toEqual([n]);
  });

  test("sync_refused and sync_unlinked stay through a change of state until dismissed", () => {
    for (const kind of ["sync_refused", "sync_unlinked"] as const) {
      const n: InboxNotice = { kind, project: "dash", ticket: "DASH-1", since: at, reason: "why" };
      const moved = ticket("DASH-1", "in_progress", { entered_at: NOW.toISOString() });
      const projects = [project({ tickets: [moved] })];
      const items = deriveInbox(input({ projects, notices: [n] }));
      expect(items.map((i) => [i.kind, i.reason])).toEqual([[kind, "why"]]);
      const done = dismissInboxItem(items, [], noticeItemId(n), NOW);
      expect(done.ok).toBe(true);
      expect(
        deriveInbox(input({ projects, notices: [n], dismissed: [{ id: noticeItemId(n), at }] })),
      ).toEqual([]);
    }
  });

  test("a new issue's triage item says what the board took off it", () => {
    const sync = { conflicts: [], since: at, triage: "removed risk:low" };
    const items = deriveInbox(
      input({ projects: [project({ tickets: [ticket("DASH-1", "triage", { sync })] })] }),
    );
    expect(items[0]).toMatchObject({ kind: "triage", reason: "removed risk:low" });
  });

  test("an outsider's issue that waits is asked about once, in any state still open", () => {
    const of = (status: string, from_outside: "waiting" | "unknown" | "accepted") =>
      deriveInbox(
        input({ projects: [project({ tickets: [ticket("DASH-1", status, { from_outside })] })] }),
      ).map((i) => [i.kind, i.reason]);
    expect(of("refined", "waiting")).toEqual([
      ["triage", expect.stringContaining("someone outside [sync] people wrote it")],
    ]);
    expect(of("todo", "unknown")).toHaveLength(1);
    expect(of("triage", "waiting")).toHaveLength(1);
    expect(of("refined", "accepted")).toEqual([]);
    expect(of("cancelled", "waiting")).toEqual([]);
    expect(of("done", "waiting")).toEqual([]);
  });
});

describe("helpers", () => {
  test("durationMs", () => {
    expect(durationMs("2d")).toBe(2 * 86_400_000);
    expect(durationMs("30s")).toBe(30_000);
    expect(durationMs("15ms")).toBe(15);
    expect(durationMs("1w")).toBe(604_800_000);
    expect(durationMs("3h")).toBe(10_800_000);
    expect(durationMs("2m")).toBe(120_000);
    expect(() => durationMs("2 days")).toThrow();
  });

  test("dueTime: a date alone starts at midnight in the time zone (D39)", () => {
    expect(dueTime("2026-12-20", "UTC")).toBe(Date.parse("2026-12-20T00:00:00Z"));
    expect(dueTime("2026-12-20", "Europe/Berlin")).toBe(Date.parse("2026-12-19T23:00:00Z"));
    expect(dueTime("2026-07-20", "Europe/Berlin")).toBe(Date.parse("2026-07-19T22:00:00Z"));
    expect(dueTime("2026-12-20", "America/New_York")).toBe(Date.parse("2026-12-20T05:00:00Z"));
    // Lord Howe Island is still on its summer time (+11) at that midnight.
    expect(dueTime("2026-04-05", "Australia/Lord_Howe")).toBe(Date.parse("2026-04-04T13:00:00Z"));
    expect(dueTime("2026-12-20T08:00:00+01:00")).toBe(Date.parse("2026-12-20T07:00:00Z"));
    expect(dueTime("garbage")).toBeNull();
  });
});
