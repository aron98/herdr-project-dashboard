/**
 * Changes a TOML file's text in place (§12.5): only the settings that differ
 * between the file and the wanted values change, and the rest of the file
 * keeps its comments, order and layout.
 *
 * - A changed value is replaced where it is written, keeping the comment on
 *   its line.
 * - A removed setting goes with its line, and so with the comment on it; a
 *   removed table goes with its header, its body and the comment lines just
 *   above the header.
 * - A new setting goes at the end of its table (after its last setting, so
 *   comments that introduce the next table stay with it); a new table goes
 *   at the end of the file.
 * - A value written inline (`review = { human = "risk" }`) is written again
 *   as a whole when anything in it changes.
 *
 * The result is parsed back and compared with the wanted values; should it
 * differ (TOML this editor doesn't place), the file is written afresh
 * instead, so the values are always right, and {@link editTomlReport} says
 * so: the file's comments and layout are then gone.
 *
 * Comments inside a multi-line value (an array written over several lines)
 * go when that value changes, since it is written again as a whole.
 */
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

/** A TOML table as `smol-toml` parses it, or as the engine wants it written. */
export type TomlTable = Record<string, unknown>;

/** The text of a TOML file whose values are `wanted`, edited in place from `text`. */
export function editToml(text: string, wanted: TomlTable): string {
  return editTomlReport(text, wanted).text;
}

/**
 * {@link editToml}, saying whether the file was written afresh (`rewritten`)
 * because the change couldn't be placed in its text: its comments and layout
 * are then gone. A file without text isn't counted as rewritten.
 */
export function editTomlReport(
  text: string,
  wanted: TomlTable,
): { text: string; rewritten: boolean } {
  const edited = editTomlInPlace(text, wanted);
  if (edited !== undefined) return { text: edited, rewritten: false };
  return { text: freshToml(wanted), rewritten: text.trim() !== "" };
}

/**
 * {@link editToml}, without the fallback: `undefined` when the edited text
 * wouldn't hold the wanted values.
 */
export function editTomlInPlace(text: string, wanted: TomlTable): string | undefined {
  const current = parseToml(text) as TomlTable;
  const target = withoutUndefined(wanted) as TomlTable;
  if (deepEqual(current, target)) return text;
  try {
    const edited = new Editor(text, target).edit(current);
    if (deepEqual(pruneEmpty(parseToml(edited)), pruneEmpty(target))) return edited;
  } catch {
    // TOML this editor doesn't place, or an edit that isn't valid TOML.
  }
  return undefined;
}

/**
 * Where each setting and table is written in a TOML file's text: its line,
 * counted from 1, by its dotted path (`review.max_rounds`, `agents.helper`),
 * for "the file and line to change" (§12.5). A dotted key or inline table
 * counts as the line it starts on. Empty for text this scanner can't read.
 */
