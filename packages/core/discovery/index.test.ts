import { describe, expect, test } from "bun:test";
import { extractAcceptanceCriteria } from "../files/acceptance-criteria.ts";
import type { Workflow } from "../model/workflow.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  discoveredByRun,
  discoveryState,
  findDuplicate,
  maxDiscoveredPerRun,
  normaliseTitle,
  withDiscoveryComment,
} from "./index.ts";

describe("normaliseTitle", () => {
  test("ignores case, punctuation, spacing and compatibility forms", () => {
    expect(normaliseTitle("Fix: the  Login-page!")).toBe("fix the login page");
    expect(normaliseTitle("  fix the login page ")).toBe("fix the login page");
    expect(normaliseTitle("ＦＩＸ　login\tpage")).toBe("fix login page");
    expect(normaliseTitle("Größe prüfen")).toBe("größe prüfen");
    expect(normaliseTitle("v2 API")).toBe("v2 api");
  });

  test("keeps words and digits apart", () => {
    expect(normaliseTitle("Fix login")).not.toBe(normaliseTitle("Fix logins"));
    expect(normaliseTitle("Step 1")).not.toBe(normaliseTitle("Step 2"));
  });

  test("a title of only punctuation is empty", () => {
    expect(normaliseTitle(" -- !! ")).toBe("");
  });
});

describe("findDuplicate (the duplicate rule)", () => {
  const tickets = [
    { key: "P-1", title: "Fix the login page", status: "todo" },
    { key: "P-2", title: "Flaky test in store", status: "done" },
    { key: "P-3", title: "Old idea", status: "cancelled" },
    { key: "P-12", title: "fix THE login-page", status: "in_progress" },
    { key: "P-4", title: "Strange state", status: "gone" },
  ];

  test("an open ticket with the same normalised title is a duplicate", () => {
    expect(findDuplicate(tickets, DEFAULT_WORKFLOW, "Fix the login page.")?.key).toBe("P-1");
  });

  test("the lowest key wins among several", () => {
    const reversed = [...tickets].reverse();
    expect(findDuplicate(reversed, DEFAULT_WORKFLOW, "fix the login page")?.key).toBe("P-1");
  });

  test("done and cancelled tickets are not duplicates", () => {
    expect(findDuplicate(tickets, DEFAULT_WORKFLOW, "Flaky test in store")).toBeUndefined();
    expect(findDuplicate(tickets, DEFAULT_WORKFLOW, "old idea")).toBeUndefined();
  });

  test("a ticket in a state the workflow lacks counts as open", () => {
    expect(findDuplicate(tickets, DEFAULT_WORKFLOW, "strange state")?.key).toBe("P-4");
  });

  test("a different title is no duplicate, nor is an empty one", () => {
    expect(findDuplicate(tickets, DEFAULT_WORKFLOW, "Fix the logout page")).toBeUndefined();
    expect(
      findDuplicate([{ key: "P-9", title: "!!", status: "todo" }], DEFAULT_WORKFLOW, "?"),
    ).toBeUndefined();
  });
});

describe("discoveryState", () => {
  test("the default workflow's triage", () => {
    expect(discoveryState(DEFAULT_WORKFLOW)).toBe("triage");
  });

  test("the first notifying todo state, else the first todo state", () => {
    const states: Workflow["states"] = [
      { id: "open", name: "Open", category: "todo" },
      { id: "inbox", name: "Inbox", category: "todo", on_enter: [{ effect: "notify" }] },
      { id: "done", name: "Done", category: "done" },
    ];
    expect(discoveryState({ states })).toBe("inbox");
    expect(discoveryState({ states: [states[0], states[2]] as Workflow["states"] })).toBe("open");
    expect(discoveryState({ states: [states[2]] as Workflow["states"] })).toBeUndefined();
  });
});

describe("discoveredByRun (the limit's count)", () => {
  const run = { ticket: "P-1", started_at: "2026-12-01T10:00:00Z" };

  test("counts the tickets discovered from the run's ticket since it started", () => {
    const tickets = [
      { discovered_from: "P-1", created: "2026-12-01T10:00:00Z" },
      { discovered_from: "P-1", created: "2026-12-01T11:00:00Z" },
      { discovered_from: "P-1", created: "2026-12-01T09:59:59Z" },
      { discovered_from: "P-2", created: "2026-12-01T11:00:00Z" },
      { discovered_from: null, created: "2026-12-01T11:00:00Z" },
      { created: "2026-12-01T11:00:00Z" },
    ];
    expect(discoveredByRun(tickets, run)).toBe(2);
  });

  test("a run without a ticket has discovered none", () => {
    expect(
      discoveredByRun([{ discovered_from: "P-1", created: "2026-12-02T00:00:00Z" }], {
        ticket: null,
        started_at: run.started_at,
      }),
    ).toBe(0);
  });
});

