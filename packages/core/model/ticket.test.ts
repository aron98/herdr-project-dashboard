import { describe, expect, test } from "bun:test";
import { isValidParentType, TicketFrontMatterSchema, TicketSchema } from "./ticket.ts";

/** The example from §5.2. */
const example = {
  key: "DASH-42",
  type: "story",
  title: "Pulse drawer shows per-project progress",
  status: "refined",
  parent: "DASH-7",
  depends_on: ["DASH-40", "DASH-41"],
  labels: ["node:gpu-box", "area:mods"],
  priority: 2,
  risk: "low",
  agent: "auto",
  not_before: "2026-12-05",
  due: "2026-12-20",
  schedule: "weekly-deps",
  discovered_from: "DASH-39",
  external: null,
  created: "2026-11-29T16:40:00Z",
  updated: "2026-11-29T17:02:11Z",
};

const minimal = {
  key: "DASH-1",
  type: "task",
  title: "Do it",
  status: "todo",
  created: "2026-11-29T16:40:00Z",
  updated: "2026-11-29T16:40:00Z",
};

function issues(value: unknown) {
  const result = TicketFrontMatterSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((i) => i.path.join("."));
}

/** Top-level fields with an issue. */
function fields(value: unknown) {
  return issues(value).map((path) => path.split(".")[0]);
}

describe("ticket front matter", () => {
  test("accepts the spec's example and a minimal ticket", () => {
    expect(TicketFrontMatterSchema.parse(example)).toEqual(example as never);
    expect(TicketFrontMatterSchema.parse(minimal)).toEqual(minimal as never);
  });

  test("keeps unknown fields", () => {
    const parsed = TicketFrontMatterSchema.parse({ ...minimal, estimate: 5, "x-team": "a" });
    expect(parsed).toMatchObject({ estimate: 5, "x-team": "a" });
  });

  test("keeps values as written, whitespace included", () => {
    const parsed = TicketFrontMatterSchema.parse({ ...minimal, title: "  Hello  " });
    expect(parsed.title).toBe("  Hello  ");
  });

  test("does not fill in defaults", () => {
    const parsed = TicketFrontMatterSchema.parse(minimal);
    expect("priority" in parsed).toBe(false);
  });

  for (const field of ["key", "type", "title", "status", "created", "updated"]) {
    test(`requires ${field}`, () => {
      const { [field as keyof typeof minimal]: _, ...rest } = minimal;
      expect(fields(rest)).toContain(field);
    });
  }

  test.each([
    ["key", "dash-1"],
    ["key", "DASH-0"],
    ["key", "DASH42"],
    ["key", "DASH-"],
    ["type", "feature"],
    ["title", "  "],
    ["priority", 0],
    ["priority", 5],
    ["priority", 2.5],
    ["risk", "medium"],
    ["agent", "always"],
    ["parent", "nope"],
    ["depends_on", ["DASH-x"]],
    ["labels", ["node:"]],
    ["labels", ["node:GPU Box"]],
    ["labels", [""]],
    ["not_before", "next week"],
    ["due", "2026-13-01"],
    ["created", "2026-11-29"],
    ["updated", "yesterday"],
    ["external", { id: 1 }],
    ["external", { adapter: "github", repo: "octo", number: 1 }],
    ["external", { adapter: "github", repo: "octo/repo", number: 0 }],
  ])("rejects %s = %j", (field, value) => {
    expect(fields({ ...minimal, [field]: value })).toContain(field);
  });

  test("an epic has no parent", () => {
    expect(issues({ ...minimal, type: "epic", parent: "DASH-7" })).toContain("parent");
    expect(issues({ ...minimal, type: "epic", parent: null })).toEqual([]);
  });

  test("a ticket is not its own parent or dependency", () => {
    expect(issues({ ...minimal, parent: "DASH-1" })).toContain("parent");
    expect(issues({ ...minimal, depends_on: ["DASH-1"] })).toContain("depends_on.0");
  });

  test("dependencies and labels are unique", () => {
    expect(issues({ ...minimal, depends_on: ["DASH-2", "DASH-2"] })).toContain("depends_on.1");
    expect(issues({ ...minimal, labels: ["a", "a"] })).toContain("labels.1");
  });

  test("a ticket has a body", () => {
    expect(TicketSchema.parse({ ...minimal, body: "## Description\n" }).body).toBe(
      "## Description\n",
    );
    expect(TicketSchema.safeParse(minimal).success).toBe(false);
  });
});

describe("parent types", () => {
  test("follow the type hierarchy (§5.2)", () => {
    expect(isValidParentType("task", "story")).toBe(true);
    expect(isValidParentType("bug", "epic")).toBe(true);
    expect(isValidParentType("story", "epic")).toBe(true);
    expect(isValidParentType("story", "story")).toBe(false);
    expect(isValidParentType("task", "task")).toBe(false);
    expect(isValidParentType("task", "bug")).toBe(false);
    expect(isValidParentType("epic", "epic")).toBe(false);
  });
});

describe("needs: labels (§7.3)", () => {
  test("name a capability", () => {
    const labels = (l: string[]) => TicketFrontMatterSchema.shape.labels.safeParse(l).success;
    expect(labels(["needs:company-vpn", "needs:bitbucket:company"])).toBe(true);
    expect(labels(["needs:"])).toBe(false);
    expect(labels(["needs:company vpn"])).toBe(false);
  });
});
