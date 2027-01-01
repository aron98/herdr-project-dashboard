import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { findCycle, findCycleThrough, type GraphTicket } from "../graph/index.ts";
import type { DraftTicket } from "../model/draft.ts";
import {
  acceptedDraftTickets,
  checkDraft,
  draftPermissionSets,
  draftTickets,
  draftTicketsInOrder,
  newChatDraftId,
  newDraftId,
  withDraftPermissions,
} from "./index.ts";

const AT = "2026-12-01T12:00:00Z";

const tree: DraftTicket[] = [
  {
    ref: "pulse",
    type: "epic",
    title: "Pulse",
    body: "",
    children: [
      {
        ref: "drawer",
        type: "story",
        title: "Drawer",
        body: "## Acceptance criteria\n\n- [ ] Shows rows\n",
        labels: ["ui"],
        priority: 2,
        children: [
          { ref: "rows", type: "task", title: "Rows", body: "", depends_on: ["DASH-7"] },
          { ref: "badge", type: "task", title: "Badge", body: "", depends_on: ["rows"] },
        ],
      },
    ],
  },
];

function accepted(roots: DraftTicket[]) {
  const result = acceptedDraftTickets(roots);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.value;
}

describe("acceptedDraftTickets (§9.1)", () => {
  test("keeps the tree's structure, parents first", () => {
    expect(
      accepted(tree).map((t) => [t.ref, t.parent, t.depends_on, t.labels ?? null, t.priority]),
    ).toEqual([
      ["pulse", null, [], null, undefined],
      ["drawer", "pulse", [], ["ui"], 2],
      ["rows", "drawer", ["DASH-7"], null, undefined],
      ["badge", "drawer", ["rows"], null, undefined],
    ]);
  });

  test("an unchecked parent leaves its children under the nearest checked ancestor", () => {
    const roots = structuredClone(tree);
    (roots[0]?.children?.[0] as DraftTicket).checked = false;
    expect(accepted(roots).map((t) => [t.ref, t.parent])).toEqual([
      ["pulse", null],
      ["rows", "pulse"],
      ["badge", "pulse"],
    ]);
    // Without the epic, too, the tasks have no parent.
    (roots[0] as DraftTicket).checked = false;
    expect(accepted(roots).map((t) => [t.ref, t.parent])).toEqual([
      ["rows", null],
      ["badge", null],
    ]);
  });

  test("a dependency on an unchecked ticket becomes that ticket's dependencies", () => {
    const roots: DraftTicket[] = [
      { ref: "a", type: "task", title: "A", body: "", depends_on: ["DASH-1"] },
      { ref: "b", type: "task", title: "B", body: "", depends_on: ["a"], checked: false },
      { ref: "c", type: "task", title: "C", body: "", depends_on: ["b"], checked: false },
      { ref: "d", type: "task", title: "D", body: "", depends_on: ["c", "a"] },
    ];
    expect(accepted(roots).map((t) => [t.ref, t.depends_on])).toEqual([
      ["a", ["DASH-1"]],
      ["d", ["a"]],
    ]);
  });

  test("nothing checked is refused", () => {
    const result = acceptedDraftTickets([
      { ref: "a", type: "task", title: "A", body: "", checked: false },
    ]);
    expect(result).toEqual({
      ok: false,
      problems: [{ field: "tickets", message: "no ticket is checked" }],
    });
  });
});

describe("checkDraft", () => {
  test("a known key and an acyclic tree pass", () => {
    expect(checkDraft(tree, [{ key: "DASH-7" }])).toEqual([]);
  });

  test("an unknown key and a cycle are problems", () => {
    const roots: DraftTicket[] = [
      { ref: "a", type: "task", title: "A", body: "", depends_on: ["c", "DASH-9"] },
      { ref: "b", type: "task", title: "B", body: "", depends_on: ["a"], checked: false },
      { ref: "c", type: "task", title: "C", body: "", depends_on: ["b"] },
    ];
    const problems = checkDraft(roots, [{ key: "DASH-1" }]);
    expect(problems.map((p) => p.message)).toEqual([
      "no ticket DASH-9 in the project",
      "the dependencies have a cycle: a → c → b → a",
    ]);
  });
});

