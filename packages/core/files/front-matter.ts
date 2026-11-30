/**
 * Markdown files with YAML front matter (§5.2, §5.5): parse and serialise.
 *
 * A file is `---`, the YAML front matter, `---`, then the markdown body. The
 * body is kept byte for byte. Front matter is read with the YAML 1.2 core
 * schema, so dates stay strings (`2026-12-05`), as the model expects.
 *
 * Serialising writes the fields in a fixed order, then any unknown fields in
 * the order they came. Given the file's previous text, it edits that file's
 * front matter instead, keeping comments, field order and unknown fields;
 * if no field changed, the previous front matter is kept exactly.
 */
import {
  Document,
  isCollection,
  isMap,
  isPair,
  isScalar,
  LineCounter,
  type Node,
  type Pair,
  parseDocument,
  Scalar,
  visit,
  type YAMLMap,
} from "yaml";
import type { z } from "zod";

/** A problem with a file. `line` is 1-based, counted from the top of the file. */
export interface FileIssue {
  /** Dotted path of the field, such as `depends_on.1`; empty for the whole file. */
  path: string;
  message: string;
  line?: number;
}

export type FileResult<T> = { ok: true; value: T } | { ok: false; issues: FileIssue[] };

const DELIMITER = "---";

/** How objects and their nested fields are ordered when written. */
export interface FieldOrder {
  /** Known fields, in the order they are written. Unknown fields follow. */
  fields: readonly string[];
  /** Orders for nested objects, by field name. */
  nested?: Readonly<Record<string, FieldOrder>>;
}

const STRINGIFY_OPTIONS = { lineWidth: 0, flowCollectionPadding: false } as const;

interface SplitFile {
  frontMatter: string;
  body: string;
}

const BOM = "\uFEFF";

/** Splits a file into its front matter and body. A byte-order mark is skipped. */
export function splitFrontMatter(text: string): FileResult<SplitFile> {
  const split = splitFile(text);
  if (!split.ok) return split;
  const { frontMatter, body } = split.value;
  return { ok: true, value: { frontMatter, body } };
}

interface SplitFileDetail extends SplitFile {
  /** Everything before the body: optional BOM, delimiters and front matter, as written. */
  head: string;
  /** The file's line ending, taken from the opening `---` line. */
  eol: "\n" | "\r\n";
  bom: boolean;
}

function splitFile(text: string): FileResult<SplitFileDetail> {
  const bom = text.startsWith(BOM);
  const from = bom ? BOM.length : 0;
  const firstLineEnd = lineEnd(text, from);
  if (stripCr(text.slice(from, firstLineEnd)) !== DELIMITER) {
    return fail("", "the file must start with a '---' line", 1);
  }
  const eol = text.slice(from, firstLineEnd).endsWith("\r") ? "\r\n" : "\n";
  let start = nextLine(text, firstLineEnd);
  while (start < text.length) {
    const end = lineEnd(text, start);
    if (stripCr(text.slice(start, end)) === DELIMITER) {
      const bodyStart = Math.min(nextLine(text, end), text.length);
      return {
        ok: true,
        value: {
          frontMatter: text.slice(nextLine(text, firstLineEnd), start),
          body: text.slice(bodyStart),
          head: text.slice(0, bodyStart),
          eol,
          bom,
        },
      };
    }
    start = nextLine(text, end);
  }
  return fail("", "the front matter has no closing '---' line", lineOf(text, text.length));
}

/**
 * Parses a front-matter file and validates it with `schema`. The body is
 * returned as the field `body`, which the front matter can't use.
 */
