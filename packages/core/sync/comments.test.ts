import { describe, expect, test } from "bun:test";
import {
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
