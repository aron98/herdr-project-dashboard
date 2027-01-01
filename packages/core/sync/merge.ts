/**
 * A three-way merge by lines (§14.5), as `git merge-file` does: changes to
 * different lines are both kept; changes that overlap or touch, unless they
 * are the same, conflict. Pure.
 */

export type MergeResult = { ok: true; text: string } | { ok: false };

/** Beyond this many line pairs, the part that differs counts as one change. */
const MAX_CELLS = 4_000_000;

/** `base[start, end)` became `lines`. */
export interface LineChange {
  start: number;
  end: number;
  lines: string[];
}

export function mergeLines(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs || theirs === base) return { ok: true, text: ours };
  if (ours === base) return { ok: true, text: theirs };
  const lines = splitLines(base);
  const a = lineChanges(lines, splitLines(ours));
  const b = lineChanges(lines, splitLines(theirs));
  const merged: string[] = [];
  let at = 0;
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    let take: LineChange;
    if (x && y && x.start <= y.end && y.start <= x.end) {
      if (x.start !== y.start || x.end !== y.end || !sameLines(x.lines, y.lines)) {
        return { ok: false };
      }
      take = x;
      i++;
      j++;
    } else if (y === undefined || (x !== undefined && x.start < y.start)) {
      take = x as LineChange;
      i++;
    } else {
      take = y;
      j++;
    }
    merged.push(...lines.slice(at, take.start), ...take.lines);
    at = take.end;
  }
  merged.push(...lines.slice(at));
  return { ok: true, text: merged.join("\n") };
}

/** Not by joining them: a line removed isn't the same as a line emptied. */
function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

function splitLines(text: string): string[] {
  return text.split("\n");
}

/** The changed blocks between two texts, in order, from a longest common subsequence. */
export function lineChanges(from: readonly string[], to: readonly string[]): LineChange[] {
  let head = 0;
  while (head < from.length && head < to.length && from[head] === to[head]) head++;
  let tail = 0;
  while (
    tail < from.length - head &&
    tail < to.length - head &&
    from[from.length - 1 - tail] === to[to.length - 1 - tail]
  ) {
    tail++;
  }
  const n = from.length - head - tail;
  const m = to.length - head - tail;
  if (n === 0 && m === 0) return [];
  const whole = { start: head, end: head + n, lines: to.slice(head, head + m) };
  if (n === 0 || m === 0 || n * m > MAX_CELLS) return [whole];
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        from[head + i] === to[head + j]
          ? (lcs[(i + 1) * width + j + 1] as number) + 1
          : Math.max(lcs[(i + 1) * width + j] as number, lcs[i * width + j + 1] as number);
    }
  }
  const found: LineChange[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && from[head + i] === to[head + j]) {
      i++;
      j++;
      continue;
    }
    const start = i;
    const first = j;
    while (i < n || j < m) {
      if (i < n && j < m && from[head + i] === to[head + j]) break;
      const down = i < n ? (lcs[(i + 1) * width + j] as number) : -1;
      const right = j < m ? (lcs[i * width + j + 1] as number) : -1;
      if (down >= right) i++;
      else j++;
    }
    found.push({ start: head + start, end: head + i, lines: to.slice(head + first, head + j) });
  }
  return found;
}
