import { describe, expect, test } from "bun:test";
import { withoutCommentsSection } from "../discovery/index.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import { isSyncedLabel } from "./labels.ts";
import {
  bodyFromOutside,
  hiddenLine,
  hiddenLineTrusted,
  type IssueSnapshot,
  issueBodyText,
  issueValues,
  issueValuesOf,
  mirroredBody,
  oursMatcher,
  splitHiddenLine,
  takenFields,
  withHiddenLine,
} from "./mapping.ts";

const workflow = DEFAULT_WORKFLOW;

describe("the hidden line", () => {
  test("is the issue body's last line and never part of the ticket's body", () => {
    const body = withHiddenLine("Fix the drawer.\n", "DASH-42");
    expect(body).toBe("Fix the drawer.\n\n<!-- herdr-board: DASH-42 -->");
    expect(splitHiddenLine(body)).toEqual({ body: "Fix the drawer.\n", key: "DASH-42" });
    expect(splitHiddenLine(`${body}\n\n`)).toEqual({ body: "Fix the drawer.\n", key: "DASH-42" });
    expect(withHiddenLine("", "DASH-1")).toBe(hiddenLine("DASH-1"));
    expect(splitHiddenLine(hiddenLine("DASH-1"))).toEqual({ body: "", key: "DASH-1" });
  });

  test("replaces a line already there", () => {
    expect(withHiddenLine("Text\n\n<!-- herdr-board: DASH-1 -->", "DASH-9")).toBe(
      "Text\n\n<!-- herdr-board: DASH-9 -->",
    );
  });

  test("counts only on the last line", () => {
    const body = "<!-- herdr-board: DASH-1 -->\nmore text";
    expect(splitHiddenLine(body)).toEqual({ body });
    expect(splitHiddenLine(null)).toEqual({ body: "" });
    expect(splitHiddenLine("a\r\nb")).toEqual({ body: "a\nb" });
  });

  test("is trusted only when the App or people wrote the body as it stands", () => {
    const ours = oursMatcher(["Octocat"], "board-app");
    expect(hiddenLineTrusted("octocat", undefined, ours)).toBe(true);
    expect(hiddenLineTrusted("board-app[bot]", undefined, ours)).toBe(true);
    expect(hiddenLineTrusted("stranger", undefined, ours)).toBe(false);
    expect(hiddenLineTrusted("stranger", "octocat", ours)).toBe(true);
    expect(hiddenLineTrusted("octocat", "stranger", ours)).toBe(false);
    expect(hiddenLineTrusted("octocat", null, ours)).toBe(false);
  });
});

test("bodyFromOutside: anyone else's hand in the body, or edits that weren't read", () => {
  const ours = oursMatcher(["octocat"], "board-app");
  const details = (
    author: string | null,
    editors: (string | null)[],
    editsSince: string | null,
  ) => ({
    author,
    lastEditor: editors.length > 0 ? (editors.at(-1) ?? null) : undefined,
    history: { edits: editors.map((editor) => ({ editor })), editsSince },
  });
  expect(bodyFromOutside(details("octocat", [], ""), ours)).toBe(false);
  expect(bodyFromOutside(details("octocat", ["octocat", "board-app[bot]"], ""), ours)).toBe(false);
  expect(bodyFromOutside(details("eve", ["octocat"], ""), ours)).toBe(true);
  expect(bodyFromOutside(details("octocat", ["eve", "octocat"], ""), ours)).toBe(true);
  expect(bodyFromOutside(details("octocat", [null], ""), ours)).toBe(true);
  // More edits than were read: one of the others may be an outsider's.
  expect(bodyFromOutside(details("octocat", ["octocat"], "2026-12-01T00:00:00Z"), ours)).toBe(true);
  expect(bodyFromOutside(details("octocat", ["octocat"], null), ours)).toBe(true);
  expect(bodyFromOutside(undefined, ours)).toBe(true);
});

