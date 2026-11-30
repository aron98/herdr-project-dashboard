import { describe, expect, test } from "bun:test";
import { extractAcceptanceCriteria } from "./acceptance-criteria.ts";

describe("extractAcceptanceCriteria", () => {
  test("reads the checklist of the spec's example", () => {
    const body = `
## Description

The pulse drawer shows one row per project…

## Acceptance criteria

- [ ] One row per project with progress, ⚑, ●, ⛔
- [ ] Rows update within 2 s of a change
`;
    expect(extractAcceptanceCriteria(body)).toEqual([
      { text: "One row per project with progress, ⚑, ●, ⛔", checked: false },
      { text: "Rows update within 2 s of a change", checked: false },
    ]);
  });

  test("returns null without the section, [] for a section without a checklist", () => {
    expect(extractAcceptanceCriteria("## Description\n\n- [ ] Not a criterion\n")).toBeNull();
    expect(extractAcceptanceCriteria("")).toBeNull();
    expect(extractAcceptanceCriteria("## Acceptance criteria\n\nTo be written.\n")).toEqual([]);
  });

  test("reads checked items and every list marker", () => {
    const body = "## Acceptance criteria\n- [x] a\n* [X] b\n+ [ ] c\n";
    expect(extractAcceptanceCriteria(body)).toEqual([
      { text: "a", checked: true },
      { text: "b", checked: true },
      { text: "c", checked: false },
    ]);
  });

  test("stops at the next heading of level 1 or 2, not at a subheading", () => {
    const body = `## Acceptance criteria
- [ ] a
### Performance
- [ ] b
## Notes
- [ ] not a criterion
`;
    expect(extractAcceptanceCriteria(body)?.map((c) => c.text)).toEqual(["a", "b"]);
  });

  test("ignores plain list items, empty items and other text", () => {
    const body = "## Acceptance criteria\nIntro.\n- plain item\n- [ ]\n- [ ] real\n";
    expect(extractAcceptanceCriteria(body)?.map((c) => c.text)).toEqual(["real"]);
  });

  test("joins indented continuation lines and keeps nested items", () => {
    const body = `## Acceptance criteria
- [ ] Rows update
  within 2 s
  - [x] nested
not a continuation
`;
    expect(extractAcceptanceCriteria(body)).toEqual([
      { text: "Rows update within 2 s", checked: false },
      { text: "nested", checked: true },
    ]);
  });

  test("ignores headings and items inside fenced code", () => {
    const body = `## Description
\`\`\`md
## Acceptance criteria
- [ ] fake
\`\`\`
## Acceptance criteria
- [ ] real
~~~
## Not the end
- [ ] fake
~~~
- [ ] also real
`;
    expect(extractAcceptanceCriteria(body)?.map((c) => c.text)).toEqual(["real", "also real"]);
  });

  test("accepts any case, closing hashes and CRLF", () => {
    expect(extractAcceptanceCriteria("## Acceptance Criteria ##\r\n- [ ] a\r\n")).toEqual([
      { text: "a", checked: false },
    ]);
  });

  test("a level-3 heading of the same name is not the section", () => {
    expect(extractAcceptanceCriteria("### Acceptance criteria\n- [ ] a\n")).toBeNull();
  });
});
