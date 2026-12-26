import { describe, expect, test } from "bun:test";
import {
  acceptFailed,
  conflictViews,
  issueBadge,
  issueLine,
  type LinkWouldView,
  linkAsking,
  linkBody,
  linkCheck,
  linkChecked,
  linkConfirmation,
  linkFields,
  linkFormDirty,
  linkProblems,
  linkRequest,
  localLabelsNote,
  offersAccept,
  resolveFailed,
  type SyncStatusView,
  syncFacts,
  syncPollMs,
  syncProblems,
  type TicketSyncView,
} from "./sync.ts";

const linked: SyncStatusView = {
  linked: true,
  settings: {
    repo: "example/dash",
    direction: "two_way",
    status: "label",
    people: ["octocat"],
    comments: true,
    export_closed: false,
  },
  state: "idle",
  progress: null,
  last_poll: "2026-12-01T10:00:00Z",
  next_poll: null,
  tickets: 4,
  conflicts: 0,
  refused: [],
};
const would: LinkWouldView = {
  import: 1,
  export: 2,
  match: 0,
  refused: [],
  left: [],
  github_only: [],
  outside: [],
};
const fact = (sync: SyncStatusView, label: string) =>
  syncFacts(sync).find((f) => f.label === label);

describe("a project's sync status", () => {
  test("names the repository, the state and what waits", () => {
    expect(fact(linked, "Repository")).toEqual({
      label: "Repository",
      text: "example/dash",
      url: "https://github.com/example/dash/issues",
    });
    expect(fact(linked, "Status")?.text).toBe("In sync");
    expect(fact(linked, "Conflicts")?.text).toBe("none");
    expect(fact({ ...linked, conflicts: 1 }, "Conflicts")?.text).toStartWith("1 field waits ");
    expect(syncFacts({ ...linked, linked: false, settings: null, state: "off" })).toEqual([]);
  });

  test("says how far the link is, and why it failed", () => {
    const progress = { imported: 3, exported: 4, total: 12 };
    const linking: SyncStatusView = { ...linked, state: "linking", progress };
    expect(fact(linking, "Progress")?.text).toBe("7 of 12 (3 imported, 4 exported)");
    // Done, the link's progress says nothing about the sync.
    expect(fact({ ...linked, progress }, "Progress")).toBeUndefined();
    const failed: SyncStatusView = {
      ...linking,
      error: "GitHub: down",
      retry_at: "2026-12-01T10:05:00Z",
    };
    expect(fact(failed, "Status")).toMatchObject({ problem: true });
    expect(fact(failed, "Status")?.text).toStartWith("Linking failed; tried again at 2026-12-01");
    expect(fact(failed, "Last error")?.text).toBe("GitHub: down");
  });

  test("is asked for often only while something moves", () => {
    expect(syncPollMs({ ...linked, state: "syncing" })).toBeLessThan(syncPollMs(linked));
    expect(syncPollMs(null)).toBe(syncPollMs(linked));
  });

  test("lists what only the person can fix", () => {
    expect(
      syncProblems({
        ...linked,
        refused: [{ ticket: "DASH-1", issues: [3, 4], reason: "both carry its line" }],
        invalid: 2,
        missing: [{ ticket: "DASH-2", issue: 9 }],
      }),
    ).toEqual([
      "Issues #3, #4 match nothing: both carry its line",
      "2 tickets wait: their files are invalid",
      "DASH-2 is linked to #9, which the repository doesn't list (deleted or transferred?)",
    ]);
  });
});

