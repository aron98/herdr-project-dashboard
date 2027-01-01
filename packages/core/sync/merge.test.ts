import { expect, test } from "bun:test";
import fc from "fast-check";
import { mergeLines } from "./merge.ts";

const merged = (base: string, ours: string, theirs: string) => {
  const result = mergeLines(base, ours, theirs);
  return result.ok ? result.text : "conflict";
};

test("edits of different lines are both kept (§14.5)", () => {
  expect(merged("a\nb\nc\nd\ne", "A\nb\nc\nd\ne", "a\nb\nc\nd\nE")).toBe("A\nb\nc\nd\nE");
  expect(merged("a\nb\nc\nd", "a\nc\nd", "a\nb\nc\nd\nnew")).toBe("a\nc\nd\nnew");
  expect(merged("a\nb\nc", "new\na\nb\nc", "a\nb")).toBe("new\na\nb");
});

test("the same lines changed differently conflict; the same change doesn't", () => {
  expect(merged("a\nb\nc", "a\nX\nc", "a\nY\nc")).toBe("conflict");
  expect(merged("a\nb\nc", "a\nX\nc", "a\nX\nc")).toBe("a\nX\nc");
  expect(merged("a\nb\nc\nd\ne", "a\nX\nc\nd\nO", "a\nX\nc\nd\ne")).toBe("a\nX\nc\nd\nO");
  // A line removed isn't the same change as a line emptied.
  expect(merged("a\nb", "b", "\nb")).toBe("conflict");
  // Changes that touch conflict too, as `git merge-file` has it.
  expect(merged("a\nb\nc", "X\nb\nc", "a\nY\nc")).toBe("conflict");
  expect(merged("a\nb", "a\nb\nours", "a\nb\ntheirs")).toBe("conflict");
});

const text = fc
  .array(fc.constantFrom("a", "b", "c", "d", ""), { maxLength: 8 })
  .map((l) => l.join("\n"));

test("property: one side unchanged gives the other, and sides may be swapped", () => {
  fc.assert(
    fc.property(text, text, text, (base, ours, theirs) => {
      expect(mergeLines(base, ours, base)).toEqual({ ok: true, text: ours });
      expect(mergeLines(base, base, theirs)).toEqual({ ok: true, text: theirs });
      expect(mergeLines(base, ours, ours)).toEqual({ ok: true, text: ours });
      expect(mergeLines(base, ours, theirs)).toEqual(mergeLines(base, theirs, ours));
    }),
  );
});

test("property: changes on either side of a line both keep are merged", () => {
  fc.assert(
    fc.property(text, text, text, text, (head, tail, ours, theirs) => {
      const base = `${head}\nKEEP\n${tail}`;
      expect(mergeLines(base, `${ours}\nKEEP\n${tail}`, `${head}\nKEEP\n${theirs}`)).toEqual({
        ok: true,
        text: `${ours}\nKEEP\n${theirs}`,
      });
    }),
  );
});
