import { describe, expect, test } from "bun:test";
import { diffLines } from "./diff.ts";

const drawn = (board: string, github: string) =>
  diffLines(board, github).map(({ kind, text }) => `${kind} ${text}`);
const numbers = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1));

describe("the diff of a waiting body", () => {
  test("shows each side's lines", () => {
    expect(drawn("a\nb\nc\n", "a\nB\nc\n")).toEqual(["same a", "board b", "github B", "same c"]);
  });

  test("leaves out what is far from a change, and says how much", () => {
    const board = numbers(20);
    const github = board.map((line) => (line === "10" ? "ten" : line));
    expect(drawn(board.join("\n"), github.join("\n"))).toEqual([
      "gap 7 lines the same",
      "same 8",
      "same 9",
      "board 10",
      "github ten",
      "same 11",
      "same 12",
      "gap 8 lines the same",
    ]);
  });

  test("lines between two changes show once", () => {
    for (const between of [1, 3, 4, 5, 9]) {
      const middle = numbers(between);
      const lines = diffLines(["a", ...middle, "b"].join("\n"), ["A", ...middle, "B"].join("\n"));
      const same = lines.filter((l) => l.kind === "same").map((l) => l.text);
      const left = lines.filter((l) => l.kind === "gap");
      expect(new Set(same).size).toBe(same.length);
      expect(same).toHaveLength(Math.min(between, 4));
      expect(left).toHaveLength(between > 4 ? 1 : 0);
    }
  });

  test("a line put at the top, then a change further down", () => {
    expect(drawn("a\nb\nc\nd", "new\na\nb\nc\nD")).toEqual([
      "github new",
      "same a",
      "same b",
      "same c",
      "board d",
      "github D",
    ]);
  });

  test("an empty side, and a difference of the last newline alone", () => {
    expect(drawn("", "a\n")).toEqual(["github a"]);
    expect(drawn("a\n", "")).toEqual(["board a"]);
    expect(drawn("a\n", "a")).toEqual([]);
  });
});
