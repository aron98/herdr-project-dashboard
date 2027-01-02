import { describe, expect, test } from "bun:test";
import type { Ticket } from "../model/ticket.ts";
import {
  buildPatch,
  CHOICES,
  changeSet,
  changesField,
  choiceLabel,
  commitOf,
  decisionLines,
  decisionMessage,
  decisionPath,
  decisionRequest,
  dependencyGraph,
  editsAfterSave,
  fieldText,
  fieldValue,
  findingPlace,
  historyPath,
  historyText,
  markedTabs,
  pendingEdits,
  problemsAfterEdit,
  reviewRounds,
  runsNewestFirst,
  runText,
  saveProblems,
  setsChange,
  shortTime,
  TAB_NAMES,
  TABS,
  ticketPath,
} from "./ticket.ts";

const TICKET: Ticket = {
  key: "DASH-4",
  type: "task",
  title: "Inbox count",
  status: "refined",
  parent: "DASH-2",
  depends_on: ["DASH-3"],
  labels: ["area:mods", "node:gpu-box"],
  created: "2026-11-20T10:00:00Z",
  updated: "2026-11-25T10:00:00Z",
  body: "## Description\n\nCount.\n",
};

describe("tabs and paths", () => {
  test("the dialog's tabs, in order, with their names", () => {
    expect(TABS).toEqual(["details", "dependencies", "review", "runs", "history"]);
    expect(TABS.map((t) => TAB_NAMES[t])).toEqual([
      "Details",
      "Dependencies",
      "Review",
      "Runs",
      "History",
    ]);
  });

  test("the ticket's endpoints (§13.3)", () => {
    expect(ticketPath("DASH-4")).toBe("/v1/tickets/DASH-4");
    expect(ticketPath("a b")).toBe("/v1/tickets/a%20b");
    expect(historyPath("DASH-4")).toBe("/v1/tickets/DASH-4/history");
  });
});

