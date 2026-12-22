import { describe, expect, test } from "bun:test";
import { isValidParentType, TICKET_TYPES, type Ticket, TicketSchema } from "../model/index.ts";
import { Random, ticket } from "./arbitrary.test-helpers.ts";
import { parseTicket, serialiseTicket, TICKET_FRONT_MATTER_ORDER } from "./ticket-file.ts";

/** The example from §5.2, comments and all. */
const EXAMPLE = `---
key: DASH-42
type: story            # epic | story | task | bug
title: Pulse drawer shows per-project progress
status: refined        # a state id from the project's workflow
parent: DASH-7
depends_on: [DASH-40, DASH-41]
labels: [node:gpu-box, area:mods]
priority: 2            # 1 (highest) … 4 (lowest); default 3
risk: low              # low | med | high; set by a human or by review
agent: auto            # auto | never; default: the workflow decides
not_before: 2026-12-05 # optional
due: 2026-12-20        # optional
schedule: weekly-deps  # set when a schedule created it
discovered_from: DASH-39  # set when an agent discovered it
external: null         # set by the issue sync: { adapter: github, repo: …, number: 123, url: … } (§14)
created: 2026-11-29T16:40:00Z
updated: 2026-11-29T17:02:11Z
---

## Description

The pulse drawer shows one row per project…

## Acceptance criteria

- [ ] One row per project with progress, ⚑, ●, ⛔
- [ ] Rows update within 2 s of a change
`;

const MINIMAL = `---
key: DASH-1
type: task
title: Do it
status: todo
created: 2026-11-29T16:40:00Z
updated: 2026-11-29T16:40:00Z
---
`;

function parsed(text: string): Ticket {
  const result = parseTicket(text);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.value;
}

function issues(text: string) {
  const result = parseTicket(text);
  return result.ok ? [] : result.issues;
}

/** Replaces or adds front-matter lines of the minimal ticket. */
function minimalWith(lines: Record<string, string | undefined>): string {
  let text = MINIMAL;
  for (const [field, line] of Object.entries(lines)) {
    const re = new RegExp(`^${field}:.*\\n`, "m");
    if (re.test(text)) text = text.replace(re, line === undefined ? "" : `${line}\n`);
    else if (line !== undefined) text = text.replace(/\n---\n$/, `\n${line}\n---\n`);
  }
  return text;
}

describe("parseTicket", () => {
  test("reads the spec's example", () => {
    const t = parsed(EXAMPLE);
    expect(t).toMatchObject({
      key: "DASH-42",
      type: "story",
      status: "refined",
      parent: "DASH-7",
      depends_on: ["DASH-40", "DASH-41"],
      labels: ["node:gpu-box", "area:mods"],
      priority: 2,
      not_before: "2026-12-05",
      external: null,
      created: "2026-11-29T16:40:00Z",
    });
    expect(t.body.startsWith("\n## Description\n")).toBe(true);
  });

  test("keeps unknown fields and the body unchanged", () => {
    const text = minimalWith({ estimate: "estimate: 5", "x-team": 'x-team: { lead: "ana" }' });
    const body = "\n## Notes\n\n---\nnot: front matter\n";
    const t = parsed(text + body);
    expect(t).toMatchObject({ estimate: 5, "x-team": { lead: "ana" } });
    expect(t.body).toBe(body);
  });

  test("reads dates as strings, not Date objects", () => {
    const t = parsed(minimalWith({ due: "due: 2026-12-20" }));
    expect(t.due).toBe("2026-12-20");
  });

  test("rejects a file without front matter", () => {
    expect(issues("# Just markdown\n")[0]).toMatchObject({ path: "", line: 1 });
    expect(issues("---\nkey: DASH-1\n")[0]?.message).toContain("closing");
  });

  test("rejects front matter that isn't YAML fields", () => {
    expect(issues("---\n- a\n- b\n---\n")[0]?.message).toContain("set of fields");
    expect(issues("---\nkey: [unclosed\n---\n").length).toBeGreaterThan(0);
  });

  test("rejects repeated fields", () => {
    expect(issues(minimalWith({ priority: "priority: 1\npriority: 2" })).length).toBe(1);
  });

  test("rejects a front-matter field named body", () => {
    expect(issues(minimalWith({ body: "body: x" }))[0]).toMatchObject({ path: "body", line: 8 });
  });

  test("reports the line of a bad field", () => {
    expect(issues(minimalWith({ priority: "priority: 9" }))[0]).toMatchObject({
      path: "priority",
      line: 8,
    });
  });

  test("accepts CRLF line endings", () => {
    const t = parsed(MINIMAL.replaceAll("\n", "\r\n"));
    expect(t.key).toBe("DASH-1");
  });
});

