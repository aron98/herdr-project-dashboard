import { describe, expect, test } from "bun:test";
import { DraftSchema, DraftSubmissionSchema } from "./draft.ts";

const tickets = [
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
        body: "## Acceptance criteria\n- [ ] Shows rows\n",
        children: [
          { ref: "rows", type: "task", title: "Rows", body: "", depends_on: ["DASH-7"] },
          {
            ref: "badge",
            type: "task",
            title: "Badge",
            body: "",
            depends_on: ["rows"],
            checked: false,
          },
        ],
      },
    ],
  },
];

const draft = {
  id: "2026-11-29-pulse",
  project: "dash",
  run: "r_01JDY",
  prompt: "Build the pulse drawer",
  created: "2026-11-29T18:00:00Z",
  tickets,
};

function messages(value: unknown) {
  const result = DraftSubmissionSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((i) => i.message);
}

describe("draft", () => {
  test("accepts a tree of proposed tickets", () => {
    expect(messages({ tickets })).toEqual([]);
    expect(DraftSchema.safeParse(draft).success).toBe(true);
  });

  test("rejects an empty draft and a missing field", () => {
    expect(DraftSubmissionSchema.safeParse({ tickets: [] }).success).toBe(false);
    expect(DraftSchema.safeParse({ ...draft, run: undefined }).success).toBe(false);
  });

  test("rejects duplicate refs", () => {
    const dup = [...tickets, { ref: "rows", type: "task", title: "Again", body: "" }];
    expect(messages({ tickets: dup })).toEqual(["duplicate ref rows"]);
  });

  test("children follow the parent-type rule", () => {
    const bad = [
      {
        ref: "a",
        type: "story",
        title: "A",
        body: "",
        children: [{ ref: "b", type: "story", title: "B", body: "" }],
      },
    ];
    expect(messages({ tickets: bad })).toEqual(["a story can't be under a story"]);
  });

  test("dependencies name a ref in the draft or an existing ticket", () => {
    const bad = [{ ref: "a", type: "task", title: "A", body: "", depends_on: ["ghost", "a"] }];
    expect(messages({ tickets: bad })).toEqual([
      "unknown ref ghost",
      "a ticket can't depend on itself",
    ]);
  });

  test("rejects deep invalid children", () => {
    const bad = [
      {
        ref: "a",
        type: "epic",
        title: "A",
        body: "",
        children: [{ ref: "b", type: "story", title: "", body: "" }],
      },
    ];
    expect(DraftSubmissionSchema.safeParse({ tickets: bad }).success).toBe(false);
  });

  test("a ticket asks for sets with a reason each, each set once (§9.1, §7.12)", () => {
    const ask = (permissions: unknown) => [
      { ref: "a", type: "task", title: "A", body: "", permissions },
    ];
    expect(messages({ tickets: ask([{ set: "mail", reason: "send the report" }]) })).toEqual([]);
    expect(messages({ tickets: ask([{ set: "mail" }]) })).not.toEqual([]);
    expect(messages({ tickets: ask(["mail"]) })).not.toEqual([]);
    // Who asked is the run: a draft can't say otherwise.
    expect(messages({ tickets: ask([{ set: "mail", reason: "x", by: "human" }]) })).not.toEqual([]);
    expect(
      messages({
        tickets: ask([
          { set: "mail", reason: "x" },
          { set: "mail", reason: "y" },
        ]),
      }),
    ).not.toEqual([]);
  });
});
