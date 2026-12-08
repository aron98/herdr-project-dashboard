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
 * text), nests quotes, lists and inline spans at most {@link MAX_DEPTH}
 * deep (deeper ones are shown as plain text), and reads each run of
 * delimiters, run of backticks and bracket once, never rescanning the rest
 * of the text, so its work grows linearly with the text, whatever its shape.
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

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/;
const QUOTE = /^ {0,3}>\s?/;
const BULLET = /^( {0,3})([-*+])(\s+|$)/;
const ORDERED = /^( {0,3})(\d{1,9})([.)])(\s+|$)/;
const TASK = /^\[([ xX])\](?:\s+|$)/;

/** Parses markdown into blocks. */
export function parseMarkdown(source: string): Block[] {
  const text = source.replace(/\r\n?/g, "\n");
  let head = text;
  let rest = "";
  if (text.length > MAX_SOURCE) {
    // Cut at a line break, so the markdown part ends with a whole line.
    const cut = text.lastIndexOf("\n", MAX_SOURCE);
    const at = cut > 0 ? cut : MAX_SOURCE;
    head = text.slice(0, at);
    rest = text.slice(at).trim();
  }
  const blocks = parseBlocks(head.replace(/\t/g, "    ").split("\n"), 0);
  if (rest !== "") blocks.push(plain(rest));
  return blocks;
}

/** Plain text, for what is too long or too deep to parse. */
function plain(text: string): Block {
  return { type: "plain", text };
}

function parseBlocks(lines: readonly string[], depth: number): Block[] {
  if (depth >= MAX_DEPTH) {
    const text = lines.join("\n").trim();
    return text === "" ? [] : [plain(text)];
  }
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === "") {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1] as string;
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] as string).trim().startsWith(marker)) {
        body.push(lines[i] as string);
        i++;
      }
      i++; // the closing fence, if any
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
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
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] as string)) {
        body.push((lines[i] as string).replace(QUOTE, ""));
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
      text.push((lines[i] as string).trim());
      i++;
    }
    blocks.push({ type: "paragraph", children: parseInline(text.join("\n")) });
  }
  return blocks;
}

/**
 * A heading line (`## Title ##`): its level and its text, without the
 * closing `#`s. Read by hand: a regular expression for the closing `#`s and
 * spaces backtracks on a line of many spaces.
 */
function headingOf(line: string): { level: number; text: string } | null {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  let k = i;
  while (k < line.length && k - i < 7 && line[k] === "#") k++;
  const level = k - i;
  if (level === 0 || level > 6) return null;
  if (k < line.length && !/\s/.test(line[k] as string)) return null;
  work += line.length;
  const text = line.slice(k).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  return { level, text: text.slice(0, end).trimEnd() };
}

/**
 * Whether a line is a rule: three or more of one of `-`, `*` or `_`, with
 * nothing else but spaces. Read by hand: a regular expression for it falls
 * back to a slow engine on a very long line of stars.
 */
function isRule(line: string): boolean {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  const c = line[i];
  if (c !== "-" && c !== "*" && c !== "_") return false;
  let count = 0;
  for (; i < line.length; i++) {
    const ch = line[i] as string;
    if (ch === c) count++;
    else if (!/\s/.test(ch)) break;
  }
  work += i;
  return i === line.length && count >= 3;
}