describe("rules of §5.2", () => {
  for (const field of ["key", "type", "title", "status", "created", "updated"]) {
    test(`${field} is required`, () => {
      expect(issues(minimalWith({ [field]: undefined })).map((i) => i.path)).toEqual([field]);
    });
  }

  test("key is <PREFIX>-<n>", () => {
    for (const key of ["DASH-1", "A-9", "X9-123"]) {
      expect(issues(minimalWith({ key: `key: ${key}` }))).toEqual([]);
    }
    for (const key of ["dash-1", "DASH-0", "DASH", "DASH-01", "1A-2", "DASH_1"]) {
      expect(issues(minimalWith({ key: `key: ${key}` })).map((i) => i.path)).toEqual(["key"]);
    }
  });

  test("type is epic, story, task or bug", () => {
    for (const type of TICKET_TYPES)
      expect(issues(minimalWith({ type: `type: ${type}` }))).toEqual([]);
    expect(issues(minimalWith({ type: "type: feature" })).map((i) => i.path)).toEqual(["type"]);
  });

  test("an epic has no parent", () => {
    const text = minimalWith({ type: "type: epic", parent: "parent: DASH-2" });
    expect(issues(text).map((i) => i.path)).toEqual(["parent"]);
    expect(issues(minimalWith({ type: "type: epic", parent: "parent: null" }))).toEqual([]);
  });

  test("a ticket can't be its own parent or depend on itself", () => {
    expect(issues(minimalWith({ parent: "parent: DASH-1" })).map((i) => i.path)).toEqual([
      "parent",
    ]);
    expect(
      issues(minimalWith({ depends_on: "depends_on: [DASH-2, DASH-1]" })).map((i) => i.path),
    ).toEqual(["depends_on.1"]);
  });

  test("parent types: task or bug → story or epic; story → epic; epics have no parent", () => {
    const allowed = new Set(["task>story", "task>epic", "bug>story", "bug>epic", "story>epic"]);
    for (const child of TICKET_TYPES) {
      for (const parent of TICKET_TYPES) {
        expect(isValidParentType(child, parent)).toBe(allowed.has(`${child}>${parent}`));
      }
    }
  });

  test("labels are free text", () => {
    const text = minimalWith({ labels: 'labels: [area:mods, "needs design", über, "#1"]' });
    expect(parsed(text).labels).toEqual(["area:mods", "needs design", "über", "#1"]);
  });

  test("the node: label prefix is reserved for naming a node", () => {
    expect(issues(minimalWith({ labels: "labels: [node:gpu-box]" }))).toEqual([]);
    for (const label of ["node:", "node:GPU", "node:a b"]) {
      expect(issues(minimalWith({ labels: `labels: ["${label}"]` })).map((i) => i.path)).toEqual([
        "labels.0",
      ]);
    }
  });

  test("labels and dependencies are not repeated", () => {
    expect(issues(minimalWith({ labels: "labels: [a, a]" })).map((i) => i.path)).toEqual([
      "labels.1",
    ]);
    expect(
      issues(minimalWith({ depends_on: "depends_on: [DASH-2, DASH-2]" })).map((i) => i.path),
    ).toEqual(["depends_on.1"]);
  });

  test("priority is 1 to 4, risk low, med or high, agent auto or never", () => {
    expect(issues(minimalWith({ priority: "priority: 0" })).map((i) => i.path)).toEqual([
      "priority",
    ]);
    expect(issues(minimalWith({ risk: "risk: medium" })).map((i) => i.path)).toEqual(["risk"]);
    expect(issues(minimalWith({ agent: "agent: always" })).map((i) => i.path)).toEqual(["agent"]);
  });

  test("a ticket without acceptance criteria is accepted", () => {
    expect(issues(`${MINIMAL}\n## Description\n\nNo checklist.\n`)).toEqual([]);
  });
});

