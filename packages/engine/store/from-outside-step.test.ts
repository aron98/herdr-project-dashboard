import { expect, test } from "bun:test";
import { markImported } from "./from-outside-step.ts";

const EXTERNAL = "external: { adapter: github, repo: octo/dash, number: 1 }";
const file = (lines: string[], eol = "\n") => ["---", ...lines, "---", "Body", ""].join(eol);

test("a ticket with an issue is marked, however its file is written", () => {
  expect(markImported(file(["key: D-1", EXTERNAL, "x: 1"]))).toBe(
    file(["key: D-1", "from_outside: unknown", EXTERNAL, "x: 1"]),
  );
  const block = ["key: D-1", "external:", "  adapter: github", "  number: 1"];
  expect(markImported(file(block))).toBe(
    file(["key: D-1", "from_outside: unknown", ...block.slice(1)]),
  );
  expect(markImported(`\uFEFF${file([EXTERNAL], "\r\n")}`)).toBe(
    `\uFEFF${file(["from_outside: unknown", EXTERNAL], "\r\n")}`,
  );
  // One that doesn't load yet, for a mistake the person may fix.
  expect(markImported(file(["key: [", EXTERNAL]))).toContain("from_outside: unknown");
});

test("any other ticket stays as it is", () => {
  for (const text of [
    file(["key: D-1"]),
    file(["key: D-1", "external: null", "x: 1"]),
    file(["key: D-1", "external: ~"]),
    file(["key: D-1", "external:", "x: 1"]),
    file(["key: D-1", "external: # none", "x: 1"]),
    file(["from_outside: accepted", EXTERNAL]),
    `${file(["key: D-1"])}\n---\n${EXTERNAL}\n---\n`,
    `No front matter\n---\n${EXTERNAL}\n---\n`,
  ]) {
    expect(markImported(text)).toBe(text);
  }
});