describe("the form", () => {
  test("offers the choices, with unset and the workflow's agent policy named", () => {
    expect(CHOICES.type).toEqual(["epic", "story", "task", "bug"]);
    expect(CHOICES.priority).toEqual(["1", "2", "3", "4"]);
    expect(CHOICES.risk).toEqual(["", "low", "med", "high"]);
    expect(CHOICES.agent).toEqual(["", "auto", "never"]);
    expect(choiceLabel("agent", "")).toBe("workflow");
    expect(choiceLabel("risk", "")).toBe("unset");
    expect(choiceLabel("risk", "high")).toBe("high");
  });

  test("shows lists joined, the default priority, nothing as empty", () => {
    expect(fieldText(TICKET, "labels")).toBe("area:mods, node:gpu-box");
    expect(fieldText(TICKET, "depends_on")).toBe("DASH-3");
    expect(fieldText(TICKET, "priority")).toBe("3");
    expect(fieldText(TICKET, "risk")).toBe("");
    expect(fieldText(TICKET, "due")).toBe("");
    expect(fieldText(TICKET, "title")).toBe("Inbox count");
  });

  test("reads lists, numbers and empty fields", () => {
    expect(fieldValue("labels", " a b, c ,, ")).toEqual(["a b", "c"]);
    expect(fieldValue("depends_on", "DASH-1, DASH-2 DASH-3")).toEqual([
      "DASH-1",
      "DASH-2",
      "DASH-3",
    ]);
    expect(fieldValue("depends_on", " ")).toBeNull();
    expect(fieldValue("priority", "2")).toBe(2);
    expect(fieldValue("priority", "x")).toBe("x");
    expect(fieldValue("due", "  ")).toBeNull();
    expect(fieldValue("due", " 2026-12-20 ")).toBe("2026-12-20");
    expect(fieldValue("title", "  ")).toBe("");
    expect(fieldValue("body", "  kept  ")).toBe("  kept  ");
  });

  test("the change holds only fields that differ", () => {
    expect(buildPatch(TICKET, {})).toEqual({});
    expect(
      buildPatch(TICKET, {
        title: "Inbox count",
        labels: "area:mods,node:gpu-box",
        priority: "3",
        risk: "",
      }),
    ).toEqual({});
    expect(
      buildPatch(TICKET, {
        title: "Renamed",
        depends_on: "",
        labels: "area:mods",
        priority: "1",
        risk: "high",
        due: "2026-12-20",
        body: "New.\n",
      }),
    ).toEqual({
      title: "Renamed",
      depends_on: null,
      labels: ["area:mods"],
      priority: 1,
      risk: "high",
      due: "2026-12-20",
      body: "New.\n",
    });
    // Clearing a set field.
    expect(buildPatch({ ...TICKET, risk: "low" }, { risk: "" })).toEqual({ risk: null });
    expect(buildPatch(TICKET, { parent: "" })).toEqual({ parent: null });
  });

  test("edits matching the ticket after a reload are dropped", () => {
    const edits = { title: "Renamed", labels: "x" };
    expect(pendingEdits({ ...TICKET, title: "Renamed" }, edits)).toEqual({ labels: "x" });
  });

  test("edits typed while a save is in flight are kept", () => {
    const sent = { title: "Renamed", labels: "x" };
    // Typed during "Saving…": the title again, and the body for the first time.
    const now = { title: "Renamed again", labels: "x", body: "More.\n" };
    expect(editsAfterSave(sent, now)).toEqual({ title: "Renamed again", body: "More.\n" });
    // Nothing typed meanwhile: everything sent is dropped.
    expect(editsAfterSave(sent, { ...sent })).toEqual({});
    // A field typed back to the old text meanwhile: the saved text shows.
    expect(editsAfterSave(sent, { labels: "x" })).toEqual({});
  });

  test("an invalid_ticket's problems go to their fields", () => {
    const error = Object.assign(new Error("DASH-4 is invalid"), {
      status: 400,
      code: "invalid_ticket",
      details: {
        problems: [
          { field: "depends_on", message: "a cycle: DASH-3 → DASH-4 → DASH-3" },
          { field: "due", message: "not a date" },
          { field: "due", message: "also wrong" },
        ],
      },
    });
    const result = saveProblems(error);
    expect(result.fields.get("depends_on")).toEqual(["a cycle: DASH-3 → DASH-4 → DASH-3"]);
    expect(result.fields.get("due")).toEqual(["not a date", "also wrong"]);
    expect(result.message).toBe("Not saved: Depends on, Due have problems");
  });

  test("a problem with one entry of a list goes under the list, naming the entry", () => {
    const error = Object.assign(new Error("the ticket is invalid"), {
      details: {
        problems: [
          { field: "depends_on.1", message: "must look like PREFIX-<n>" },
          { field: "labels.2", message: "duplicate entry a" },
        ],
      },
    });
    const sent = { depends_on: ["DASH-3", "dash-4"] };
    const result = saveProblems(error, sent);
    expect(result.fields.get("depends_on")).toEqual(['"dash-4": must look like PREFIX-<n>']);
    // The change didn't send labels: the entry is named by its place.
    expect(result.fields.get("labels")).toEqual(["entry 3: duplicate entry a"]);
    expect(result.message).toBe("Not saved: Depends on, Labels have problems");
    expect(result.other).toBe(false);
  });

  test("editing a field clears its problems, and only its", () => {
    const problems = new Map([
      ["due", ["not a date"]],
      ["title", ["empty"]],
    ]);
    const left = problemsAfterEdit(problems, "due");
    expect([...(left?.keys() ?? [])]).toEqual(["title"]);
    // The problems of the failed save are kept as they were.
    expect(problems.has("due")).toBe(true);
    expect(problemsAfterEdit(problems, "labels")).toBe(problems);
    expect(problemsAfterEdit(null, "due")).toBeNull();
  });

  test("other problems and other errors are said for the whole form", () => {
    const other = saveProblems(
      Object.assign(new Error("invalid"), {
        details: { problems: [{ field: "key", message: "can't change" }, { message: "odd" }] },
      }),
    );
    expect(other.message).toBe("key: can't change; odd");
    expect(other.fields.size).toBe(0);
    expect(other.other).toBe(true);
    expect(saveProblems(new Error("ticket_deleted")).message).toBe("Not saved: ticket_deleted");
  });
});

