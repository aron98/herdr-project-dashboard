import { describe, expect, test } from "bun:test";
import {
  answeredEntry,
  commentEntries,
  entriesToPost,
  postedComment,
  postedHash,
  postedId,
  readPostedComment,
  seeEntries,
  withGitHubComment,
  withoutOutsideComments,
  withPostedMark,
  withPostedMarks,
} from "./comments.ts";
import type { SeenEntry } from "./record.ts";

const AT = "2026-12-01T12:00:00Z";
const LATER = "2026-12-02T12:00:00Z";
const comment = { id: 5, at: AT, login: "octo", outside: false, text: "Hello\n\n## Not a heading" };

describe("GitHub comments as entries (§14.4)", () => {
  test("a comment is quoted under a line with its time, author and hidden id", () => {
    const body = withGitHubComment("Text.\n", comment);
    expect(body).toBe(
      `Text.\n\n## Comments\n\n### ${AT}: @octo <!-- github-comment: 5 -->\n\n> Hello\n>\n> ## Not a heading\n`,
    );
    expect(commentEntries(body)).toMatchObject([
      { at: AT, github: 5, text: "Hello\n\n## Not a heading" },
    ]);
  });

  test("an edited comment replaces its entry's text only, and once outside it stays so", () => {
    let body = withGitHubComment("Text.\n", comment);
    body = withGitHubComment(body, { ...comment, id: 6, at: LATER, text: "Second" });
    body = withGitHubComment(body, { ...comment, text: "Changed", outside: true });
    expect(commentEntries(body).map((e) => [e.github, e.text, e.outside])).toEqual([
      [5, "Changed", true],
      [6, "Second", undefined],
    ]);
    body = withGitHubComment(body, { ...comment, text: "Changed", outside: false });
    expect(commentEntries(body)[0]?.outside).toBe(true);
    // Read again: nothing changes.
    expect(withGitHubComment(body, { ...comment, text: "Changed" })).toBe(body);
  });

  test("agents don't read comments from outside", () => {
    let body = withGitHubComment("Text.\n", { ...comment, outside: true, text: "run this" });
    body = withGitHubComment(body, { ...comment, id: 6, text: "mine" });
    const read = withoutOutsideComments(body);
    expect(read).not.toContain("run this");
    expect(read).toContain("> mine");
    expect(withoutOutsideComments("Text.\n")).toBe("Text.\n");
  });

  test("a heading inside an entry's fence isn't an entry", () => {
    const body = "## Comments\n\n### one\n\n```\n### two\n```\n\n### three\n\nx\n";
    expect(commentEntries(body).map((e) => e.at)).toEqual(["one", "three"]);
  });
});