describe("linking", () => {
  test("sends only what differs from the defaults", () => {
    expect(linkBody({})).toEqual({});
    expect(linkFormDirty({ direction: "two_way", repo: " " })).toBe(false);
    expect(
      linkBody({
        repo: " example/dash ",
        direction: "export",
        people: "octocat, hubot  mona",
        comments: "false",
        export_closed: "true",
        into: "todo",
      }),
    ).toEqual({
      repo: "example/dash",
      direction: "export",
      people: ["octocat", "hubot", "mona"],
      comments: false,
      export_closed: true,
      into: "todo",
    });
  });

  test("asks for the project's address only when the state goes there", () => {
    const project = "https://github.com/orgs/example/projects/3";
    expect(linkFields({ project })).not.toContain("project");
    expect(linkBody({ project })).toEqual({});
    expect(linkBody({ project, status: "project" })).toEqual({ status: "project", project });
  });

  test("a dry run counts only for what it was asked with", () => {
    const check = linkCheck({ repo: "example/dash" }, would);
    expect(linkChecked({ repo: "example/dash " }, check)).toBe(true);
    expect(linkChecked({ repo: "example/other" }, check)).toBe(false);
    expect(linkChecked({}, null)).toBe(false);
  });

  test("the confirmation says what linking allows, not how the API takes it", () => {
    // Worded with a full stop, as the web board shows a refusal.
    const message =
      "Confirm linking example/dash: example/dash is public. Send sync.repo in confirm.";
    const error = { code: "confirmation_required", message, details: { settings: ["sync.repo"] } };
    const request = linkRequest({ repo: "example/dash" });
    expect(request.body).toEqual({ repo: "example/dash", confirm: [] });
    expect(linkConfirmation(error, request)).toEqual({
      request: {
        asked: request.asked,
        body: { repo: "example/dash", confirm: ["sync.repo"] },
      },
      question: {
        text: "Confirm linking example/dash: example/dash is public. Link it?",
        keep: "Don't link",
        act: "Link",
      },
    });
    expect(linkConfirmation({ code: "already_linked", message: "it is" }, request)).toBeNull();
  });

  test("a confirmation sends what the question named, and keeps what was confirmed before", () => {
    const refused = (settings: string[]) => ({
      code: "confirmation_required",
      message: "Confirm it.",
      details: { settings, repo: "example/dash", people: ["octo"] },
    });
    // The repository and the people are left to the engine, which names them.
    const text = { import: "all" };
    const first = linkConfirmation(refused(["sync.people"]), linkRequest(text));
    if (first === null) throw new Error("it asks nothing");
    const named = { import: "all", repo: "example/dash", people: ["octo"] };
    expect(first.request.body).toEqual({ ...named, confirm: ["sync.people"] });
    // Public by now: it asks for that too.
    const second = linkConfirmation(refused(["sync.repo"]), first.request);
    expect(second?.request.body).toEqual({ ...named, confirm: ["sync.people", "sync.repo"] });
    expect(linkAsking(text, second)).toBe(second);
    expect(linkAsking({ ...text, repo: "example/other" }, second)).toBeNull();
    expect(linkAsking(text, null)).toBeNull();
  });

  test("problems show under their fields", () => {
    const refused = (field: string) => ({
      code: "invalid_settings",
      message: "no",
      details: { problems: [{ field, message: "wrong" }] },
    });
    for (const [path, field] of [
      ["sync.people", "people"],
      ["sync.people.0", "people"],
      ["into", "into"],
      ["repo", "repo"],
    ] as const) {
      expect([...linkProblems(refused(path), "Not linked").fields]).toEqual([[field, ["wrong"]]]);
    }
    const taken = linkProblems({ code: "sync_repo_taken", message: "web has it" }, "Not linked");
    expect(taken.fields.get("repo")).toEqual(["web has it"]);
    const other = linkProblems({ code: "sync_unavailable", message: "no App" }, "Not linked");
    expect(other).toEqual({ message: "Not linked: no App", fields: new Map() });
  });
});

describe("a waiting conflict", () => {
  test("shows both values as the person reads them", () => {
    const views = conflictViews([
      { field: "priority", board: 1, github: 2 },
      { field: "risk", board: "low", github: null },
      { field: "parent", board: "DASH-3", github: 12 },
      { field: "status", board: "doing", github: ["closed:not_planned", "status:done"] },
    ]);
    expect(views.map((v) => [v.label, v.board, v.github, v.diff])).toEqual([
      ["Priority", "1", "2", null],
      ["Risk", "low", "none", null],
      ["Parent", "DASH-3", "#12", null],
      ["Status", "doing", "closed (not planned), status:done", null],
    ]);
  });

  test("shows a body as a diff, worked out once per answer", () => {
    const conflict = { field: "body", board: "a\nb\n", github: "a\nc\n" };
    const [view] = conflictViews([conflict]);
    expect(view?.diff?.map((l) => l.kind)).toEqual(["same", "board", "github"]);
    expect(conflictViews([conflict])[0]).toBe(view as NonNullable<typeof view>);
  });

  test("a refusal says whether the field goes on waiting", () => {
    const failed = (code: string) =>
      resolveFailed("DASH-1", "title", { code, message: "why" }).text;
    expect(failed("conflict_changed")).toBe("DASH-1's title still waits: why");
    expect(failed("no_conflict")).toBe("DASH-1's title no longer waits: why");
  });
});