describe("an edit", () => {
  test("is a change only when it changes what Save sends", () => {
    // Text that stands for the same list, number or value isn't an unsaved change.
    expect(changesField(TICKET, "labels", "area:mods,node:gpu-box")).toBe(false);
    expect(changesField(TICKET, "labels", " area:mods ,  node:gpu-box ")).toBe(false);
    expect(changesField(TICKET, "depends_on", "DASH-3 ")).toBe(false);
    expect(changesField(TICKET, "priority", "3")).toBe(false);
    expect(changesField(TICKET, "title", "Inbox count ")).toBe(false);
    expect(changesField(TICKET, "risk", " ")).toBe(false);
    // A different value is.
    expect(changesField(TICKET, "labels", "area:mods")).toBe(true);
    expect(changesField(TICKET, "depends_on", "DASH-3, DASH-5")).toBe(true);
    expect(changesField(TICKET, "priority", "1")).toBe(true);
    expect(changesField(TICKET, "body", "## Description\n\nCount. \n")).toBe(true);
  });

  test("marks the tab its field is on, also for a problem from the last save", () => {
    expect(markedTabs({}, null)).toEqual(new Set());
    expect(markedTabs({ title: "x" }, null)).toEqual(new Set(["details"]));
    // depends_on is edited on Dependencies, so its tab gets the marker, not Details.
    expect(markedTabs({ depends_on: "DASH-5" }, null)).toEqual(new Set(["dependencies"]));
    expect(markedTabs({ depends_on: "DASH-5", body: "x" }, null)).toEqual(
      new Set(["details", "dependencies"]),
    );
    // Saved from Details with a bad dependency: Dependencies holds the failing field.
    expect(markedTabs({ title: "x" }, new Map([["depends_on", ["a cycle"]]]))).toEqual(
      new Set(["details", "dependencies"]),
    );
    expect(markedTabs({}, new Map([["due", ["not a date"]]]))).toEqual(new Set(["details"]));
  });
});

describe("the permission sets (§7.12)", () => {
  const ticket: Ticket = { ...TICKET, permissions: [{ set: "mail", by: "agent:r_1" }, "push"] };

  test("an edit is the change: added, removed, and taken back", () => {
    let text = changeSet("", "gpu", true, false);
    text = changeSet(text, "mail", false, true);
    expect(text).toBe("+gpu -mail");
    expect(setsChange(text)).toEqual({ add: ["gpu"], remove: ["mail"] });
    expect(buildPatch(ticket, { permissions: text })).toEqual({
      permissions_add: ["gpu"],
      permissions_remove: ["mail"],
    });
    expect(changesField(ticket, "permissions", text)).toBe(true);
    text = changeSet(text, "mail", true, true);
    text = changeSet(text, "gpu", false, false);
    expect(text).toBe("");
    expect(changesField(ticket, "permissions", text)).toBe(false);
  });

  test("a set asked for meanwhile isn't touched; a change already made is dropped", () => {
    const edits = { permissions: "+gpu -mail" };
    const later: Ticket = { ...ticket, permissions: ["push", "gpu", "docs"] };
    expect(buildPatch(later, edits)).toEqual({});
    expect(pendingEdits(later, edits)).toEqual({});
    expect(pendingEdits(ticket, edits)).toEqual(edits);
  });

  test("the engine's problems show under the sets, naming the one", () => {
    const sent = buildPatch(ticket, { permissions: "+nope" });
    const error = Object.assign(new Error("the ticket is invalid"), {
      status: 400,
      code: "invalid_ticket",
      details: { problems: [{ field: "permissions_add.0", message: "unknown permission set" }] },
    });
    const problems = saveProblems(error, sent);
    expect(problems.fields.get("permissions")).toEqual(['"nope": unknown permission set']);
    expect([...markedTabs({}, problems.fields)]).toEqual(["details"]);
  });
});

describe("dependencies", () => {
  test("left what it depends on, right what depends on it; what isn't done blocks", () => {
    const graph = dependencyGraph({
      dependencies: [
        { key: "DASH-3", title: "Three", status: "done", done: true },
        { key: "DASH-6", title: "Six", status: "todo", done: false },
        { key: "DASH-99", title: null, status: null, done: false },
      ],
      dependents: [{ key: "DASH-5", title: "Five", status: "refined", done: false }],
    });
    expect(graph.left.map((n) => [n.key, n.state])).toEqual([
      ["DASH-3", "done"],
      ["DASH-6", "open"],
      ["DASH-99", "missing"],
    ]);
    expect(graph.left[2]?.title).toBe("no such ticket");
    expect(graph.right).toEqual([
      { key: "DASH-5", title: "Five", status: "refined", state: "open" },
    ]);
    expect(graph.blocking).toBe(2);
  });
});