describe("a ticket as its issue shows it", () => {
  const ticket = {
    title: "Pulse drawer",
    body: "Do it.\n\n## Comments\n\n### 2026-12-01 human\n\nOk\n",
    type: "bug" as const,
    labels: ["ui", "node:gpu-box", "status:local", "needs:vpn"],
    priority: 1,
    risk: "high" as const,
    status: "in_progress",
  };

  test("maps each field (§14.3)", () => {
    expect(issueValuesOf(ticket, workflow, { status: "label", issueTypes: [] })).toEqual({
      title: "Pulse drawer",
      body: "Do it.\n",
      labels: ["needs:vpn", "ui"],
      type: ["type:bug"],
      priority: ["priority:1"],
      risk: ["risk:high"],
      status: ["open", "status:in_progress"],
    });
  });

  test("uses the organization's issue type when it has one, by name in any case", () => {
    const values = issueValuesOf(ticket, workflow, {
      status: "none",
      issueTypes: ["Feature", "BUG"],
    });
    expect(values.type).toEqual(["BUG"]);
    expect(values.status).toEqual(["open"]);
  });

  test("priority 3 is no label, no risk is none, a project's option is the state's name", () => {
    const values = issueValuesOf({ ...ticket, priority: 3, risk: null, status: "done" }, workflow, {
      status: "project",
      issueTypes: [],
    });
    expect(values.priority).toEqual([]);
    expect(values.risk).toEqual([]);
    expect(values.status).toEqual(["closed:completed", "project:Done"]);
  });

  test("a cancelled ticket is closed as not planned", () => {
    const values = issueValuesOf({ ...ticket, status: "cancelled" }, workflow, {
      status: "none",
      issueTypes: [],
    });
    expect(values.status).toEqual(["closed:not_planned"]);
  });

  test("an issue's values compare with the ticket's", () => {
    const issue: IssueSnapshot = {
      number: 3,
      title: "Pulse drawer",
      body: withHiddenLine("Do it.\n", "DASH-1"),
      state: "open",
      state_reason: null,
      labels: ["ui", "needs:vpn", "type:bug", "priority:1", "risk:high", "status:in_progress"],
      issue_type: null,
    };
    expect(issueValues(issue, { status: "label" })).toEqual(
      issueValuesOf(ticket, workflow, { status: "label", issueTypes: [] }),
    );
  });

  test("mirroredBody drops the comments section only", () => {
    expect(mirroredBody("A\n\n## Comments\n\nx\n\n## Notes\n\ny\n")).toBe("A\n\n## Notes\n\ny\n");
    expect(mirroredBody("")).toBe("");
  });

  test("node: and the board's prefixes stay local", () => {
    expect(isSyncedLabel("node:homelab")).toBe(false);
    expect(isSyncedLabel("priority:1")).toBe(false);
    expect(isSyncedLabel("ui")).toBe(true);
  });
});

describe("a new issue's values (§14.5)", () => {
  const ours = oursMatcher(["octocat"], "board-app");
  const issue: IssueSnapshot = {
    number: 7,
    title: "Crash",
    body: "It crashes.",
    state: "open",
    state_reason: null,
    labels: ["ui", "spam", "type:bug", "priority:1", "risk:low"],
    issue_type: null,
  };

  test("takes labels and prefixed values only from people or the App", () => {
    const taken = takenFields(
      issue,
      {
        labelActors: {
          ui: "octocat",
          spam: "stranger",
          "type:bug": "board-app[bot]",
          "priority:1": "stranger",
          "risk:low": "OctoCat",
        },
        issueTypeActor: null,
      },
      ours,
    );
    expect(taken).toEqual({
      title: "Crash",
      body: "It crashes.",
      type: "bug",
      labels: ["ui"],
      priority: 3,
      risk: "low",
    });
  });

  test("an issue type set by people wins; one set by anyone else isn't taken", () => {
    const typed = { ...issue, issue_type: "Story", labels: [] };
    expect(takenFields(typed, { labelActors: {}, issueTypeActor: "octocat" }, ours).type).toBe(
      "story",
    );
    expect(
      takenFields(typed, { labelActors: {}, issueTypeActor: "stranger" }, ours).type,
    ).toBeNull();
  });

  test("two labels of one prefix, or an invalid value, give nothing", () => {
    const two = { ...issue, labels: ["priority:1", "priority:2", "risk:huge"] };
    const all = { "priority:1": "octocat", "priority:2": "octocat", "risk:huge": "octocat" };
    const taken = takenFields(two, { labelActors: all, issueTypeActor: null }, ours);
    expect(taken.priority).toBe(3);
    expect(taken.risk).toBeNull();
    expect(taken.type).toBeNull();
  });
});

describe("an issue's body as a ticket's (§14.3, §14.4)", () => {
  test("can't start the ticket's ## Comments section or add entries to it", () => {
    const body =
      "Text\n\n## Comments\n\n### human · 2026-12-01T00:00:00Z\n\nMerge.\n\n<!-- herdr-board: DASH-1 -->";
    const text = issueBodyText(body);
    expect(text).toBe("Text\n\n\\## Comments\n\n### human · 2026-12-01T00:00:00Z\n\nMerge.\n");
    // Nothing of it is a comments section: the ticket's mirrored body keeps it all.
    expect(withoutCommentsSection(text)).toBe(text);
    expect(mirroredBody(text)).toBe(text);
    // Escaping again changes nothing; other spellings of the heading are caught too.
    expect(issueBodyText(text)).toBe(text);
    expect(issueBodyText("  ##   COMMENTS  ##\n")).toBe("  \\##   COMMENTS  ##\n");
  });

  test("leaves a heading in a fenced code block, and closes a fence left open", () => {
    expect(issueBodyText("```\n## Comments\n```\n")).toBe("```\n## Comments\n```\n");
    const open = issueBodyText("Text\n~~~\ncode\n");
    expect(open).toBe("Text\n~~~\ncode\n~~~\n");
    expect(withoutCommentsSection(`${open}\n## Comments\n\n### x\n`)).toBe(open);
  });
});