describe("draftTickets", () => {
  test("refs become keys; the tickets start in the given state", () => {
    const result = draftTickets(accepted(tree), {
      keys: ["DASH-8", "DASH-9", "DASH-10", "DASH-11"],
      status: "todo",
      at: AT,
      askedBy: "agent:run-1",
      existing: [{ key: "DASH-7" }],
    });
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    expect(
      result.value.map((t) => [t.key, t.type, t.status, t.parent ?? null, t.depends_on ?? []]),
    ).toEqual([
      ["DASH-8", "epic", "todo", null, []],
      ["DASH-9", "story", "todo", "DASH-8", []],
      ["DASH-10", "task", "todo", "DASH-9", ["DASH-7"]],
      ["DASH-11", "task", "todo", "DASH-9", ["DASH-10"]],
    ]);
    expect(result.value[1]).toMatchObject({
      labels: ["ui"],
      priority: 2,
      body: "## Acceptance criteria\n\n- [ ] Shows rows\n",
      created: AT,
      updated: AT,
    });
  });

  test("a dependency on a key the project doesn't have is refused", () => {
    const result = draftTickets(accepted(tree), {
      keys: ["DASH-8", "DASH-9", "DASH-10", "DASH-11"],
      status: "todo",
      at: AT,
      askedBy: "agent:run-1",
      existing: [],
    });
    expect(result).toMatchObject({
      ok: false,
      problems: [{ field: "rows.depends_on", message: "no ticket DASH-7 in the project" }],
    });
  });

  test("a cycle through an existing ticket that already names a new key is refused", () => {
    // DASH-7 (made by hand) depends on DASH-10, the key `rows` gets, and
    // `rows` depends on DASH-7: accepting would close the cycle.
    const result = draftTickets(accepted(tree), {
      keys: ["DASH-8", "DASH-9", "DASH-10", "DASH-11"],
      status: "todo",
      at: AT,
      askedBy: "agent:run-1",
      existing: [{ key: "DASH-7", depends_on: ["DASH-10"] }],
    });
    expect(result).toEqual({
      ok: false,
      problems: [
        {
          field: "depends_on",
          message: "the dependencies would have a cycle: DASH-10 → DASH-7 → DASH-10",
        },
      ],
    });
  });

  test("a cycle the project already has doesn't refuse a draft that isn't on it", () => {
    // DASH-1 and DASH-2 depend on each other (a hand edit); `rows` depends
    // on DASH-1, so it waits on the cycle but isn't on it.
    const existing: GraphTicket[] = [
      { key: "DASH-1", depends_on: ["DASH-2"] },
      { key: "DASH-2", depends_on: ["DASH-1"] },
      { key: "DASH-7" },
    ];
    const keys = ["DASH-8", "DASH-9", "DASH-10", "DASH-11"];
    const result = draftTickets(accepted(tree), {
      keys,
      status: "todo",
      at: AT,
      askedBy: "agent:run-1",
      existing,
    });
    expect(result.ok).toBe(true);
    // A cycle the draft closes is still refused, and named from the new key.
    const closing = draftTickets(accepted(tree), {
      keys,
      status: "todo",
      at: AT,
      askedBy: "agent:run-1",
      existing: [...existing.slice(0, 2), { key: "DASH-7", depends_on: ["DASH-10"] }],
    });
    expect(closing).toMatchObject({
      ok: false,
      problems: [{ message: "the dependencies would have a cycle: DASH-10 → DASH-7 → DASH-10" }],
    });
  });

  test("a cycle among the draft's own tickets is refused", () => {
    const roots: DraftTicket[] = [
      { ref: "a", type: "task", title: "A", body: "", depends_on: ["b"] },
      { ref: "b", type: "task", title: "B", body: "", depends_on: ["a"] },
    ];
    const result = draftTickets(accepted(roots), {
      keys: ["X-1", "X-2"],
      status: "todo",
      at: AT,
      askedBy: "agent:run-1",
      existing: [],
    });
    expect(result.ok).toBe(false);
  });

  test("an invalid ticket names its ref", () => {
    const roots: DraftTicket[] = [
      { ref: "a", type: "task", title: "A", body: "", labels: ["ui", "ui"] },
    ];
    const result = draftTickets(accepted(roots), {
      keys: ["X-1"],
      status: "todo",
      at: AT,
      askedBy: "agent:run-1",
      existing: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems[0]?.field).toStartWith("a.labels");
  });
});

/** Random drafts and projects for the property below. */
const arbitraryCase = fc
  .record({
    existing: fc.integer({ min: 0, max: 5 }),
    size: fc.integer({ min: 1, max: 8 }),
  })
  .chain(({ existing, size }) => {
    const refs = Array.from({ length: size }, (_, i) => `t${i}`);
    // Existing tickets may name any key, also the ones the new tickets get.
    const keys = Array.from({ length: existing + size }, (_, i) => `X-${i + 1}`);
    return fc.record({
      existing: fc.tuple(
        ...Array.from({ length: existing }, (_, i) =>
          fc
            .subarray(keys, { maxLength: Math.min(3, keys.length) })
            .map((deps): GraphTicket => ({ key: `X-${i + 1}`, depends_on: deps })),
        ),
      ),
      tickets: fc.tuple(
        ...refs.map((ref) =>
          fc.record({
            ref: fc.constant(ref),
            deps: fc.subarray([...refs, ...keys.slice(0, existing)], {
              maxLength: Math.min(3, size),
            }),
            checked: fc.boolean(),
            nested: fc.boolean(),
          }),
        ),
      ),
    });
  });

describe("accepting a draft never creates a dependency cycle", () => {
  test("property: an accepted draft leaves the project's dependencies acyclic", () => {
    fc.assert(
      fc.property(arbitraryCase, ({ existing, tickets }) => {
        // Tasks, each nested under the previous one's story when `nested`.
        const roots: DraftTicket[] = [];
        let story: DraftTicket | undefined;
        for (const t of tickets) {
          const ticket: DraftTicket = {
            ref: t.ref,
            type: t.nested ? "story" : "task",
            title: t.ref,
            body: "",
            depends_on: t.deps.filter((d) => d !== t.ref),
            checked: t.checked,
          };
          if (!t.nested && story) story.children = [...(story.children ?? []), ticket];
          else roots.push(ticket);
          if (t.nested) story = ticket;
        }
        const chosen = acceptedDraftTickets(roots);
        if (!chosen.ok) return;
        const keys = chosen.value.map((_, i) => `X-${existing.length + i + 1}`);
        const result = draftTickets(chosen.value, {
          keys,
          status: "todo",
          at: AT,
          askedBy: "agent:run-1",
          existing,
        });
        const before = findCycle(existing);
        if (result.ok) {
          // Whatever cycle there is was there before; none goes through a new ticket.
          const after = findCycle([...existing, ...result.value]);
          expect(after === null || before !== null).toBe(true);
          if (before === null) expect(after).toBeNull();
          expect(findCycleThrough([...existing, ...result.value], keys)).toBeNull();
          // Every new ticket's parent and dependencies are known keys.
          const known = new Set([...existing.map((e) => e.key), ...keys]);
          for (const t of result.value) {
            for (const dep of t.depends_on ?? []) expect(known.has(dep)).toBe(true);
            if (t.parent) expect(keys).toContain(t.parent);
          }
        } else {
          // Refused only for a cycle the new tickets would close, also in a
          // project that already has one elsewhere: it starts at a new key.
          const message = result.problems[0]?.message ?? "";
          expect(message).toContain("cycle");
          const first = message.slice(message.indexOf(": ") + 2).split(" → ")[0] as string;
          expect(keys).toContain(first);
        }
      }),
      { numRuns: 500 },
    );
  });

  test("property: an acyclic draft over a project without cycles is accepted", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 8 }), fc.array(fc.boolean()), (size, checks) => {
        // Each ticket depends only on earlier ones: no cycle.
        const roots: DraftTicket[] = Array.from({ length: size }, (_, i) => ({
          ref: `t${i}`,
          type: "task",
          title: `T${i}`,
          body: "",
          depends_on: i > 0 ? [`t${i - 1}`] : [],
          checked: checks[i] ?? true,
        }));
        expect(checkDraft(roots, [])).toEqual([]);
        const chosen = acceptedDraftTickets(roots);
        if (!chosen.ok) return;
        const keys = chosen.value.map((_, i) => `X-${i + 1}`);
        const result = draftTickets(chosen.value, {
          keys,
          status: "todo",
          at: AT,
          askedBy: "agent:run-1",
          existing: [],
        });
        expect(result.ok).toBe(true);
        // The chain holds through unchecked tickets.
        if (result.ok) {
          for (const [i, t] of result.value.entries()) {
            expect(t.depends_on ?? []).toEqual(i === 0 ? [] : [keys[i - 1] as string]);
          }
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("a draft's permission sets (§9.1, §7.12)", () => {
  const asking: DraftTicket[] = [
    {
      ref: "report",
      type: "story",
      title: "Report",
      body: "",
      permissions: [{ set: "mail", reason: "send the report" }],
      children: [
        {
          ref: "fetch",
          type: "task",
          title: "Fetch",
          body: "",
          permissions: [
            { set: "registries", reason: "install the client" },
            { set: "mail", reason: "test the sending" },
          ],
        },
      ],
    },
  ];

  test("the tickets Accept creates ask for them, as the run that drafted them", () => {
    const result = draftTickets(accepted(asking), {
      keys: ["DASH-8", "DASH-9"],
      status: "todo",
      at: AT,
      askedBy: "agent:run-1",
      existing: [],
    });
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    expect(result.value.map((t) => t.permissions)).toEqual([
      [{ set: "mail", by: "agent:run-1", reason: "send the report" }],
      [
        { set: "registries", by: "agent:run-1", reason: "install the client" },
        { set: "mail", by: "agent:run-1", reason: "test the sending" },
      ],
    ]);
    expect(draftPermissionSets(asking)).toEqual(["mail", "registries"]);
  });

  test("an edit may drop a set, can't reword its reason, and can't add one", () => {
    const edited = structuredClone(asking);
    const story = edited[0] as DraftTicket;
    const task = story.children?.[0] as DraftTicket;
    task.permissions = [{ set: "mail", reason: "test the sending" }];
    const kept = withDraftPermissions(asking, edited);
    if (!kept.ok) throw new Error(JSON.stringify(kept.problems));
    expect(draftTicketsInOrder(kept.value).map(({ ticket }) => ticket.permissions)).toEqual([
      [{ set: "mail", reason: "send the report" }],
      [{ set: "mail", reason: "test the sending" }],
    ]);
    story.permissions = [{ set: "mail", reason: "changed by the person" }];
    const reworded = withDraftPermissions(asking, edited);
    expect(reworded.ok).toBe(false);
    if (!reworded.ok) {
      expect(reworded.problems).toEqual([
        {
          field: `${story.ref}.permissions`,
          message:
            'the draft asks for mail because "send the report": an edit may drop it but not reword its reason',
        },
      ]);
    }
    task.permissions = [{ set: "secrets", reason: "x" }];
    story.permissions = [];
    const added = withDraftPermissions(asking, edited);
    expect(added.ok).toBe(false);
    if (!added.ok) {
      expect(added.problems).toEqual([
        {
          field: "fetch.permissions",
          message:
            "the draft doesn't ask for secrets here: ask for it on the ticket once it exists",
        },
      ]);
    }
  });
});

describe("newDraftId", () => {
  const at = new Date("2026-11-29T18:00:00Z");
  test("the date and the prompt's first words", () => {
    expect(newDraftId("Build the Pulse drawer, with badges!", at, () => false)).toBe(
      "2026-11-29-build-the-pulse-drawer",
    );
    expect(newDraftId("  …  ", at, () => false)).toBe("2026-11-29-plan");
  });

  test("a taken id gets a number", () => {
    const taken = new Set(["2026-11-29-pulse", "2026-11-29-pulse-2"]);
    expect(newDraftId("pulse", at, (id) => taken.has(id))).toBe("2026-11-29-pulse-3");
  });
});

test("newChatDraftId: the date, chat, and the title's first words", () => {
  const at = new Date("2026-11-29T18:00:00Z");
  expect(newChatDraftId("Split the importer", at, () => false)).toBe(
    "2026-11-29-chat-split-the-importer",
  );
  expect(newChatDraftId("…", at, () => false)).toBe("2026-11-29-chat");
  expect(newChatDraftId("…", at, (id) => id === "2026-11-29-chat")).toBe("2026-11-29-chat-2");
});

test("draftTicketsInOrder walks parents before children", () => {
  expect(draftTicketsInOrder(tree).map(({ ticket, parent }) => [ticket.ref, parent?.ref])).toEqual([
    ["pulse", undefined],
    ["drawer", "pulse"],
    ["rows", "drawer"],
    ["badge", "drawer"],
  ]);
});