export function tomlLines(text: string): Record<string, number> {
  let scanner: Scanner;
  try {
    scanner = new Scanner(text).scan();
  } catch {
    return {};
  }
  const lines: Record<string, number> = {};
  // Where each line starts, built once; a setting's line is found by binary search.
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineOf = (offset: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((starts[mid] ?? 0) <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  const note = (path: readonly string[], offset: number) => {
    const key = path.join(".");
    // The first place wins: an array of tables' later entries share its path.
    if (!Object.hasOwn(lines, key)) {
      Object.defineProperty(lines, key, {
        value: lineOf(offset),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  };
  for (const header of scanner.headers) note(header.path, header.start);
  for (const entry of scanner.entries) note(entry.path, entry.start);
  return lines;
}

/** A TOML file holding `values`, written afresh. */
export function freshToml(values: TomlTable): string {
  const text = stringifyToml(withoutUndefined(values)).trim();
  return text === "" ? "" : `${text}\n`;
}

// ── Scanning ──────────────────────────────────────────────────────────────────

interface Header {
  path: string[];
  array: boolean;
  /** Offset of the start of the header's line. */
  start: number;
  /** Offset just after the header's line (after its newline). */
  end: number;
}

interface Entry {
  /** The full path: the table's path, then the key's. */
  path: string[];
  /** The header of the table the entry is in; `undefined` for the root table. */
  header: Header | undefined;
  /** Offset of the start of its first line. */
  start: number;
  /** Offset just after its last line (after its newline). */
  end: number;
  valueStart: number;
  valueEnd: number;
}

const BARE_KEY = /[A-Za-z0-9_-]/;

class Scanner {
  private i = 0;
  readonly headers: Header[] = [];
  readonly entries: Entry[] = [];

  constructor(private readonly text: string) {}

  scan(): this {
    let header: Header | undefined;
    while (this.i < this.text.length) {
      const lineStart = this.lineStart(this.i);
      this.skipBlank();
      const c = this.text[this.i];
      if (c === undefined) break;
      if (c === "\n" || c === "\r") {
        this.endOfLine();
        continue;
      }
      if (c === "#") {
        this.skipToLineEnd();
        this.endOfLine();
        continue;
      }
      if (c === "[") {
        const array = this.text[this.i + 1] === "[";
        this.i += array ? 2 : 1;
        const path = this.keyPath();
        this.expect("]");
        if (array) this.expect("]");
        this.restOfLine();
        header = { path, array, start: lineStart, end: this.i };
        this.headers.push(header);
        continue;
      }
      const key = this.keyPath();
      this.expect("=");
      this.skipBlank();
      const valueStart = this.i;
      this.value();
      const valueEnd = this.i;
      this.restOfLine();
      this.entries.push({
        path: [...(header?.path ?? []), ...key],
        header,
        start: lineStart,
        end: this.i,
        valueStart,
        valueEnd,
      });
    }
    return this;
  }

  private lineStart(offset: number): number {
    return this.text.lastIndexOf("\n", offset - 1) + 1;
  }

  private skipBlank(): void {
    while (this.text[this.i] === " " || this.text[this.i] === "\t") this.i++;
  }

  /** Skips spaces, newlines and comments, inside arrays and inline tables. */
  private skipSpace(): void {
    for (;;) {
      const c = this.text[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.i++;
      else if (c === "#") this.skipToLineEnd();
      else return;
    }
  }

  private skipToLineEnd(): void {
    while (this.i < this.text.length && this.text[this.i] !== "\n") this.i++;
  }

  private endOfLine(): void {
    this.skipToLineEnd();
    if (this.i < this.text.length) this.i++;
  }

  /** After a header or a value: spaces, an optional comment and the newline. */
  private restOfLine(): void {
    this.skipBlank();
    const c = this.text[this.i];
    if (c !== undefined && c !== "#" && c !== "\n" && c !== "\r") {
      throw new Error(`unexpected ${c} at ${this.i}`);
    }
    this.endOfLine();
  }

  private expect(char: string): void {
    this.skipBlank();
    if (this.text[this.i] !== char) throw new Error(`expected ${char} at ${this.i}`);
    this.i++;
  }

  private keyPath(): string[] {
    const path: string[] = [];
    for (;;) {
      this.skipBlank();
      path.push(this.key());
      this.skipBlank();
      if (this.text[this.i] !== ".") return path;
      this.i++;
    }
  }

  private key(): string {
    const c = this.text[this.i];
    if (c === '"') {
      const start = this.i;
      this.basicString();
      return decodeBasic(this.text.slice(start, this.i));
    }
    if (c === "'") {
      const start = this.i;
      this.literalString();
      return this.text.slice(start + 1, this.i - 1);
    }
    const start = this.i;
    while (this.i < this.text.length && BARE_KEY.test(this.text[this.i] as string)) this.i++;
    if (this.i === start) throw new Error(`expected a key at ${this.i}`);
    return this.text.slice(start, this.i);
  }

  private value(): void {
    const rest = this.text.slice(this.i, this.i + 3);
    const c = this.text[this.i];
    if (rest === '"""' || rest === "'''") this.multiline(c as string);
    else if (c === '"') this.basicString();
    else if (c === "'") this.literalString();
    else if (c === "[") this.array();
    else if (c === "{") this.inlineTable();
    else this.scalar();
  }

  private scalar(): void {
    const start = this.i;
    while (this.i < this.text.length && !/[,\]}#\n\r]/.test(this.text[this.i] as string)) this.i++;
    while (this.i > start && /[ \t]/.test(this.text[this.i - 1] as string)) this.i--;
    if (this.i === start) throw new Error(`expected a value at ${this.i}`);
  }

  private basicString(): void {
    this.i++;
    while (this.i < this.text.length) {
      const c = this.text[this.i];
      if (c === "\\") this.i += 2;
      else if (c === '"') {
        this.i++;
        return;
      } else if (c === "\n") throw new Error("unterminated string");
      else this.i++;
    }
    throw new Error("unterminated string");
  }

  private literalString(): void {
    const end = this.text.indexOf("'", this.i + 1);
    if (end === -1) throw new Error("unterminated string");
    this.i = end + 1;
  }

  private multiline(quote: string): void {
    const delimiter = quote.repeat(3);
    this.i += 3;
    while (this.i < this.text.length) {
      if (quote === '"' && this.text[this.i] === "\\") {
        this.i += 2;
        continue;
      }
      if (this.text.startsWith(delimiter, this.i)) {
        this.i += 3;
        // Up to two more quotes belong to the string's content.
        for (let n = 0; n < 2 && this.text[this.i] === quote; n++) this.i++;
        return;
      }
      this.i++;
    }
    throw new Error("unterminated string");
  }

  private array(): void {
    this.i++;
    for (;;) {
      this.skipSpace();
      if (this.text[this.i] === "]") {
        this.i++;
        return;
      }
      this.value();
      this.skipSpace();
      if (this.text[this.i] === ",") this.i++;
      else if (this.text[this.i] !== "]") throw new Error(`expected , or ] at ${this.i}`);
    }
  }

  private inlineTable(): void {
    this.i++;
    for (;;) {
      this.skipSpace();
      if (this.text[this.i] === "}") {
        this.i++;
        return;
      }
      this.keyPath();
      this.expect("=");
      this.skipBlank();
      this.value();
      this.skipSpace();
      if (this.text[this.i] === ",") this.i++;
      else if (this.text[this.i] !== "}") throw new Error(`expected , or } at ${this.i}`);
    }
  }
}

function decodeBasic(quoted: string): string {
  try {
    return JSON.parse(quoted) as string;
  } catch {
    return quoted.slice(1, -1);
  }
}

// ── Editing ───────────────────────────────────────────────────────────────────

interface Splice {
  start: number;
  end: number;
  text: string;
  /** Order among splices at the same place. */
  order: number;
}

class Editor {
  private readonly scanned: Scanner;
  private readonly splices: Splice[] = [];
  private readonly removedEntries = new Set<Entry>();
  private readonly removedHeaders = new Set<Header>();
  /** Entries already written again as a whole (inline values). */
  private readonly rewritten = new Set<Entry>();
  /** New tables for the end of the file, by path, with their lines. */
  private readonly newTables = new Map<string, { path: string[]; lines: string[] }>();
  private order = 0;

  constructor(
    private readonly text: string,
    private readonly wanted: TomlTable,
  ) {
    this.scanned = new Scanner(text).scan();
  }

  edit(current: TomlTable): string {
    this.walk([], current, this.wanted);
    let text = this.text;
    // From the end, so offsets stay right; at one place, removals before
    // insertions, and insertions so they end up in the order they were made.
    const splices = [...this.splices].sort(
      (a, b) =>
        b.start - a.start || Number(b.end > b.start) - Number(a.end > a.start) || b.order - a.order,
    );
    for (const s of splices) text = text.slice(0, s.start) + s.text + text.slice(s.end);
    if (this.newTables.size > 0) {
      if (text !== "" && !text.endsWith("\n")) text += "\n";
      for (const table of this.newTables.values()) {
        if (text.trim() !== "") text += text.endsWith("\n\n") ? "" : "\n";
        text += `[${formatKeyPath(table.path)}]\n${table.lines.join("")}`;
      }
    }
    return text;
  }

  private splice(start: number, end: number, text: string): void {
    this.splices.push({ start, end, text, order: this.order++ });
  }

  private walk(path: string[], before: unknown, after: unknown): void {
    if (deepEqual(before, after)) return;
    const covering = this.covering(path);
    if (covering) {
      if (this.rewritten.has(covering)) return;
      this.rewritten.add(covering);
      const value = valueAt(this.wanted, covering.path);
      if (value === undefined) this.removeEntry(covering);
      else this.splice(covering.valueStart, covering.valueEnd, formatValue(value));
      return;
    }
    if (isTable(before) && isTable(after)) {
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        this.walk([...path, key], before[key], after[key]);
      }
      return;
    }
    if (isTable(before)) this.removeTable(path);
    if (after === undefined) return;
    if (isTable(after)) {
      const keys = Object.keys(after);
      if (keys.length === 0) this.ensureTable(path);
      for (const key of keys) this.walk([...path, key], undefined, after[key]);
      return;
    }
    this.add(path, after);
  }

  /** The live entry written at `path` or at a table above it. */
  private covering(path: string[]): Entry | undefined {
    return this.scanned.entries.find(
      (e) =>
        !this.removedEntries.has(e) &&
        e.path.length <= path.length &&
        e.path.every((k, i) => path[i] === k),
    );
  }

  private removeEntry(entry: Entry): void {
    this.removedEntries.add(entry);
    this.splice(entry.start, entry.end, "");
  }

  /** Removes every entry and header at or under `path`. */
  private removeTable(path: string[]): void {
    const under = (p: string[]) => p.length >= path.length && path.every((k, i) => p[i] === k);
    const headers = this.scanned.headers;
    for (const [index, header] of headers.entries()) {
      if (!under(header.path) || this.removedHeaders.has(header)) continue;
      this.removedHeaders.add(header);
      const next = headers[index + 1];
      const end = next ? this.commentsAbove(next.start) : this.text.length;
      const start = this.commentsAbove(header.start);
      for (const e of this.scanned.entries) if (e.header === header) this.removedEntries.add(e);
      this.splice(start, Math.max(end, header.end), "");
    }
    for (const entry of this.scanned.entries) {
      if (under(entry.path) && !this.removedEntries.has(entry)) this.removeEntry(entry);
    }
  }

  /** The start of the comment lines just above `offset` (a line start), none blank. */
  private commentsAbove(offset: number): number {
    let start = offset;
    while (start > 0) {
      const previous = this.text.lastIndexOf("\n", start - 2) + 1;
      const line = this.text.slice(previous, start - 1).trim();
      if (!line.startsWith("#")) break;
      start = previous;
    }
    return start;
  }

  /** An empty table that must exist. */
  private ensureTable(path: string[]): void {
    const header = this.liveHeaders().find((h) => !h.array && samePath(h.path, path));
    if (header) return;
    const id = formatKeyPath(path);
    if (!this.newTables.has(id)) this.newTables.set(id, { path, lines: [] });
  }

  private liveHeaders(): Header[] {
    return this.scanned.headers.filter((h) => !this.removedHeaders.has(h));
  }

  private liveEntries(): Entry[] {
    return this.scanned.entries.filter((e) => !this.removedEntries.has(e));
  }

  /** Adds a setting nothing writes yet: at the end of its table, or in a new table. */
  private add(path: string[], value: unknown): void {
    const parent = path.slice(0, -1);
    const key = path[path.length - 1] as string;
    const line = (keyPath: string[]) => `${formatKeyPath(keyPath)} = ${formatValue(value)}\n`;
    const header = this.liveHeaders().find((h) => !h.array && samePath(h.path, parent));
    if (header) {
      const last = this.liveEntries().filter((e) => e.header === header);
      const at = last.length > 0 ? (last[last.length - 1] as Entry).end : header.end;
      this.insert(at, line([key]));
      return;
    }
    // A table written with dotted keys (`review.human = "risk"`): beside them.
    const dotted = this.liveEntries().filter(
      (e) =>
        e.path.length > parent.length &&
        parent.every((k, i) => e.path[i] === k) &&
        (e.header?.path.length ?? 0) <= parent.length,
    );
    const anchor = dotted[dotted.length - 1];
    if (anchor && parent.length > 0) {
      const base = anchor.header?.path.length ?? 0;
      this.insert(anchor.end, line([...parent.slice(base), key]));
      return;
    }
    if (parent.length === 0) {
      const root = this.liveEntries().filter((e) => e.header === undefined);
      const lastRoot = root[root.length - 1];
      if (lastRoot) {
        this.insert(lastRoot.end, line([key]));
        return;
      }
      const first = this.liveHeaders()[0];
      if (first) {
        const at = this.commentsAbove(first.start);
        this.insert(at, line([key]));
        // A blank line between the root's settings and the first table.
        this.insert(at, "", true);
        return;
      }
      this.insert(this.text.length, line([key]));
      return;
    }
    const id = formatKeyPath(parent);
    const table = this.newTables.get(id) ?? { path: parent, lines: [] };
    table.lines.push(line([key]));
    this.newTables.set(id, table);
  }

  private separated = new Set<number>();

  private insert(at: number, text: string, blankAfter = false): void {
    if (blankAfter) {
      if (this.separated.has(at)) return;
      this.separated.add(at);
      const next = this.text.slice(at, this.text.indexOf("\n", at) + 1 || undefined);
      if (next.trim() !== "") {
        this.splices.push({ start: at, end: at, text: "\n", order: Number.MAX_SAFE_INTEGER });
      }
      return;
    }
    const needsNewline = at > 0 && at === this.text.length && !this.text.endsWith("\n");
    this.splice(at, at, needsNewline ? `\n${text}` : text);
  }
}

// ── Formatting ────────────────────────────────────────────────────────────────

function formatKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : formatString(key);
}

function formatKeyPath(path: readonly string[]): string {
  return path.map(formatKey).join(".");
}

function formatString(value: string): string {
  return JSON.stringify(value).replace(/\u007f/g, "\\u007f");
}

/** A value as TOML, inline: strings, numbers, booleans, arrays and inline tables. */
export function formatValue(value: unknown): string {
  if (typeof value === "string") return formatString(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "nan";
    if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
    return String(value);
  }
  if (typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return `[${value.map(formatValue).join(", ")}]`;
  if (isTable(value)) {
    const fields = Object.entries(value).filter(([, v]) => v !== undefined);
    if (fields.length === 0) return "{}";
    return `{ ${fields.map(([k, v]) => `${formatKey(k)} = ${formatValue(v)}`).join(", ")} }`;
  }
  throw new Error(`can't write ${String(value)} as TOML`);
}

// ── Values ────────────────────────────────────────────────────────────────────

/** A plain object: a TOML table, not an array or a date. */
export function isTable(value: unknown): value is TomlTable {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((k, i) => b[i] === k);
}

function valueAt(root: TomlTable, path: readonly string[]): unknown {
  let value: unknown = root;
  for (const key of path) {
    if (!isTable(value)) return undefined;
    value = value[key];
  }
  return value;
}

/** Whether two parsed TOML values are the same. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isTable(a) && isTable(b)) {
    const keys = Object.keys(a).filter((k) => a[k] !== undefined);
    const other = Object.keys(b).filter((k) => b[k] !== undefined);
    return keys.length === other.length && keys.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

/** A copy without `undefined` values, which TOML can't hold. */
function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (!isTable(value)) return value;
  const copy: TomlTable = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined) copy[k] = withoutUndefined(v);
  return copy;
}

/** A copy without empty tables, which a file may keep as bare headers. */
function pruneEmpty(value: unknown): unknown {
  if (!isTable(value)) return value;
  const copy: TomlTable = {};
  for (const [k, v] of Object.entries(value)) {
    const pruned = pruneEmpty(v);
    if (isTable(pruned) && Object.keys(pruned).length === 0) continue;
    copy[k] = pruned;
  }
  return copy;
}
