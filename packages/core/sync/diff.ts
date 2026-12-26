/** The two sides of a waiting body as a diff by lines (§3.1, §14.5). Pure, and without zod. */
import { lineChanges } from "./merge.ts";

export interface DiffLine {
  /** On both sides, only on the board's, only on GitHub's, or lines left out. */
  kind: "same" | "board" | "github" | "gap";
  text: string;
}

/** The lines shown around each change. */
const CONTEXT = 2;

/** What differs between the board's text and GitHub's, each change with the lines around it. */
export function diffLines(board: string, github: string): DiffLine[] {
  const from = split(board);
  const result: DiffLine[] = [];
  const add = (kind: DiffLine["kind"], lines: readonly string[]) => {
    for (const text of lines) result.push({ kind, text });
  };
  const gap = (count: number) => {
    if (count > 0)
      result.push({ kind: "gap", text: `${count} line${count === 1 ? "" : "s"} the same` });
  };
  let at = 0;
  let first = true;
  for (const change of lineChanges(from, split(github))) {
    const after = first ? 0 : Math.min(at + CONTEXT, change.start);
    const before = Math.max(after, change.start - CONTEXT);
    add("same", from.slice(at, after));
    gap(before - after);
    add("same", from.slice(before, change.start));
    add("board", from.slice(change.start, change.end));
    add("github", change.lines);
    at = change.end;
    first = false;
  }
  if (result.length === 0) return [];
  const end = Math.min(from.length, at + CONTEXT);
  add("same", from.slice(at, end));
  gap(from.length - end);
  return result;
}

/** A text's lines; the newline at its end starts no line of its own. */
function split(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}
