/**
 * Markdown for the web board (§3.4): ticket bodies, review findings,
 * decision comments and draft tickets. It parses the common subset
 * (headings, paragraphs, lists with task boxes, quotes, fenced code, rules;
 * code spans, strong, emphasis, strike-through and links) into a tree that
 * `markdown-view.tsx` draws as elements. Raw HTML is never rendered: it
 * stays text, as `TextView.markdown(…).raw_html(false)` does in the mods,
 * and a link is kept only for a safe address (`http:`, `https:`, `mailto:`
 * or one on this page's own site).
 *
 * Bodies come from agents, so the parser is bounded: it reads at most
 * {@link MAX_SOURCE} characters as markdown (the rest is shown as plain
 * text), and nests quotes, lists and inline spans at most {@link MAX_DEPTH}
 * deep (deeper ones are shown as plain text). Its work grows linearly with
 * the text, whatever its shape, by construction:
 * - It uses no regular expressions. Every scan is a hand-written loop that
 *   moves forward and tests one character at a time, so nothing backtracks.
 * - Each run of delimiters, run of backticks and bracket is read once, and
 *   what a failed scan found is kept, so no scan reads the rest of the text
 *   again for the same question (see {@link Scans}).
 * - Every scan adds the characters it reads to a counter, a scan that gives
 *   up included, so tests can check the bound ({@link markdownWork}).
 */

/** The most characters read as markdown; the rest of a body is plain text. */
export const MAX_SOURCE = 100_000;

/** How deep quotes, lists and inline spans nest before the rest is plain text. */
export const MAX_DEPTH = 16;

export type Inline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong" | "em" | "del"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] };

export interface ListItem {
  /** `true` or `false` for a task item (`- [x]`, `- [ ]`), else `null`. */
  task: boolean | null;
  blocks: Block[];
}

