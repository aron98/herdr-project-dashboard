/**
 * The entries of a ticket's `## Comments` section (§9.2) as the issue sync
 * reads and writes them (§14.4): which are GitHub's comments, which a run
 * wrote, which the person wrote and the sync posts. Pure.
 */
import { commentsSection, quote, withCommentEntry } from "../discovery/index.ts";
import type { SeenEntry } from "./record.ts";

/** One entry of a ticket's `## Comments` section. */
export interface CommentEntry {
  /** The time on its `###` line, or the whole line's text when it has none. */
  at: string;
  /** Its text, without the `> ` it is quoted with. */
  text: string;
  /** A hash of {@link text}. */
  hash: string;
  /** The GitHub comment it is, from its hidden id. */
  github?: number;
  /** Written or edited by an account not in `[sync] people`. */
  outside?: boolean;
  /** The run that wrote it, from its hidden id. */
  run?: string;
  /** Its first line's index in the body, and the index after its last. */
  start: number;
  end: number;
}

const ENTRY = /^ {0,3}###(?:[ \t]+(.*))?$/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;
const CLOSING_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const TIME = /\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/;
const GITHUB_MARK = /<!-- github-comment: (\d+)( outside)? -->/;
const OUTSIDE_MARK = /<!-- github-comment: \d+ outside -->/;
const RUN_MARK = /<!-- board-run: (\S+) -->/;

/** The hidden end of the `###` line of an entry that is a GitHub comment (§14.4). */
export function githubCommentMark(id: number, outside: boolean): string {
  return `<!-- github-comment: ${id}${outside ? " outside" : ""} -->`;
}

/** The entries of a body's `## Comments` section, in order. */
export function commentEntries(body: string): CommentEntry[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const section = commentsSection(lines);
  if (section.comments === undefined) return [];
  const starts: number[] = [];
  let fence: string | undefined;
  for (let i = section.comments + 1; i < section.end; i++) {
    const line = lines[i] as string;
    if (fence !== undefined) {
      const closing = CLOSING_FENCE.exec(line)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    const opening = FENCE.exec(line)?.[1];
    if (opening) fence = opening;
    else if (ENTRY.test(line)) starts.push(i);
  }
  return starts.map((start, n) => {
    const end = starts[n + 1] ?? section.end;
    const line = ENTRY.exec(lines[start] as string)?.[1] ?? "";
    const text = unquoted(lines.slice(start + 1, end));
    const github = GITHUB_MARK.exec(line);
    const run = RUN_MARK.exec(line);
    return {
      at: TIME.exec(line)?.[0] ?? line.replace(/<!--.*?-->/g, "").trim(),
      text,
      hash: textHash(text),
      ...(github ? { github: Number(github[1]) } : {}),
      ...(github?.[2] ? { outside: true } : {}),
      ...(run ? { run: run[1] as string } : {}),
      start,
      end,
    };
  });
}

/** An entry's lines without the quote marks, when every line that isn't blank has one. */
function unquoted(lines: readonly string[]): string {
  const filled = lines.filter((l) => l.trim() !== "");
  const quoted = filled.length > 0 && filled.every((l) => l.startsWith(">"));
  const text = quoted ? lines.map((l) => l.replace(/^> ?/, "")) : lines;
  return text.join("\n").replace(/^\n+|\s+$/g, "");
}

/** A short stable hash of an entry's text (53 bits, cyrb53): not a secret, only a comparison. */
export function textHash(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16).padStart(14, "0");
}

/** A GitHub comment, as an entry shows it. */
export interface MirroredComment {
  id: number;
  at: string;
  login: string;
  outside: boolean;
  text: string;
}

/**
 * A ticket's body with a GitHub comment as an entry (§14.4): a new one at
 * the end of `## Comments`, or, when the body has its entry, that entry's
 * text and mark replaced.
 */
export function withGitHubComment(body: string, comment: MirroredComment): string {
  const text = comment.text.replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "");
  const entry = commentEntries(body).find((e) => e.github === comment.id);
  if (!entry) {
    const mark = githubCommentMark(comment.id, comment.outside);
    return withCommentEntry(body, `### ${comment.at}: @${comment.login} ${mark}`, text);
  }
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  // An entry once from outside stays so: its earlier text was.
  const outside = comment.outside || entry.outside === true;
  const line = (lines[entry.start] as string).replace(
    GITHUB_MARK,
    githubCommentMark(comment.id, outside),
  );
  if (entry.hash === textHash(text)) lines.splice(entry.start, 1, line);
  else {
    const last = entry.end >= lines.length;
    lines.splice(entry.start, entry.end - entry.start, line, "", ...quote(text), "");
    if (last) return `${lines.join("\n").replace(/\n+$/, "")}\n`;
  }
  return lines.join("\n");
}

/** A body whose entry `entry` carries the id of the comment it was posted as. */
export function withPostedMark(body: string, entry: CommentEntry, id: number): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  lines[entry.start] =
    `${(lines[entry.start] as string).trimEnd()} ${githubCommentMark(id, false)}`;
  return lines.join("\n");
}