/** Whether a line ends a paragraph: blank, or the start of another block. */
function startsBlock(line: string): boolean {
  return (
    line.trim() === "" ||
    FENCE.test(line) ||
    headingOf(line) !== null ||
    isRule(line) ||
    QUOTE.test(line) ||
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

function listMarker(line: string): Marker | null {
  const bullet = BULLET.exec(line);
  if (bullet) {
    return {
      ordered: false,
      start: 1,
      indent: bullet[0].length === line.length ? line.length : bullet[0].length,
      kind: bullet[2] as string,
    };
  }
  const ordered = ORDERED.exec(line);
  if (ordered) {
    return {
      ordered: true,
      start: Number(ordered[2]),
      indent: ordered[0].length,
      kind: ordered[3] as string,
    };
  }
  return null;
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
    const body = [(lines[i] as string).slice(marker.indent)];
    i++;
    // The item goes on over indented lines and blank lines followed by one.
    while (i < lines.length) {
      const line = lines[i] as string;
      if (line.trim() === "") {
        const next = lines[i + 1];
        if (next !== undefined && indentOf(next) >= marker.indent && next.trim() !== "") {
          body.push("");
          i++;
          continue;
        }
        break;
      }
      if (indentOf(line) >= marker.indent) {
        body.push(line.slice(marker.indent));
        i++;
        continue;
      }
      // A lazy continuation of the item's paragraph.
      if (!startsBlock(line) && (body.at(-1) ?? "").trim() !== "") {
        body.push(line.trim());
        i++;
        continue;
      }
      break;
    }
    const task = TASK.exec(body[0] as string);
    if (task) body[0] = (body[0] as string).slice(task[0].length);
    items.push({ task: task ? task[1] !== " " : null, blocks: parseBlocks(body, depth + 1) });
    // A blank line between items keeps the list going.
    if (
      i < lines.length - 1 &&
      (lines[i] as string).trim() === "" &&
      listMarker(lines[i + 1] as string)?.kind === first.kind
    ) {
      i++;
    }
  }
  blocks.push({ type: "list", ordered: first.ordered, start: first.start, items });
  return i;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

// ── Inline ───────────────────────────────────────────────────────────────────

/** Parses inline markdown: code spans, strong, emphasis, strike-through and links. */
export function parseInline(text: string): Inline[] {
  return inlineAt(text, 0);
}

/** The characters a backslash escapes. */
const ESCAPABLE = /[\\`*_~[\]()<>#!+\-.]/;
/** `<https://…>` or `<mailto:…>`, read at `lastIndex`. */
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/y;
/** A link's `(address "title")` after its `]`, read at `lastIndex`. */
const LINK_TARGET = /\(\s*<?([^\s()<>]*)>?(?:\s+"[^"]*")?\s*\)/y;

/**
 * The work the parser has done: characters read and scanned, and turns of
 * its loops. Tests read it ({@link markdownWork}) to check that the work
 * grows linearly with the text, whatever its shape.
 */
let work = 0;

/** How much work parsing `source` takes, in the parser's own steps (for tests). */
export function markdownWork(source: string): number {
  work = 0;
  parseMarkdown(source);
  return work;
}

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
    if (c === "\\" && i + 1 < text.length && ESCAPABLE.test(text[i + 1] as string)) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const size = runLength(text, i, scans);
      const end = closingTicks(text, i + size, size, scans);
      if (end !== -1) {
        flush();
        out.push({ type: "code", text: text.slice(i + size, end).trim() });
        i = end + size;
        continue;
      }
      plain += text.slice(i, i + size);
      i += size;
      continue;
    }
    if (c === "<") {
      AUTOLINK.lastIndex = i;
      const auto = AUTOLINK.exec(text);
      if (auto) {
        work += auto[0].length;
        flush();
        const href = auto[1] as string;
        out.push({ type: "link", href, children: [{ type: "text", text: href }] });
        i += auto[0].length;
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
  LINK_TARGET.lastIndex = close + 1;
  const target = LINK_TARGET.exec(text);
  if (!target) return null;
  work += target[0].length;
  return {
    label: text.slice(start + 1, close),
    href: target[1] as string,
    end: close + 1 + target[0].length,
  };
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
  if (after === undefined || /\s/.test(after)) return null;
  // `_` inside a word (snake_case) isn't emphasis.
  if (c === "_" && start > 0 && /\w/.test(text[start - 1] as string)) return null;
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
    const wordAfter = c === "_" && next !== undefined && /\w/.test(next);
    // A single `*` next to another one belongs to a `**` run, not to this span.
    const inRun = size === 1 && (before === c || next === c);
    if (k > start + size && !/\s/.test(before) && !wordAfter && !inRun) {
      const inner = text.slice(start + size, k);
      if (inner.trim() !== "") return { size, inner, end: k + size };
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
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(value);
  if (!absolute && url.origin !== origin) return null;
  return value;
}

/** The text of inline nodes, without markup. */
export function inlineText(nodes: readonly Inline[]): string {
  return nodes.map((n) => ("children" in n ? inlineText(n.children) : n.text)).join("");
}