export type Block =
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  /** Text as it was written, line breaks kept: what is too long or too deep to parse. */
  | { type: "plain"; text: string }
  | { type: "code"; lang: string; text: string }
  | { type: "quote"; blocks: Block[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { type: "rule" };

/**
 * The work the parser has done: characters read, scanned and copied, and
 * turns of its loops. Every scan adds what it read, whether it found what it
 * looked for or not. Tests read it ({@link markdownWork}) to check that the
 * work grows linearly with the text, whatever its shape.
 */
let work = 0;

/** How much work parsing `source` takes, in the parser's own steps (for tests). */
export function markdownWork(source: string): number {
  work = 0;
  parseMarkdown(source);
  return work;
}

/** Whether `ch` is white space, as `\s` in a regular expression. */
function isSpace(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const c = ch.charCodeAt(0);
  return (
    c === 0x20 ||
    (c >= 0x09 && c <= 0x0d) ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

/** Whether `ch` is a word character, as `\w`: a letter, digit or `_`. */
function isWord(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const c = ch.charCodeAt(0);
  return (
    (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f
  );
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

/** Where the white space from `from` on ends. */
function skipSpaces(text: string, from: number): number {
  let i = from;
  while (i < text.length && isSpace(text[i])) i++;
  work += i - from + 1;
  return i;
}

/** Up to three leading spaces, as a block marker may have: where they end. */
function markerIndent(line: string): number {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  work += i + 1;
  return i;
}

/** Whether a line is empty or white space only. */
function isBlank(line: string): boolean {
  return skipSpaces(line, 0) === line.length;
}

/** A line without the white space around it. */
function trimmed(line: string): string {
  work += line.length;
  return line.trim();
}

/** A fence line (```` ```ts ```` or `~~~`): its marker and the language after it. */
function fenceOf(line: string): { marker: string; lang: string } | null {
  const i = markerIndent(line);
  const c = line[i];
  if (c !== "`" && c !== "~") return null;
  let k = i;
  while (line[k] === c) k++;
  work += k - i;
  if (k - i < 3) return null;
  const from = skipSpaces(line, k);
  let end = from;
  while (end < line.length && line[end] !== "`" && !isSpace(line[end])) end++;
  work += end - from;
  return { marker: line.slice(i, k), lang: line.slice(from, end) };
}

/** Whether a line closes a fence opened with `marker`. */
function closesFence(line: string, marker: string): boolean {
  const at = skipSpaces(line, 0);
  work += Math.min(marker.length, line.length - at);
  return line.startsWith(marker, at);
}

/** For a quote line (`> text`), where its text starts; else -1. */
function quoteOf(line: string): number {
  const i = markerIndent(line);
  if (line[i] !== ">") return -1;
  return isSpace(line[i + 1]) ? i + 2 : i + 1;
}

/**
 * After a list marker ending at `at`: where the item's text starts (past the
 * white space), or -1 when neither white space nor the line's end follows.
 */
function afterMarker(line: string, at: number): number {
  if (at === line.length) return at;
  if (!isSpace(line[at])) return -1;
  return skipSpaces(line, at);
}

/** A task box (`[ ]`, `[x]`) at the start of an item: whether it's ticked, and its length. */
function taskOf(text: string): { done: boolean; length: number } | null {
  work += 4;
  const box = text[1];
  if (text[0] !== "[" || (box !== " " && box !== "x" && box !== "X") || text[2] !== "]") {
    return null;
  }
  const end = afterMarker(text, 3);
  return end === -1 ? null : { done: box !== " ", length: end };
}

/** Parses markdown into blocks. */
export function parseMarkdown(source: string): Block[] {
  work += source.length;
  const text = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let head = text;
  let rest = "";
  if (text.length > MAX_SOURCE) {
    // Cut at a line break, so the markdown part ends with a whole line.
    const cut = text.lastIndexOf("\n", MAX_SOURCE);
    const at = cut > 0 ? cut : MAX_SOURCE;
    head = text.slice(0, at);
    rest = text.slice(at).trim();
  }
  work += 2 * head.length;
  const blocks = parseBlocks(head.replaceAll("\t", "    ").split("\n"), 0);
  if (rest !== "") blocks.push(plain(rest));
  return blocks;
}

/** Plain text, for what is too long or too deep to parse. */
function plain(text: string): Block {
  return { type: "plain", text };
}

function parseBlocks(lines: readonly string[], depth: number): Block[] {
  if (depth >= MAX_DEPTH) {
    const text = trimmed(lines.join("\n"));
    return text === "" ? [] : [plain(text)];
  }
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    work++;
    const line = lines[i] as string;
    if (isBlank(line)) {
      i++;
      continue;
    }
    const fence = fenceOf(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !closesFence(lines[i] as string, fence.marker)) {
        body.push(lines[i] as string);
        i++;
      }
      i++; // the closing fence, if any
      const text = body.join("\n");
      work += text.length;
      blocks.push({ type: "code", lang: fence.lang, text });
      continue;
    }
    const heading = headingOf(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading.level, children: parseInline(heading.text) });
      i++;
      continue;
    }
    if (isRule(line)) {
      blocks.push({ type: "rule" });
      i++;
      continue;
    }
    if (quoteOf(line) !== -1) {
      const body: string[] = [];
      for (
        let at = quoteOf(line);
        at !== -1;
        at = i < lines.length ? quoteOf(lines[i] as string) : -1
      ) {
        const quoted = lines[i] as string;
        work += quoted.length - at;
        body.push(quoted.slice(at));
        i++;
      }
      blocks.push({ type: "quote", blocks: parseBlocks(body, depth + 1) });
      continue;
    }
    if (listMarker(line) !== null) {
      i = parseList(lines, i, blocks, depth);
      continue;
    }
    const text: string[] = [];
    while (i < lines.length && !startsBlock(lines[i] as string)) {
      text.push(trimmed(lines[i] as string));
      i++;
    }
    blocks.push({ type: "paragraph", children: parseInline(text.join("\n")) });
  }
  return blocks;
}

/**
 * A heading line (`## Title ##`): its level and its text, without the
 * closing `#`s.
 */
function headingOf(line: string): { level: number; text: string } | null {
  const i = markerIndent(line);
  let k = i;
  while (k < line.length && k - i < 7 && line[k] === "#") k++;
  work += k - i + 1;
  const level = k - i;
  if (level === 0 || level > 6) return null;
  if (k < line.length && !isSpace(line[k])) return null;
  const text = trimmed(line.slice(k));
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  work += text.length;
  return { level, text: text.slice(0, end).trimEnd() };
}

/**
 * Whether a line is a rule: three or more of one of `-`, `*` or `_`, with
 * nothing else but spaces.
 */
function isRule(line: string): boolean {
  let i = markerIndent(line);
  const c = line[i];
  if (c !== "-" && c !== "*" && c !== "_") return false;
  let count = 0;
  for (; i < line.length; i++) {
    const ch = line[i] as string;
    if (ch === c) count++;
    else if (!isSpace(ch)) break;
  }
  work += i;
  return i === line.length && count >= 3;
}

/** Whether a line ends a paragraph: blank, or the start of another block. */
function startsBlock(line: string): boolean {
  return (
    isBlank(line) ||
    fenceOf(line) !== null ||
    headingOf(line) !== null ||
    isRule(line) ||
    quoteOf(line) !== -1 ||
    listMarker(line) !== null
  );
}

interface Marker {
  ordered: boolean;
  start: number;
  /** The column the item's content starts at. */
  indent: number;
  /** The bullet or the delimiter, so a list ends where another kind starts. */
  kind: string;
}

/** A list item's marker (`- `, `* `, `+ `, `1. `, `1) `) at the start of a line. */
function listMarker(line: string): Marker | null {
  const i = markerIndent(line);
  const c = line[i] as string;
  if (c === "-" || c === "*" || c === "+") {
    const indent = afterMarker(line, i + 1);
    return indent === -1 ? null : { ordered: false, start: 1, indent, kind: c };
  }
  let k = i;
  while (k - i < 10 && isDigit(line[k])) k++;
  work += k - i + 1;
  const kind = line[k] as string;
  if (k === i || k - i > 9 || (kind !== "." && kind !== ")")) return null;
  const indent = afterMarker(line, k + 1);
  if (indent === -1) return null;
  return { ordered: true, start: Number(line.slice(i, k)), indent, kind };
}

/** Parses the list starting at `start`; returns the line after it. */
function parseList(
  lines: readonly string[],
  start: number,
  blocks: Block[],
  depth: number,
): number {
  const first = listMarker(lines[start] as string) as Marker;
  const items: ListItem[] = [];
  let i = start;
  while (i < lines.length) {
    const marker = listMarker(lines[i] as string);
    if (marker === null || marker.kind !== first.kind) break;
    work += (lines[i] as string).length;
    const body = [(lines[i] as string).slice(marker.indent)];
    i++;
    // The item goes on over indented lines and blank lines followed by one.
    while (i < lines.length) {
      work++;
      const line = lines[i] as string;
      if (isBlank(line)) {
        const next = lines[i + 1];
        if (next !== undefined && indentOf(next) >= marker.indent && !isBlank(next)) {
          body.push("");
          i++;
          continue;
        }
        break;
      }
      if (indentOf(line) >= marker.indent) {
        work += line.length;
        body.push(line.slice(marker.indent));
        i++;
        continue;
      }
      // A lazy continuation of the item's paragraph.
      if (!startsBlock(line) && !isBlank(body.at(-1) ?? "")) {
        body.push(trimmed(line));
        i++;
        continue;
      }
      break;
    }
    const task = taskOf(body[0] as string);
    if (task) body[0] = (body[0] as string).slice(task.length);
    items.push({ task: task ? task.done : null, blocks: parseBlocks(body, depth + 1) });
    // A blank line between items keeps the list going.
    if (
      i < lines.length - 1 &&
      isBlank(lines[i] as string) &&
      listMarker(lines[i + 1] as string)?.kind === first.kind
    ) {
      i++;
    }
  }
  blocks.push({ type: "list", ordered: first.ordered, start: first.start, items });
  return i;
}

function indentOf(line: string): number {
  return skipSpaces(line, 0);
}

// ── Inline ───────────────────────────────────────────────────────────────────

/** Parses inline markdown: code spans, strong, emphasis, strike-through and links. */
export function parseInline(text: string): Inline[] {
  return inlineAt(text, 0);
}

/** The characters a backslash escapes. */
const ESCAPABLE = "\\`*_~[]()<>#!+-.";

/**
 * What earlier scans of one text found, so no scan is repeated and no
 * character is read twice for the same question:
 * - `noClose`: for an opening run (`*`, `**`, `_`, `__`, `~~`), the first
 *   start whose scan for a closing one failed. A later start of the same run
 *   sees only part of what that scan saw, so it fails too.
 * - `bracket`: for each `[` a scan has passed, its matching `]`, or -1.
 * - `run`: the delimiter run measured last (`start` to `end`). A match
 *   inside a long run moves on only a few characters, so the run's length is
 *   read once and kept, not measured again on every visit.
 * - `ticks`: the start of every run of backticks, by its length, and how far
 *   through each list the parse is, read once on the first backtick.
 */
interface Scans {
  noClose: Map<string, number>;
  bracket: Map<number, number>;
  run: { start: number; end: number };
  ticks: { starts: Map<number, number[]>; next: Map<number, number> } | null;
}

function inlineAt(text: string, depth: number): Inline[] {
  if (depth >= MAX_DEPTH) return text === "" ? [] : [{ type: "text", text }];
  const scans: Scans = {
    noClose: new Map(),
    bracket: new Map(),
    run: { start: 0, end: 0 },
    ticks: null,
  };
  const out: Inline[] = [];
  let plain = "";
  const flush = () => {
    if (plain !== "") out.push({ type: "text", text: plain });
    plain = "";
  };
  let i = 0;
  while (i < text.length) {
    work++;
    const c = text[i] as string;
    if (c === "\\" && i + 1 < text.length && ESCAPABLE.includes(text[i + 1] as string)) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const size = runLength(text, i, scans);
      const end = closingTicks(text, i + size, size, scans);
      if (end !== -1) {
        flush();
        out.push({ type: "code", text: trimmed(text.slice(i + size, end)) });
        i = end + size;
        continue;
      }
      plain += text.slice(i, i + size);
      i += size;
      continue;
    }
    if (c === "<") {
      const auto = autolink(text, i);
      if (auto !== null) {
        flush();
        out.push({ type: "link", href: auto.href, children: [{ type: "text", text: auto.href }] });
        i = auto.end;
        continue;
      }
    }
    if (c === "[") {
      const link = matchLink(text, i, scans);
      if (link !== null) {
        flush();
        const children = inlineAt(link.label, depth + 1);
        const href = safeHref(link.href);
        if (href === null) out.push(...children);
        else out.push({ type: "link", href, children });
        i = link.end;
        continue;
      }
    }
    if (c === "*" || c === "_" || c === "~") {
      const run = runLength(text, i, scans);
      const span = matchDelimited(text, i, c, run, scans);
      if (span !== null) {
        flush();
        const type = c === "~" ? "del" : span.size === 2 ? "strong" : "em";
        out.push({ type, children: inlineAt(span.inner, depth + 1) });
        i = span.end;
        continue;
      }
      plain += text.slice(i, i + run);
      i += run;
      continue;
    }
    plain += c;
    i++;
  }
  flush();
  return out;
}

/**
 * How many times the character at `start` repeats from there. The parse
 * only moves forward, so a start inside the run measured last reuses its
 * end: each character of a run is read once.
 */
function runLength(text: string, start: number, scans: Scans): number {
  const { run } = scans;
  if (start >= run.start && start < run.end && text[start] === text[run.start]) {
    return run.end - start;
  }
  let end = start + 1;
  while (end < text.length && text[end] === text[start]) end++;
  work += end - start;
  run.start = start;
  run.end = end;
  return end - start;
}

/**
 * Where the run of exactly `size` backticks that closes a code span starts,
 * from `from` on, or -1. Every run is found in one pass over the text; then
 * each length's list is read forward once, as the parse moves forward.
 */
function closingTicks(text: string, from: number, size: number, scans: Scans): number {
  if (scans.ticks === null) {
    const starts = new Map<number, number[]>();
    let j = text.indexOf("`");
    while (j !== -1) {
      let end = j + 1;
      while (end < text.length && text[end] === "`") end++;
      const list = starts.get(end - j);
      if (list === undefined) starts.set(end - j, [j]);
      else list.push(j);
      const next = text.indexOf("`", end);
      work += (next === -1 ? text.length : next) - j;
      j = next;
    }
    scans.ticks = { starts, next: new Map() };
  }
  const list = scans.ticks.starts.get(size);
  if (list === undefined) return -1;
  let k = scans.ticks.next.get(size) ?? 0;
  while (k < list.length && (list[k] as number) < from) {
    work++;
    k++;
  }
  scans.ticks.next.set(size, k);
  return k < list.length ? (list[k] as number) : -1;
}

/**
 * The `]` matching the `[` at `start`, or -1. One scan settles every `[` it
 * passes: the same characters follow each, so their matches are kept.
 */
function closingBracket(text: string, start: number, scans: Scans): number {
  const known = scans.bracket.get(start);
  if (known !== undefined) return known;
  const open: number[] = [];
  let close = -1;
  let j = start;
  for (; j < text.length; j++) {
    const ch = text[j];
    if (ch === "\\") {
      j++;
      continue;
    }
    if (ch === "[") open.push(j);
    if (ch === "]" && open.length > 0) {
      scans.bracket.set(open.pop() as number, j);
      if (open.length === 0) {
        close = j;
        break;
      }
    }
  }
  work += j - start;
  for (const k of open) scans.bracket.set(k, -1);
  return close;
}

/** `[label](href)` at `start`, with balanced brackets in the label. */
function matchLink(
  text: string,
  start: number,
  scans: Scans,
): { label: string; href: string; end: number } | null {
  const close = closingBracket(text, start, scans);
  if (close === -1 || text[close + 1] !== "(") return null;
  const target = linkTarget(text, close + 1);
  if (target === null) return null;
  work += close - start;
  return { label: text.slice(start + 1, close), href: target.href, end: target.end };
}

/**
 * A link's `(address "title")` from its `(` at `open`: the address, and
 * where the target ends. Read in one pass: white space, an address (in `<`
 * and `>` or not), then a title in quotes after white space, then white
 * space and `)`. Each step reads on from where the last one stopped, so no
 * character is read twice. The parts can't contain `(`, so the targets of
 * two links never share their white space or address, and a title ends at
 * the next quote, so two titles never share their text either.
 */
function linkTarget(text: string, open: number): { href: string; end: number } | null {
  let p = skipSpaces(text, open + 1);
  if (text[p] === "<") p++;
  const from = p;
  while (p < text.length && !isSpace(text[p]) && !"()<>".includes(text[p] as string)) p++;
  work += p - from + 1;
  const href = text.slice(from, p);
  if (text[p] === ">") p++;
  const gap = p;
  p = skipSpaces(text, p);
  if (text[p] === '"' && p > gap) {
    const quote = text.indexOf('"', p + 1);
    work += (quote === -1 ? text.length : quote) - p;
    if (quote === -1) return null;
    p = skipSpaces(text, quote + 1);
  }
  return text[p] === ")" ? { href, end: p + 1 } : null;
}

/**
 * `<https://…>`, `<http://…>` or `<mailto:…>` at `start`: the address and
 * where it ends. The address runs to the first white space, `<` or `>`, so
 * two autolinks never share a character.
 */
function autolink(text: string, start: number): { href: string; end: number } | null {
  const from = start + 1;
  work += 8;
  const scheme = text.startsWith("https://", from)
    ? 8
    : text.startsWith("http://", from) || text.startsWith("mailto:", from)
      ? 7
      : 0;
  if (scheme === 0) return null;
  let q = from + scheme;
  while (q < text.length && !isSpace(text[q]) && text[q] !== "<" && text[q] !== ">") q++;
  work += q - from;
  if (q === from + scheme || text[q] !== ">") return null;
  return { href: text.slice(from, q), end: q + 1 };
}

/** A strong, emphasis or strike-through span opening at `start` with `count` of `c`. */
function matchDelimited(
  text: string,
  start: number,
  c: string,
  count: number,
  scans: Scans,
): { size: number; inner: string; end: number } | null {
  const size = c === "~" ? (count >= 2 ? 2 : 0) : count >= 2 ? 2 : 1;
  if (size === 0) return null;
  const open = c.repeat(size);
  const after = text[start + size];
  if (after === undefined || isSpace(after)) return null;
  // `_` inside a word (snake_case) isn't emphasis.
  if (c === "_" && isWord(text[start - 1])) return null;
  // A scan from an earlier start failed: this one sees less, so it fails too.
  const failed = scans.noClose.get(open);
  if (failed !== undefined && failed <= start) return null;
  let j = start + size;
  while (j < text.length) {
    const k = text.indexOf(open, j);
    work += (k === -1 ? text.length : k) - j + 1;
    if (k === -1) break;
    const before = text[k - 1] as string;
    const next = text[k + size];
    const wordAfter = c === "_" && isWord(next);
    // A single `*` next to another one belongs to a `**` run, not to this span.
    const inRun = size === 1 && (before === c || next === c);
    // The text after the opening run starts with a character other than
    // white space (checked above), so a span that closes later isn't empty.
    if (k > start + size && !isSpace(before) && !wordAfter && !inRun) {
      work += k - start;
      return { size, inner: text.slice(start + size, k), end: k + size };
    }
    j = k + 1;
  }
  if (failed === undefined) scans.noClose.set(open, start);
  return null;
}

/** The schemes a link may have. */
const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/** The page's origin, which relative links resolve against. */
function pageOrigin(): string {
  const origin = globalThis.location?.origin;
  return origin && origin !== "null" ? origin : "http://localhost";
}

/** Whether `text` holds a C0 control character or DEL, which URL parsers drop or strip. */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * The address a link may have: `http:`, `https:` and `mailto:` addresses,
 * and paths and anchors on this site; null for anything else, whose text is
 * shown without a link. The address is judged as the browser reads it:
 * parsed against the page's origin (`base`), so `JaVaScRiPt:`, `data:` and
 * the like are refused whatever their case, and so are relative addresses
 * that leave the site (`//host`, `/\host`). Any control character refuses
 * the link, since parsers strip them before reading the scheme.
 */
export function safeHref(href: string, base: string = pageOrigin()): string | null {
  work += 4 * href.length;
  const value = href.trim();
  if (value === "" || hasControl(value)) return null;
  let url: URL;
  let origin: string;
  try {
    origin = new URL(base).origin;
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (!SAFE_SCHEMES.has(url.protocol)) return null;
  if (!hasScheme(value) && url.origin !== origin) return null;
  return value;
}

/** Whether an address starts with a scheme (`https:`): a letter, then letters, digits, `+`, `.` or `-`, then `:`. */
function hasScheme(value: string): boolean {
  const letter = (ch: string | undefined) => {
    const c = (ch ?? "").toLowerCase();
    return c >= "a" && c <= "z" && c.length === 1;
  };
  if (!letter(value[0])) return false;
  let i = 1;
  while (
    i < value.length &&
    (letter(value[i]) || isDigit(value[i]) || "+.-".includes(value[i] as string))
  )
    i++;
  return value[i] === ":";
}

/** The text of inline nodes, without markup. */
export function inlineText(nodes: readonly Inline[]): string {
  return nodes.map((n) => ("children" in n ? inlineText(n.children) : n.text)).join("");
}