describe("history", () => {
  test("what changed and who did it", () => {
    expect(historyText({ at: "x", exact: true, from: null, to: "todo", by: ["manual"] })).toEqual({
      when: "x",
      what: "created in todo",
      who: "manual",
    });
    // Not exact: the ticket may have moved before it was first saved.
    expect(historyText({ at: "x", exact: false, from: null, to: "refined", by: [] })).toEqual({
      when: "≤ x",
      what: "in refined when first saved",
      who: "unknown",
    });
    expect(
      historyText({
        at: "x",
        exact: true,
        from: "todo",
        to: "refined",
        by: ["human", "agent:r-1"],
      }),
    ).toEqual({ when: "x", what: "todo → refined", who: "human, agent:r-1" });
    expect(historyText({ at: "x", exact: true, from: "a", to: "b", by: [] }).who).toBe("unknown");
  });

  test("a time that is only an upper bound reads as at or before it", () => {
    const change = { at: "x", exact: false, from: "a", to: "b", by: [] };
    expect(historyText(change).when).toBe("≤ x");
  });

  test("a short local time", () => {
    const at = new Date(2026, 11, 1, 9, 5);
    expect(shortTime(at.toISOString())).toBe("2026-12-01 09:05");
    expect(shortTime("soon")).toBe("soon");
  });
});

describe("runs tab", () => {
  const run = {
    id: "r_1",
    kind: "implement" as const,
    project: "dash",
    ticket: "DASH-42",
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t7",
    worktree: "/w",
    branch: "board/DASH-42",
    state: "working" as const,
    started_at: "2026-12-01T09:00:00",
    ended_at: null,
  };

  test("with an account pool: the account, model and tier, and its hand-offs (§7.11)", () => {
    const old = {
      ...run,
      id: "r_old",
      state: "stopped" as const,
      account: "company",
      model: "claude-opus-5-5",
      effort: "high",
      tier: "strong" as const,
      handed_off_to: "r_new",
    };
    const next = { ...run, id: "r_new", account: "personal", handed_off_from: "r_old" };
    expect(runText(old, [old, next])).toMatchObject({
      account: "company · claude-opus-5-5, high effort · tier strong",
      handoffs: ["handed off to personal (run r_new)"],
    });
    expect(runText(next, [old, next])).toMatchObject({
      account: "personal",
      handoffs: ["handed off from company (run r_old)"],
    });
    const waiting = (until: string | null) => runText({ ...run, handoff_wait: { until } }).handoffs;
    expect(waiting("2026-12-01T15:00:00")).toEqual([
      "waiting for an account until 2026-12-01 15:00",
    ]);
    expect(waiting(null)).toEqual(["waiting for its hand-off to start"]);
    const signedOut = { until: null, reason: "claude on self is signed out" };
    expect(runText({ ...run, handoff_wait: signedOut }).handoffs).toEqual([
      "waiting for its hand-off to start: claude on self is signed out",
    ]);
    // One refused for its permission sets doesn't wait any more (§7.12).
    expect(runText({ ...old, handed_off_to: undefined, handoff_refused: "no sandbox" })).toEqual(
      expect.objectContaining({ handoffs: ["its hand-off was refused: no sandbox"] }),
    );
  });

  test("a run's line: profile, node, state, start and end", () => {
    expect(runText(run)).toEqual({
      glyph: "●",
      colour: "working",
      what: "implementation · implementer on gpu-box",
      state: "working",
      when: "2026-12-01 09:00",
      note: "",
      account: "",
      handoffs: [],
    });
    const ended = {
      ...run,
      state: "submitted" as const,
      ended_at: "2026-12-01T10:30:00",
      summary: "Did it",
    };
    expect(runText(ended)).toMatchObject({
      glyph: "✓",
      colour: "done",
      when: "2026-12-01 09:00 – 10:30",
      note: "Did it",
    });
    const failed = {
      ...run,
      kind: "review" as const,
      profile: "reviewer",
      state: "failed" as const,
      ended_at: "2026-12-02T08:00:00",
      error: "hc run failed",
    };
    expect(runText(failed)).toMatchObject({
      glyph: "✕",
      colour: "blocked",
      what: "review · reviewer on gpu-box",
      when: "2026-12-01 09:00 – 2026-12-02 08:00",
      note: "hc run failed",
    });
  });

  test("newest first", () => {
    expect(runsNewestFirst({ runs: [{ id: "a" }, { id: "b" }] }).map((r) => r.id)).toEqual([
      "b",
      "a",
    ]);
    expect(runsNewestFirst(undefined)).toEqual([]);
  });
});