export function parseFrontMatterFile<S extends z.ZodType>(
  text: string,
  schema: S,
): FileResult<z.infer<S>> {
  const split = splitFrontMatter(text);
  if (!split.ok) return split;
  const { frontMatter, body } = split.value;

  const lineCounter = new LineCounter();
  const doc = parseDocument(frontMatter, { schema: "core", lineCounter, prettyErrors: false });
  /** File line of an offset in the front matter: +1 for the opening `---`. */
  const line = (offset: number) => lineCounter.linePos(offset).line + 1;

  if (doc.errors.length > 0) {
    return {
      ok: false,
      issues: doc.errors.map((e) => ({ path: "", message: e.message, line: line(e.pos[0]) })),
    };
  }
  if (!isMap(doc.contents)) {
    return fail("", "the front matter must be a set of fields", 2);
  }
  if (doc.has("body")) {
    return fail("body", "'body' is reserved for the text after the front matter", keyLine("body"));
  }

  // Plain objects can't hold a `__proto__` field (JavaScript and zod drop it),
  // so it would be lost; reject it instead.
  let proto: Node | undefined;
  visit(doc, {
    Pair(_, pair) {
      if (keyName(pair.key) === "__proto__") {
        proto = pair.key as Node;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  if (proto) {
    const range = proto.range;
    return fail(
      "__proto__",
      "'__proto__' can't be used as a field name",
      range ? line(range[0]) : undefined,
    );
  }

  // YAML keeps `1:` and `"1":` apart, but they become one field; one would be lost.
  const collisions: FileIssue[] = [];
  visit(doc, {
    Map(_, map, ancestors) {
      const seen = new Set<string>();
      for (const pair of map.items) {
        const name = keyName(pair.key);
        if (seen.has(name)) {
          const parents = ancestors.filter(isPair).map((p) => keyName(p.key));
          const range = (pair.key as Node | null)?.range;
          collisions.push(
            withLine(
              {
                path: [...parents, name].join("."),
                message: `the field '${name}' is given twice, under keys that read the same`,
              },
              range ? line(range[0]) : undefined,
            ),
          );
        }
        seen.add(name);
      }
    },
  });
  if (collisions.length > 0) return { ok: false, issues: collisions };

  const fields = doc.toJS() as Record<string, unknown>;
  const result = schema.safeParse({ ...fields, body });
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    issues: result.error.issues.map((issue) => {
      const path = issue.path.map(String);
      return withLine({ path: path.join("."), message: issue.message }, nodeLine(path));
    }),
  };

  function keyLine(key: string) {
    const pair = (doc.contents as YAMLMap).items.find(
      (p) => isScalar(p.key) && p.key.value === key,
    );
    const range = (pair?.key as Node | undefined)?.range;
    return range ? line(range[0]) : undefined;
  }

  /** The line of the deepest node on `path` that exists. */
  function nodeLine(path: string[]): number | undefined {
    for (let n = path.length; n > 0; n--) {
      const node = doc.getIn(path.slice(0, n), true) as Node | undefined;
      if (node?.range) return line(node.range[0]);
    }
    return undefined;
  }
}

/**
 * Writes a front-matter file. `fields` must not contain `body`; fields whose
 * value is `undefined` are left out. With `previous` (the file's current
 * text), its front matter is edited in place rather than written afresh: a
 * changed field keeps its comments, and the file keeps its line endings and
 * byte-order mark. If no field changed, everything before the body is kept
 * byte for byte.
 */
export function serialiseFrontMatterFile(
  fields: Record<string, unknown>,
  body: string,
  order: FieldOrder,
  previous?: string,
): string {
  const clean = withoutUndefined(fields);
  const old = previous === undefined ? undefined : previousDocument(previous);

  if (old) {
    const { doc, split } = old;
    const changed = patchMap(doc, doc.contents as YAMLMap, clean, order);
    if (!changed) {
      // A previous file may end right after its closing `---`.
      const gap = body !== "" && !split.head.endsWith("\n") ? split.eol : "";
      return `${split.head}${gap}${body}`;
    }
    const frontMatter = doc.toString(STRINGIFY_OPTIONS).replaceAll("\n", split.eol);
    const { eol } = split;
    return `${split.bom ? BOM : ""}${DELIMITER}${eol}${frontMatter}${DELIMITER}${eol}${body}`;
  }
  const doc = new Document(sortFields(clean, order));
  styleNodes(doc);
  return `${DELIMITER}\n${doc.toString(STRINGIFY_OPTIONS)}${DELIMITER}\n${body}`;
}

function previousDocument(text: string) {
  const split = splitFile(text);
  if (!split.ok) return undefined;
  const doc = parseDocument(split.value.frontMatter, { schema: "core" });
  if (doc.errors.length > 0 || !isMap(doc.contents)) return undefined;
  return { doc, split: split.value };
}

/**
 * The key of a pair as the yaml library's `toJS` names it: `1:` and `"1":`
 * are both `"1"`, and `null:` is `""`.
 */
function keyName(key: unknown): string {
  const value = isScalar(key) ? key.value : key;
  return value === null ? "" : String(value);
}

function findPair(map: YAMLMap, key: string) {
  return map.items.find((pair) => keyName(pair.key) === key);
}

/** Brings `map` in line with `value`. Returns whether anything changed. */
function patchMap(
  doc: Document,
  map: YAMLMap,
  value: Record<string, unknown>,
  order: FieldOrder | undefined,
): boolean {
  const before = map.items.length;
  map.items = map.items.filter((pair) => Object.hasOwn(value, keyName(pair.key)));
  let changed = map.items.length !== before;

  for (const [key, next] of Object.entries(value)) {
    const pair = findPair(map, key);
    const node = pair?.value as Node | null | undefined;
    if (!pair) {
      const created = doc.createNode(sortFields(next, order?.nested?.[key]));
      styleNodes(created);
      insertPair(map, doc.createPair(key, created), order);
      changed = true;
      continue;
    }
    if (isMap(node) && isPlainObject(next)) {
      changed = patchMap(doc, node, next, order?.nested?.[key]) || changed;
      continue;
    }
    if (node && deepEqual(toJS(doc, node), next)) continue;
    changed = true;
    if (isScalar(node) && !isCollectionValue(next)) {
      // Change the value in place, so the comments on it stay.
      node.value = next;
      // The old style may not suit the new value (a block scalar, a hex number).
      delete node.type;
      delete node.format;
      styleNodes(node);
      continue;
    }
    const created = doc.createNode(sortFields(next, order?.nested?.[key])) as Node;
    styleNodes(created);
    if (node) {
      if (node.comment != null) created.comment = node.comment;
      if (node.commentBefore != null) created.commentBefore = node.commentBefore;
      if (node.spaceBefore) created.spaceBefore = true;
    }
    pair.value = created;
  }
  return changed;
}

/**
 * Adds a new field where a fresh write would put it: a known field goes
 * before the first field that comes after it in `order` and before any
 * unknown field; an unknown field goes at the end.
 */
function insertPair(map: YAMLMap, pair: Pair, order: FieldOrder | undefined) {
  const known = order?.fields ?? [];
  const rank = known.indexOf(keyName(pair.key));
  if (rank === -1) {
    map.items.push(pair);
    return;
  }
  const at = map.items.findIndex((item) => {
    const itemRank = known.indexOf(keyName(item.key));
    return itemRank === -1 || itemRank > rank;
  });
  map.items.splice(at === -1 ? map.items.length : at, 0, pair);
}

function isCollectionValue(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

function toJS(doc: Document, node: Node): unknown {
  return isScalar(node) || isCollection(node) ? node.toJS(doc) : undefined;
}

/**
 * Styles new nodes. Lists of single-line values are written as `[a, b]`, as
 * in the spec's examples. Multi-line strings with trailing whitespace on a
 * line, or with a carriage return, are double-quoted: the yaml library writes
 * them as block scalars (`|+`) that don't read back the same, and it can write
 * a multi-line string inside a flow list that it can't read back at all.
 */
function styleNodes(node: Document | Node) {
  visit(node, {
    Scalar(_, scalar) {
      const value = scalar.value;
      if (typeof value === "string" && /[ \t]\n|\n.*[ \t]$|\r/.test(value)) {
        scalar.type = Scalar.QUOTE_DOUBLE;
      }
    },
    Seq(_, seq) {
      const singleLine = (item: unknown) =>
        isScalar(item) && !(typeof item.value === "string" && /[\r\n]/.test(item.value));
      if (seq.items.every(singleLine)) seq.flow = true;
    },
  });
}

/**
 * Orders an object's fields for writing: known fields first, then unknown
 * ones. Returns a `Map`, because a plain object would put integer-like keys
 * such as `"1"` before all others.
 */
function sortFields(value: unknown, order: FieldOrder | undefined): unknown {
  if (Array.isArray(value)) return value.map((item) => sortFields(item, undefined));
  if (!isPlainObject(value)) return value;
  const known = order?.fields ?? [];
  const keys = [
    ...known.filter((k) => Object.hasOwn(value, k)),
    ...Object.keys(value).filter((k) => !known.includes(k)),
  ];
  return new Map(keys.map((k) => [k, sortFields(value[k], order?.nested?.[k])]));
}

function withoutUndefined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
    );
  }
  return false;
}

function fail(path: string, message: string, line?: number): { ok: false; issues: FileIssue[] } {
  return { ok: false, issues: [withLine({ path, message }, line)] };
}

function withLine(issue: FileIssue, line: number | undefined): FileIssue {
  return line === undefined ? issue : { ...issue, line };
}

/** Index of the `\n` ending the line at `start`, or the text's length. */
function lineEnd(text: string, start: number) {
  const i = text.indexOf("\n", start);
  return i === -1 ? text.length : i;
}

function nextLine(text: string, end: number) {
  return Math.min(end + 1, text.length + 1);
}

function stripCr(line: string) {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function lineOf(text: string, offset: number) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}