/**
 * A ticket's body as agents and reviewers read it (§7.5, §14.4): without the
 * comments from outside `[sync] people`.
 */
export function withoutOutsideComments(body: string): string {
  if (!OUTSIDE_MARK.test(body)) return body;
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const outside = commentEntries(body).filter((e) => e.outside);
  for (const entry of outside.reverse()) lines.splice(entry.start, entry.end - entry.start);
  // One that isn't an entry any more, as after a fence someone left open
  // above it, or in a text that quotes a ticket's: its line and its quote.
  const kept: string[] = [];
  let dropping = false;
  for (const line of lines) {
    if (OUTSIDE_MARK.test(line)) dropping = true;
    else if (dropping && !/^\s*(>|$)/.test(line)) dropping = false;
    if (!dropping) kept.push(line);
  }
  return kept.join("\n");
}

/**
 * A ticket's body with the text an issue mirrors replaced by `text`
 * (§14.3), its `## Comments` section kept, at the end.
 */
export function withMirroredText(body: string, text: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const section = commentsSection(lines);
  const own = text.replace(/\n+$/, "");
  if (section.comments === undefined) return own === "" ? "" : `${own}\n`;
  const comments = lines.slice(section.comments, section.end).join("\n").replace(/\n+$/, "");
  return own === "" ? `${comments}\n` : `${own}\n\n${comments}\n`;
}

// ── A comment the board posts (§14.4) ────────────────────────────────────────

const POSTED_MARK = /\n*<!-- herdr-board-comment: ([0-9a-f]{14}) -->\s*$/;
const POSTED_FIRST = /^_Written on the board by [^\n]*_\n+/;

/**
 * The comment the App posts for an entry of the person's: its first line
 * names them, and a hidden last line names the entry, so one whose post was
 * cut short is recognised instead of being posted again.
 */
export function postedComment(entry: Pick<CommentEntry, "text" | "at">, person: string): string {
  return `_Written on the board by ${person}_\n\n${entry.text}\n\n<!-- herdr-board-comment: ${postedId(entry)} -->`;
}

/**
 * The comment on a deleted ticket's issue (§14.5), with the hidden line `id`
 * that says it was made: closing the issue may fail after it.
 */
export function deletedComment(key: string, id: string): string {
  return `${key} was deleted on the board.\n\n<!-- herdr-board-comment: ${id} -->`;
}

/** What {@link postedComment}'s hidden line names an entry by: its time and its text. */
export function postedId(entry: Pick<CommentEntry, "text" | "at">): string {
  return textHash(`${entry.at}\n${entry.text}`);
}

/** The hash of a comment the App posted, as its entry has it ({@link CommentEntry.hash}). */
export function postedHash(body: string): string {
  return textHash(readPostedComment(body).text.replace(/^\n+/, ""));
}

/** A comment the App posted, read back: the entry's text, and the id of its hidden line. */
export function readPostedComment(body: string): { text: string; posted?: string } {
  const text = body.replace(/\r\n?/g, "\n");
  const mark = POSTED_MARK.exec(text);
  return {
    text: text.replace(POSTED_MARK, "").replace(POSTED_FIRST, "").replace(/\s+$/, ""),
    ...(mark ? { posted: mark[1] as string } : {}),
  };
}

// ── Who wrote each entry (§14.4) ─────────────────────────────────────────────

/** Who wrote the change that added an entry: the author of the write (§5.6). */
export type EntryWriter = SeenEntry["by"];

/** The writer a write's author stands for. */
export function writerOf(author: string): EntryWriter {
  if (author === "human" || author === "manual") return "person";
  if (author.startsWith("agent:")) return "run";
  if (author.startsWith("github:")) return "github";
  return "system";
}

/**
 * The entries the sync has seen after a write of `body` by `by`: those it
 * knew, and each new one with who wrote it. One of the person's without a
 * hidden id is to be `post`ed; a posted one whose text the person changed
 * is to be updated, and keeps what GitHub has as `was`. An entry that is being
 * posted stays the same one when it is edited, so its comment is never made
 * twice. `before` is the body the write replaced, when that is known. Returns
 * `seen` itself when nothing is new.
 */