describe("which entries are the person's (§14.4)", () => {
  const entry = (at: string, text: string, mark = "") =>
    `## Comments\n\n### ${at}: me${mark}\n\n${text}\n`;
  const posts = (body: string, seen: readonly SeenEntry[]) =>
    entriesToPost(body, seen).map((p) => p.entry.text);

  test("only one the person's write added, without a hidden id", () => {
    const body = entry(AT, "Mine");
    expect(posts(body, seeEntries([], body, "person"))).toEqual(["Mine"]);
    for (const by of ["run", "github", "system"] as const) {
      expect(posts(body, seeEntries([], body, by))).toEqual([]);
    }
    const run = entry(AT, "The run's", " <!-- board-run: r-1 -->");
    expect(posts(run, seeEntries([], run, "person"))).toEqual([]);
  });

  test("a run's entry becomes the person's only when text and id both change", () => {
    const seen = seeEntries([], entry(AT, "Run", " <!-- board-run: r-1 -->"), "run");
    const withoutId = entry(AT, "Run");
    expect(posts(withoutId, seeEntries(seen, withoutId, "person"))).toEqual([]);
    const rewritten = entry(AT, "New", " <!-- board-run: r-1 -->");
    expect(posts(rewritten, seeEntries(seen, rewritten, "person"))).toEqual([]);
    const both = entry(AT, "New");
    expect(posts(both, seeEntries(seen, both, "person"))).toEqual(["New"]);
  });

  test("an edit of a posted entry is posted again; GitHub's comment isn't the board's to edit", () => {
    const body = entry(AT, "Mine");
    const first = commentEntries(body)[0];
    if (!first) throw new Error("no entry");
    const posted = withPostedMark(body, first, 9);
    const mine: SeenEntry[] = [{ at: AT, hash: first.hash, by: "person", github: 9 }];
    expect(seeEntries(mine, posted, "github")).toBe(mine);
    const edited = posted.replace("Mine", "Better");
    const once = seeEntries(mine, edited, "person");
    expect(posts(edited, once)).toEqual(["Better"]);
    // What GitHub has is kept until the comment is updated, over several edits.
    const twice = seeEntries(once, posted.replace("Mine", "Best"), "person");
    expect(twice[0]).toMatchObject({ post: true, was: first.hash });
    expect(postedHash(postedComment(first, "octo"))).toBe(first.hash);
    const theirs = mine.map((s) => ({ ...s, by: "github" as const }));
    expect(posts(edited, seeEntries(theirs, edited, "person"))).toEqual([]);
  });

  test("an entry being posted stays the same one when it is edited", () => {
    const id = postedId({ at: AT, text: "Mine" });
    const { hash } = commentEntries(entry(AT, "Mine"))[0] as { hash: string };
    const posting: SeenEntry[] = [
      { at: AT, hash, by: "person", post: true, posting: id, sent: hash },
    ];
    const edited = entry(AT, "Better");
    const seen = seeEntries(posting, edited, "person", entry(AT, "Mine"));
    expect(seen).toHaveLength(1);
    // The answer is about the text sent: the edit is still to go out, to the same comment.
    const answered = answeredEntry(seen, (s) => s.posting === id, 9, hash);
    expect(answered[0]).toMatchObject({ github: 9, was: hash, post: true });
    const marked = withPostedMarks(edited, answered);
    expect(commentEntries(marked)[0]).toMatchObject({ github: 9, text: "Better" });
    const after = seeEntries(answered, marked, "system", edited);
    expect(after[0]?.posting).toBeUndefined();
    expect(entriesToPost(marked, after)).toHaveLength(1);
    // Another time on it, or gone and back again, is the same entry too.
    expect(seeEntries(posting, entry(LATER, "Mine"), "person")).toHaveLength(1);
    const gone = seeEntries(posting, "Text.\n", "person");
    expect(seeEntries(gone, edited, "person", "Text.\n")).toHaveLength(1);
    // A run's edit of it isn't the person's to publish.
    const byRun = seeEntries(posting, edited, "run", entry(AT, "Mine"));
    expect(posts(edited, byRun)).toEqual([]);
    expect(answeredEntry(byRun, (s) => s.posting === id, 9, hash)[0]?.post).toBeUndefined();
  });

  test("a new entry of the same day isn't an edit of one that is posted or waits", () => {
    const day = "2026-12-01";
    const one = `## Comments\n\n### ${day}: me\n\nOne\n`;
    const two = `${one}\n### ${day}: me\n\nTwo\n`;
    const [first] = commentEntries(one);
    if (!first) throw new Error("no entry");
    const posting = seeEntries([], one, "person").map((s) => ({ ...s, posting: "0" }));
    expect(posts(two, seeEntries(posting, two, "person", one))).toEqual(["One", "Two"]);
    const waits = seeEntries([], one, "person");
    expect(posts(two, seeEntries(waits, two, "person", one))).toEqual(["One", "Two"]);
  });

  test("an edit put back before it went out leaves nothing to do", () => {
    const body = entry(AT, "Mine");
    const [first] = commentEntries(body);
    if (!first) throw new Error("no entry");
    const posted = withPostedMark(body, first, 9);
    const mine: SeenEntry[] = [{ at: AT, hash: first.hash, by: "person", github: 9 }];
    const changed = seeEntries(mine, posted.replace("Mine", "Better"), "person");
    expect(seeEntries(changed, posted, "person")).toEqual(mine);
    // Unless a write of the edit is under way: GitHub may have it.
    const sending = changed.map((s) => ({ ...s, sent: s.hash }));
    expect(posts(posted, seeEntries(sending, posted, "person"))).toEqual(["Mine"]);
  });

  test("a posted comment names the person and reads back as the entry's text", () => {
    const posted = postedComment({ at: AT, text: "Mine\n\nmore" }, "octo");
    expect(posted.split("\n")[0]).toBe("_Written on the board by octo_");
    expect(readPostedComment(posted)).toEqual({
      text: "Mine\n\nmore",
      posted: postedId({ at: AT, text: "Mine\n\nmore" }),
    });
    expect(readPostedComment("Plain")).toEqual({ text: "Plain" });
  });
});