describe("maxDiscoveredPerRun", () => {
  test("project, else global, else 5; 0 is kept", () => {
    expect(maxDiscoveredPerRun({ max_discovered_per_run: 2 }, { max_discovered_per_run: 9 })).toBe(
      2,
    );
    expect(maxDiscoveredPerRun({}, { max_discovered_per_run: 9 })).toBe(9);
    expect(maxDiscoveredPerRun(undefined, undefined)).toBe(5);
    expect(maxDiscoveredPerRun({ max_discovered_per_run: 0 }, undefined)).toBe(0);
  });
});

describe("withDiscoveryComment", () => {
  const comment = {
    at: "2026-12-01T12:00:00.000Z",
    run: "r-7",
    from: "P-3",
    title: "Fix  the login page",
    body: "It breaks on Safari.\n\n## Acceptance criteria\n\n- [ ] works\n",
  };

  test("adds a Comments section with a quoted entry", () => {
    const body = "## Description\n\nThe page.\n\n## Acceptance criteria\n\n- [ ] One\n";
    const next = withDiscoveryComment(body, comment);
    expect(next).toBe(
      [
        "## Description",
        "",
        "The page.",
        "",
        "## Acceptance criteria",
        "",
        "- [ ] One",
        "",
        "## Comments",
        "",
        "### 2026-12-01T12:00:00.000Z: P-3 (run r-7) <!-- board-run: r-7 -->",
        "",
        "> **Fix the login page**",
        ">",
        "> It breaks on Safari.",
        ">",
        "> ## Acceptance criteria",
        ">",
        "> - [ ] works",
        "",
      ].join("\n"),
    );
  });

  test("leaves the ticket's own acceptance criteria as they were", () => {
    const body = "## Acceptance criteria\n\n- [ ] One\n- [x] Two\n";
    const next = withDiscoveryComment(body, comment);
    expect(extractAcceptanceCriteria(next)).toEqual(extractAcceptanceCriteria(body));
    expect(extractAcceptanceCriteria(withDiscoveryComment("Text.", comment))).toBeNull();
  });

  test("appends to an existing Comments section", () => {
    const once = withDiscoveryComment("Text.\n", comment);
    const twice = withDiscoveryComment(once, { ...comment, run: "r-8", body: "" });
    expect(twice.match(/## Comments/g)).toHaveLength(1);
    expect(twice).toEndWith(
      "### 2026-12-01T12:00:00.000Z: P-3 (run r-8) <!-- board-run: r-8 -->\n\n> **Fix the login page**\n",
    );
  });

  test("a Comments heading inside a fenced code block doesn't count", () => {
    for (const fence of ["```", "~~~~"]) {
      const body = `Text.\n\n${fence}md\n## Comments\n${fence}\n`;
      const next = withDiscoveryComment(body, { ...comment, body: "" });
      expect(next).toBe(
        `Text.\n\n${fence}md\n## Comments\n${fence}\n\n## Comments\n\n` +
          "### 2026-12-01T12:00:00.000Z: P-3 (run r-7) <!-- board-run: r-7 -->\n\n> **Fix the login page**\n",
      );
    }
  });

  test("closes a fence left open at the end of the body before the entry", () => {
    const next = withDiscoveryComment("Text.\n\n```sh\nmake\n", { ...comment, body: "" });
    expect(next).toBe(
      "Text.\n\n```sh\nmake\n```\n\n## Comments\n\n" +
        "### 2026-12-01T12:00:00.000Z: P-3 (run r-7) <!-- board-run: r-7 -->\n\n> **Fix the login page**\n",
    );
  });

  test("adds the entry at the end of a Comments section that isn't the last", () => {
    const body = "## Comments\n\n### earlier\n\n> old\n\n## Notes\n\nLater text.\n";
    const next = withDiscoveryComment(body, { ...comment, body: "" });
    expect(next).toBe(
      [
        "## Comments",
        "",
        "### earlier",
        "",
        "> old",
        "",
        "### 2026-12-01T12:00:00.000Z: P-3 (run r-7) <!-- board-run: r-7 -->",
        "",
        "> **Fix the login page**",
        "",
        "## Notes",
        "",
        "Later text.",
        "",
      ].join("\n"),
    );
    // A level-3 heading in the section doesn't end it.
    expect(withDiscoveryComment("## Comments\n\n### a\n", { ...comment, body: "" })).toEndWith(
      "### a\n\n### 2026-12-01T12:00:00.000Z: P-3 (run r-7) <!-- board-run: r-7 -->\n\n> **Fix the login page**\n",
    );
  });

  test("an empty body gets just the section", () => {
    expect(withDiscoveryComment("", { ...comment, body: "" })).toBe(
      "## Comments\n\n### 2026-12-01T12:00:00.000Z: P-3 (run r-7) <!-- board-run: r-7 -->\n\n> **Fix the login page**\n",
    );
  });
});