export function seeEntries(
  seen: readonly SeenEntry[],
  body: string,
  by: EntryWriter,
  before?: string,
): readonly SeenEntry[] {
  const entries = commentEntries(body);
  const earlier = before === undefined ? undefined : commentEntries(before);
  const has = (list: readonly CommentEntry[], s: SeenEntry) =>
    list.some((e) => (e.github !== undefined ? e.github === s.github : isEntry(s, e)));
  let next = seen;
  const replace = (known: SeenEntry, changed: SeenEntry) => {
    if (!sameEntry(known, changed)) next = next.map((s) => (s === known ? changed : s));
  };
  // Never sent, and gone: were its text written again, that would be a new entry.
  if (next.some((s) => isUnsent(s) && !has(entries, s))) {
    next = next.filter((s) => !isUnsent(s) || has(entries, s));
  }
  for (const entry of entries) {
    if (entry.github !== undefined) {
      const known = next.find((s) => s.github === entry.github);
      if (known === undefined) {
        next = [...next, { at: entry.at, hash: entry.hash, by: "github", github: entry.github }];
      } else {
        const { posting: _, ...rest } = known;
        replace(known, known.hash === entry.hash ? rest : edited(rest, entry, by));
      }
      continue;
    }
    const known = next.find((s) => isEntry(s, entry));
    const wasThere = earlier === undefined || earlier.some((e) => isEntry(entry, e));
    if (known === undefined || !wasThere) {
      // One being posted, or whose id a write took off, that is gone as it was: this is it.
      const lost = next.filter(
        (s) =>
          s.by === "person" &&
          s !== known &&
          !has(entries, s) &&
          (s.posting !== undefined ||
            (s.github !== undefined && earlier !== undefined && has(earlier, s))),
      );
      const same =
        entry.run === undefined
          ? (lost.find((s) => s.at === entry.at) ?? lost.find((s) => s.hash === entry.hash))
          : undefined;
      if (same) {
        next = next.filter((s) => s === same || s.github !== undefined || !isEntry(s, entry));
        replace(same, { ...edited(same, entry, by), posting: same.posting ?? postedId(entry) });
        continue;
      }
    }
    if (known) {
      // Its own comment's id was taken off, as by a save of an older text: it gets it back.
      if (
        known.by === "person" &&
        known.github !== undefined &&
        known.posting === undefined &&
        !entries.some((e) => e.github === known.github)
      ) {
        replace(known, { ...known, posting: postedId(entry) });
      }
      continue;
    }
    const writer = entry.run !== undefined ? "run" : by;
    next = [
      ...next,
      {
        at: entry.at,
        hash: entry.hash,
        by: writer,
        ...(writer === "person" ? { post: true } : {}),
      },
    ];
  }
  return next;
}

function isEntry(s: Pick<SeenEntry, "at" | "hash">, e: Pick<CommentEntry, "at" | "hash">) {
  return s.at === e.at && s.hash === e.hash;
}

/** One of the person's that no write to GitHub was begun for. */
function isUnsent(s: SeenEntry): boolean {
  return s.by === "person" && s.post === true && s.github === undefined && s.posting === undefined;
}

function sameEntry(a: SeenEntry, b: SeenEntry): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof SeenEntry>;
  return [...keys].every((k) => a[k] === b[k]);
}

/** A seen entry whose text or time `by` changed. */
function edited(known: SeenEntry, entry: CommentEntry, by: EntryWriter): SeenEntry {
  const { post: _, was, ...rest } = known;
  const now: SeenEntry = { ...rest, at: entry.at, hash: entry.hash };
  if (by === "github") {
    // The sync's own write: what GitHub has.
    const { sent: __, writing: ___, ...taken } = now;
    return known.github === undefined ? now : taken;
  }
  // Only the person's own comment is the App's to edit.
  if (known.by !== "person" || entry.outside) return now;
  const post = by === "person" ? { post: true } : {};
  // Not made yet, as far as is known: its answer says what GitHub has.
  if (known.github === undefined) return { ...now, ...post };
  const theirs = was ?? known.hash;
  // Undone: GitHub has this text, unless a write under way changes it.
  if (theirs === now.hash && known.sent === undefined) return now;
  return { ...now, ...post, was: theirs };
}

/**
 * The entries after GitHub answered a write of one of them, the single place
 * that records it (§14.4): `is` finds the entry, whatever its text is by now,
 * and `has` is the hash of the text GitHub was sent. One changed since keeps
 * that as `was`, so the change goes out as an edit of the same comment.
 */
export function answeredEntry(
  seen: readonly SeenEntry[],
  is: (s: SeenEntry) => boolean,
  github: number,
  has: string,
): SeenEntry[] {
  return seen.map((s) => {
    if (!is(s)) return s;
    const { post, was: _, sent: __, writing: ___, ...rest } = s;
    const now = { ...rest, github };
    return s.hash === has ? now : { ...now, ...(post ? { post } : {}), was: has };
  });
}

/** The person's entries still to be posted, or updated, on GitHub (§14.4). */
export function entriesToPost(
  body: string,
  seen: readonly SeenEntry[],
): { entry: CommentEntry; seen: SeenEntry }[] {
  return commentEntries(body).flatMap((entry) => {
    if (entry.run !== undefined || entry.outside) return [];
    const known = seen.find((s) =>
      entry.github !== undefined
        ? s.github === entry.github && s.hash === entry.hash
        : (s.github === undefined || s.posting !== undefined) && isEntry(s, entry),
    );
    return known?.post && known.by === "person" ? [{ entry, seen: known }] : [];
  });
}

/** A body whose posted entries that lack their comment's id have it (§14.4). */
export function withPostedMarks(body: string, seen: readonly SeenEntry[]): string {
  let marked = body;
  for (const s of seen) {
    if (s.posting === undefined || s.github === undefined) continue;
    const entries = commentEntries(marked);
    if (entries.some((e) => e.github === s.github)) continue;
    const entry = entries.find(
      (e) => e.github === undefined && e.run === undefined && isEntry(s, e),
    );
    if (entry) marked = withPostedMark(marked, entry, s.github);
  }
  return marked;
}