describe("review tab", () => {
  const review = (round: number, verdict: "pass" | "reject") => ({
    ticket: "DASH-42",
    round,
    run: `r_rev_${round}`,
    profile: "reviewer",
    base: "main@3f2c1a0",
    head: "board/DASH-42@9e8d7b6",
    verdict,
    risk: "med",
    criteria: [
      { text: "Answers 200", met: true, evidence: "health.test.ts" },
      { text: "Updates within 2 s", met: false },
    ],
    findings: [
      { severity: "nit", title: "Typo" },
      { severity: "major", file: "src/a.ts", line: 3, title: "Off by one" },
      { severity: "major", file: "src/b.ts", title: "Polling" },
    ],
    submitted: "2026-12-01T11:30:00",
  });

  test("rounds, the latest first, with findings grouped by severity", () => {
    const rounds = reviewRounds({ reviews: [review(1, "reject"), review(2, "reject")] });
    expect(rounds.map((r) => r.round)).toEqual([2, 1]);
    const [latest] = rounds;
    expect(latest).toMatchObject({
      verdict: "reject",
      risk: "med",
      note: "",
      when: "2026-12-01 11:30",
      met: 1,
      run: "r_rev_2",
      base: "3f2c1a0",
      head: "9e8d7b6",
    });
    expect(latest?.groups.map((g) => [g.severity, g.findings.map((f) => f.title)])).toEqual([
      ["major", ["Off by one", "Polling"]],
      ["nit", ["Typo"]],
    ]);
    expect(latest?.criteria.map((c) => c.met)).toEqual([true, false]);
    // Only a round posted on a pull request has a link to it (§8.5).
    const url = "https://github.com/example/dash/pull/1#pullrequestreview-1";
    const posted = reviewRounds({ reviews: [{ ...review(1, "reject"), url }, review(2, "pass")] });
    expect(posted.map((r) => r.url)).toEqual([null, url]);
    expect(reviewRounds({})).toEqual([]);
    expect(reviewRounds(undefined)).toEqual([]);
  });

  test("a finding's place and a commit of a review", () => {
    expect(findingPlace({ file: "src/a.ts", line: 3 })).toBe("src/a.ts:3");
    expect(findingPlace({ file: "src/a.ts" })).toBe("src/a.ts");
    expect(findingPlace({})).toBe("");
    expect(commitOf("board/DASH-42@9e8d7b6")).toBe("9e8d7b6");
    expect(commitOf("9e8d7b6")).toBe("9e8d7b6");
  });

  test("Request changes needs a comment; the others send one when there is one", () => {
    expect(decisionRequest("changes", "  ")).toEqual({
      ok: false,
      message: "Write what to change, then Request changes",
    });
    expect(decisionRequest("changes", "Use the feed")).toEqual({
      ok: true,
      body: { decision: "changes", comment: "Use the feed" },
    });
    expect(decisionRequest("approve", "")).toEqual({ ok: true, body: { decision: "approve" } });
    expect(decisionRequest("cancel", "Not needed")).toEqual({
      ok: true,
      body: { decision: "cancel", comment: "Not needed" },
    });
    expect(decisionPath("DASH-42")).toBe("/v1/tickets/DASH-42/decision");
  });

  test("what happened, or why not", () => {
    // Whether a rework run starts is the dispatcher's: no promise (§8.4).
    expect(decisionMessage("changes", null, "in_progress")).toEqual({
      text: "Changes requested (now in_progress). The dispatcher starts a rework run when it can.",
      error: false,
    });
    expect(decisionMessage("changes", null, "in_progress", "never").text).toBe(
      "Changes requested (now in_progress). No rework run starts: the ticket is set to agent: never.",
    );
    expect(decisionMessage("changes", null).text).toBe(
      "Changes requested. The dispatcher starts a rework run when it can.",
    );
    expect(decisionMessage("approve", null, "done", "never").text).toBe("Approved (now done)");
    expect(decisionMessage("approve", null, "done", "", [{ message: "main stays" }])).toEqual({
      text: "Approved (now done). main stays",
      error: false,
    });
    expect(decisionMessage("approve", { message: "DASH-42 isn't waiting for a review" })).toEqual({
      text: "Not done: DASH-42 isn't waiting for a review",
      error: true,
    });
  });

  test("decisions, the latest first", () => {
    const lines = decisionLines({
      decisions: [
        {
          ticket: "DASH-42",
          number: 1,
          decision: "changes",
          comment: "Use the feed",
          round: 3,
          from: "human_review",
          to: "in_progress",
          at: "2026-12-01T12:00:00",
        },
        {
          ticket: "DASH-42",
          number: 2,
          decision: "approve",
          round: null,
          from: "human_review",
          to: "done",
          at: "2026-12-01T13:00:00",
        },
      ],
    });
    expect(lines).toEqual([
      { number: 2, when: "2026-12-01 13:00", what: "Approved", comment: "" },
      {
        number: 1,
        when: "2026-12-01 12:00",
        what: "Changes requested after round 3",
        comment: "Use the feed",
      },
    ]);
  });
});