describe("serialiseTicket", () => {
  test("writes fields in the spec's order, lists in flow style, unknown fields last", () => {
    const t = parsed(EXAMPLE);
    const { body: _, ...fields } = t;
    const shuffled = Object.fromEntries(Object.entries(fields).reverse());
    const text = serialiseTicket({ ...shuffled, estimate: 3, body: t.body } as unknown as Ticket);
    expect(text).toBe(
      `---
key: DASH-42
type: story
title: Pulse drawer shows per-project progress
status: refined
parent: DASH-7
depends_on: [DASH-40, DASH-41]
labels: [node:gpu-box, area:mods]
priority: 2
risk: low
agent: auto
not_before: 2026-12-05
due: 2026-12-20
schedule: weekly-deps
discovered_from: DASH-39
external: null
created: 2026-11-29T16:40:00Z
updated: 2026-11-29T17:02:11Z
estimate: 3
---
${t.body}`,
    );
  });

  test("leaves out undefined fields", () => {
    const t = { ...parsed(MINIMAL), priority: undefined };
    expect(serialiseTicket(t)).toBe(MINIMAL);
  });

  test("with the previous text, an unchanged ticket is written exactly as it was", () => {
    expect(serialiseTicket(parsed(EXAMPLE), EXAMPLE)).toBe(EXAMPLE);
  });

  test("with the previous text, a change keeps comments and unknown fields", () => {
    const previous = EXAMPLE.replace("created:", "# Team notes\nx-team: {lead: ana}\ncreated:");
    const t = { ...parsed(previous), status: "in_progress", labels: ["area:mods"] };
    const text = serialiseTicket(t, previous);
    expect(text).toContain("type: story # epic | story | task | bug\n");
    expect(text).toContain("status: in_progress");
    expect(text).toContain("labels: [area:mods]");
    expect(text).toContain("# Team notes\nx-team: {lead: ana}\n");
    expect(parsed(text)).toEqual(t);
  });

  test("with the previous text, removed fields are dropped and new fields added", () => {
    const { risk: _, ...rest } = parsed(EXAMPLE);
    const t = { ...rest, estimate: 8 } as Ticket;
    const text = serialiseTicket(t, EXAMPLE);
    expect(text).not.toContain("risk:");
    expect(parsed(text)).toEqual(t);
  });

  test("ignores a previous text it can't read", () => {
    const t = parsed(MINIMAL);
    expect(serialiseTicket(t, "not a ticket")).toBe(MINIMAL);
    expect(serialiseTicket(t, "---\n[unclosed\n---\n")).toBe(MINIMAL);
  });

  test("a changed field keeps its comment (review of #90)", () => {
    const previous = EXAMPLE.replace(
      "labels: [node:gpu-box, area:mods]",
      "labels: [area:mods] # who",
    );
    const t = {
      ...parsed(previous),
      status: "done",
      priority: 1,
      due: "2027-01-10",
      labels: ["area:web", "area:mods"],
    };
    const text = serialiseTicket(t, previous);
    expect(text).toContain("status: done # a state id from the project's workflow\n");
    expect(text).toContain("priority: 1 # 1 (highest) … 4 (lowest); default 3\n");
    expect(text).toContain("due: 2027-01-10 # optional\n");
    expect(text).toContain("labels: [area:web, area:mods] # who\n");
    expect(parsed(text)).toEqual(t);
  });

  test("a changed field gets a style that suits its new value", () => {
    const previous = minimalWith({ notes: "notes: |\n  two\n  lines", size: "size: 0x10 # hex" });
    const t = { ...parsed(previous), notes: "one line", size: 17, title: "true" } as Ticket;
    const text = serialiseTicket(t, previous);
    expect(text).toContain("notes: one line\n");
    expect(text).toContain("size: 17 # hex\n");
    expect(parsed(text)).toEqual(t);
  });

  test("a CRLF file is kept byte for byte, and a change keeps CRLF (review of #90)", () => {
    const crlf = EXAMPLE.replaceAll("\n", "\r\n");
    expect(serialiseTicket(parsed(crlf), crlf)).toBe(crlf);
    const t = { ...parsed(crlf), status: "done" };
    const text = serialiseTicket(t, crlf);
    expect(text).not.toMatch(/[^\r]\n/);
    expect(parsed(text)).toEqual(t);
  });

  test("fields with keys that aren't strings are not duplicated (review of #90)", () => {
    const previous = minimalWith({ odd: "1: a\ntrue: b\nnull: c\n2.5: d" });
    const t = parsed(previous);
    expect(t).toMatchObject({ "1": "a", true: "b", "": "c", "2.5": "d" });
    expect(serialiseTicket(t, previous)).toBe(previous);
    const changed = { ...t, status: "done", true: "x" };
    const text = serialiseTicket(changed, previous);
    expect(text.match(/^(1|"1"):/gm)).toEqual(["1:"]);
    expect(text.match(/^(true|"true"):/gm)).toEqual(["true:"]);
    expect(parsed(text)).toEqual(changed);
  });

  test("a file without a newline after the closing '---' is kept as it is", () => {
    const previous = MINIMAL.slice(0, -1);
    const t = parsed(previous);
    expect(serialiseTicket(t, previous)).toBe(previous);
    expect(serialiseTicket({ ...t, body: "Body\n" }, previous)).toBe(`${MINIMAL}Body\n`);
  });

  test("a file with a byte-order mark is read, and the mark is kept", () => {
    const previous = `\uFEFF${MINIMAL}`;
    const t = parsed(previous);
    expect(serialiseTicket(t, previous)).toBe(previous);
    expect(serialiseTicket({ ...t, status: "done" }, previous).startsWith("\uFEFF---\n")).toBe(
      true,
    );
  });

  test("a new known field goes in its §5.2 place, before unknown fields (review 2 of #90)", () => {
    const previous = minimalWith({ constructor: "constructor: 5" });
    const t = { ...parsed(previous), parent: "DASH-7", risk: "low", estimate: 3 } as Ticket;
    const text = serialiseTicket(t, previous);
    expect(text).toBe(serialiseTicket(t));
    expect(text).toContain("status: todo\nparent: DASH-7\nrisk: low\ncreated:");
    expect(text).toEndWith("constructor: 5\nestimate: 3\n---\n");
  });

  test("fields named like Object.prototype members are kept and removable (review 2 of #90)", () => {
    const previous = minimalWith({ odd: "constructor: 5\ntoString: x\nhasOwnProperty: true" });
    const t = parsed(previous);
    expect(t).toMatchObject({ constructor: 5, toString: "x", hasOwnProperty: true });
    expect(serialiseTicket(t, previous)).toBe(previous);
    const { constructor: _, ...rest } = t;
    const changed = { ...rest, toString: "y" } as unknown as Ticket;
    const text = serialiseTicket(changed, previous);
    expect(text).not.toContain("constructor");
    expect(text).toContain("toString: y\n");
    expect(parsed(text)).toEqual(changed);
  });

  test("keys that read the same after conversion are reported (review 3 of #90)", () => {
    expect(issues(minimalWith({ odd: '1: a\n"1": b' }))).toEqual([
      expect.objectContaining({ path: "1", line: 9 }),
    ]);
    expect(issues(minimalWith({ odd: 'null: a\n"": b' }))).toEqual([
      expect.objectContaining({ path: "", line: 9 }),
    ]);
    expect(issues(minimalWith({ odd: 'extra:\n  true: a\n  "true": b' }))).toEqual([
      expect.objectContaining({ path: "extra.true", line: 10 }),
    ]);
  });

  test("a __proto__ field is rejected, not dropped (review 2 of #90)", () => {
    expect(issues(minimalWith({ odd: "__proto__: 5" }))).toEqual([
      expect.objectContaining({ path: "__proto__", line: 8 }),
    ]);
    expect(issues(minimalWith({ odd: "extra:\n  __proto__: { a: 1 }" }))).toEqual([
      expect.objectContaining({ path: "__proto__", line: 9 }),
    ]);
  });
});