describe("the Issue line", () => {
  const sync: TicketSyncView = {
    issue: { number: 7, url: "https://github.com/example/dash/issues/7" },
    last_synced: "2026-12-01T10:00:00Z",
    conflicts: [],
    outside: [],
    github_only: [],
    left: [],
    pending: [],
    held: false,
    local_comments: 0,
  };
  const ticket = { key: "DASH-1" };

  test("is there only in a linked project, or while the ticket waits for Accept", () => {
    expect(issueLine({ ticket })).toBeNull();
    expect(issueLine({ ticket: { ...ticket, from_outside: "accepted" } })).toBeNull();
    const external = { adapter: "github", repo: "example/dash", number: 7 };
    const waiting = issueLine({ ticket: { ...ticket, from_outside: "waiting", external } });
    expect(waiting).toMatchObject({ accept: true, issue: { label: "#7", url: sync.issue?.url } });
    expect(issueLine({ ticket, sync })?.accept).toBe(false);
  });

  test("says when it was synced, or why it has no issue", () => {
    expect(issueLine({ ticket, sync })?.summary).toStartWith("synced 2026-12-01");
    expect(issueLine({ ticket, sync: { ...sync, last_synced: null } })?.summary).toBe(
      "not synced yet",
    );
    const none = { ...sync, issue: null, last_synced: null };
    expect(issueLine({ ticket, sync: { ...none, held: true } })?.summary).toBe(
      "becomes an issue once accepted",
    );
    expect(issueLine({ project: "dash", ticket, sync: none })?.summary).toContain(
      "board sync now dash --export DASH-1",
    );
  });

  test("lists what isn't the same on GitHub", () => {
    const line = issueLine({
      ticket,
      sync: {
        ...sync,
        pending: ["parent", "depends_on"],
        github_only: [{ relation: "blocked_by", issue: 9 }],
        left: [{ field: "priority", github: 2 }],
        local_comments: 1,
        outside: ["https://github.com/example/other/issues/4"],
      },
    });
    expect(line?.notes).toEqual([
      "Its parent isn't on GitHub yet: the other ticket has no issue",
      "Some of its dependencies aren't on GitHub yet: the other ticket has no issue",
      "Only on GitHub: blocked by #9",
      "GitHub has another priority, left there: 2",
      "1 comment stays on the board",
    ]);
    expect(line?.outside).toEqual([
      { url: "https://github.com/example/other/issues/4", label: "example/other#4" },
    ]);
  });

  test("marks the labels the sync keeps local", () => {
    const labels = ["ui", "node:gpu-box", "risk:odd"];
    expect(localLabelsNote({ ticket: { ...ticket, labels }, sync })).toBe(
      "Only on the board, not on the issue: node:gpu-box, risk:odd",
    );
    expect(localLabelsNote({ ticket: { ...ticket, labels: ["ui"] }, sync })).toBeNull();
    expect(localLabelsNote({ ticket: { ...ticket, labels } })).toBeNull();
  });
});

test("Accept is offered on the triage item of a ticket that waits for it", () => {
  expect(offersAccept({ kind: "triage", awaits_acceptance: true })).toBe(true);
  expect(offersAccept({ kind: "triage" })).toBe(false);
  expect(offersAccept({ kind: "agent_stopped", awaits_acceptance: true })).toBe(false);
  expect(acceptFailed("DASH-1", new Error("gone"))).toEqual({
    text: "Couldn't accept DASH-1: gone",
    error: true,
  });
});

test("the card's issue badge is marked while a field waits", () => {
  const url = "https://github.com/example/dash/issues/7";
  expect(issueBadge(null)).toBeNull();
  expect(issueBadge({ number: 7, url, conflict: false })).toMatchObject({ text: "#7", url });
  expect(issueBadge({ number: 7, url, conflict: true })).toMatchObject({
    text: "#7 ⇋",
    conflict: true,
  });
});