describe("round trip (property)", () => {
  const RUNS = 500;

  test(`serialise(parse(x)) = x for ${RUNS} generated tickets`, () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const t = ticket(new Random(seed));
      const x = serialiseTicket(t);
      const result = parseTicket(x);
      if (!result.ok) throw new Error(`seed ${seed}: ${JSON.stringify(result.issues)}\n${x}`);
      expect(result.value, `seed ${seed}`).toEqual(t);
      expect(serialiseTicket(result.value), `seed ${seed}`).toBe(x);
      expect(serialiseTicket(result.value, x), `seed ${seed}`).toBe(x);
    }
  });

  test(`a change written over the previous text reads back as the new ticket (${RUNS} runs)`, () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = new Random(seed);
      const before = ticket(r);
      const after = ticket(r);
      const text = serialiseTicket(after, serialiseTicket(before));
      const result = parseTicket(text);
      if (!result.ok) throw new Error(`seed ${seed}: ${JSON.stringify(result.issues)}\n${text}`);
      expect(result.value, `seed ${seed}`).toEqual(after);
    }
  });

  test(`editing a file the engine wrote gives the same text as a fresh write (${RUNS} runs)`, () => {
    const optional = TICKET_FRONT_MATTER_ORDER.fields.filter(
      (f) => !["key", "type", "title", "status", "created", "updated"].includes(f),
    );
    let checked = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = new Random(seed);
      const before = ticket(r);
      const other = ticket(r) as Record<string, unknown>;
      const after: Record<string, unknown> = { ...before };
      for (const field of optional) {
        if (!r.bool(0.4)) continue;
        if (other[field] === undefined) delete after[field];
        else after[field] = other[field];
      }
      for (const field of ["title", "status", "updated", "body"]) {
        if (r.bool(0.3)) after[field] = other[field];
      }
      if (!TicketSchema.safeParse(after).success) continue;
      checked++;
      const fresh = serialiseTicket(after as Ticket);
      expect(serialiseTicket(after as Ticket, serialiseTicket(before)), `seed ${seed}`).toBe(fresh);
    }
    expect(checked).toBeGreaterThan(RUNS / 2);
  });
});
