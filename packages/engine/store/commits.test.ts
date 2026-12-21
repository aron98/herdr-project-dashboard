import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commitMessage, History, isAuthor, ticketOfPath } from "./commits.ts";
import { git } from "./git.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

let dir: string;
let history: History | undefined;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await history?.close();
  history = undefined;
  await removeDir(dir);
});

async function put(path: string, text: string): Promise<void> {
  await mkdir(join(dir, path, ".."), { recursive: true });
  await writeFile(join(dir, path), text);
}

/** Commit messages, newest first. */
async function messages(): Promise<string[]> {
  const out = await git(dir, ["log", "--format=%B%x00"]).catch(() => "");
  return out
    .split("\0")
    .map((m) => m.trim())
    .filter((m) => m !== "");
}

async function open(interval = 60_000, onManual?: (paths: string[]) => void): Promise<History> {
  history = await History.open({ root: dir, interval, onManual });
  return history;
}

describe("History", () => {
  test("makes the folder a git repository with the engine as committer", async () => {
    const h = await open();
    await put("projects/dash/tickets/DASH-1.md", "one");
    h.record({ path: "projects/dash/tickets/DASH-1.md", author: "human" });
    await h.flush();
    const who = await git(dir, ["log", "-1", "--format=%an <%ae>|%cn"]);
    expect(who.trim()).toBe("herdr-board <herdr-board@localhost>|herdr-board");
  });

  test("batches changes into at most one commit per interval", async () => {
    const h = await open(250);
    for (const n of [1, 2, 3]) {
      await put(`projects/dash/tickets/DASH-${n}.md`, `t${n}`);
      h.record({ path: `projects/dash/tickets/DASH-${n}.md`, author: "human" });
      await Bun.sleep(30);
    }
    expect(await messages()).toEqual([]);
    await Bun.sleep(400);
    expect(await messages()).toEqual([
      "Update DASH-1, DASH-2, DASH-3\n\nDASH-1: human\nDASH-2: human\nDASH-3: human",
    ]);

    // A change after the commit starts a new batch.
    await put("projects/dash/tickets/DASH-4.md", "t4");
    h.record({ path: "projects/dash/tickets/DASH-4.md", author: "system" });
    await Bun.sleep(100);
    expect(await messages()).toHaveLength(1);
    await Bun.sleep(400);
    expect((await messages())[0]).toBe("Update DASH-4\n\nDASH-4: system");
  });

  test("names every author of a ticket, and the ticket of a review or counter change", async () => {
    const h = await open();
    await put("projects/dash/tickets/DASH-7.md", "a");
    await put("projects/dash/reviews/DASH-7/round-1.json", "{}");
    await put("projects/dash/key-counter", "7\n");
    await put("projects/dash/tickets/DASH-42.md", "b");
    h.record({ path: "projects/dash/tickets/DASH-7.md", author: "human" });
    h.record({ path: "projects/dash/tickets/DASH-7.md", author: "agent:r-12" });
    h.record({ path: "projects/dash/tickets/DASH-7.md", author: "human" });
    h.record({ path: "projects/dash/reviews/DASH-7/round-1.json", author: "agent:r-13" });
    h.record({ path: "projects/dash/key-counter", author: "system", ticket: "DASH-42" });
    h.record({ path: "projects/dash/tickets/DASH-42.md", author: "system" });
    const summary = await h.flush();
    expect(summary?.message).toBe(
      "Update DASH-7, DASH-42\n\nDASH-7: human, agent:r-12, agent:r-13\nDASH-42: system\n",
    );
    expect((await messages())[0]).toBe(summary?.message.trim() as string);
  });

  test("commits unrecorded changes as manual and reports them", async () => {
    const seen: string[][] = [];
    const h = await open(60_000, (paths) => {
      seen.push(paths);
    });
    await put("projects/dash/tickets/DASH-1.md", "engine");
    await put("projects/dash/project.toml", "by hand");
    h.record({ path: "projects/dash/tickets/DASH-1.md", author: "human" });
    const summary = await h.flush();
    expect(summary?.message).toBe(
      "Update DASH-1\n\nDASH-1: human\nprojects/dash/project.toml: manual\n",
    );
    expect(seen).toEqual([["projects/dash/project.toml"]]);
  });

  test("commits a deletion, and nothing when nothing changed", async () => {
    const h = await open();
    await put("projects/dash/tickets/DASH-1.md", "x");
    expect(await h.flush()).toBeDefined();
    // Recorded but unchanged: no commit, and the record is dropped.
    h.record({ path: "projects/dash/tickets/DASH-1.md", author: "human" });
    expect(await h.flush()).toBeUndefined();
    await removeDir(join(dir, "projects/dash/tickets/DASH-1.md"));
    expect((await h.flush())?.message).toBe("Update DASH-1\n\nDASH-1: manual\n");
    expect(await messages()).toHaveLength(2);
  });

  test("never commits runtime/ or temporary files", async () => {
    await put(".gitignore", "runtime/\n.*.board-tmp\n");
    const h = await open();
    await put("runtime/runs.jsonl", "{}");
    await put("projects/dash/tickets/.DASH-1.md.ab12.board-tmp", "half");
    const summary = await h.flush();
    expect(summary?.paths).toEqual([".gitignore"]);
  });

  test("ignores the person's git config, such as commit signing", async () => {
    await git(dir, ["init", "--quiet"]);
    await git(dir, ["config", "commit.gpgsign", "true"]).catch(() => {});
    await git(dir, ["config", "gpg.program", "false"]);
    const h = await open();
    await put("projects/dash/tickets/DASH-1.md", "x");
    expect(await h.flush()).toBeDefined();
  });

  test("keeps changes when a commit fails and commits them later", async () => {
    const h = await open();
    await put("projects/dash/tickets/DASH-1.md", "x");
    h.record({ path: "projects/dash/tickets/DASH-1.md", author: "human" });
    // A stale index lock makes git refuse to stage.
    await writeFile(join(dir, ".git", "index.lock"), "");
    await expect(h.flush()).rejects.toThrow("git add failed");
    expect(h.lastError).toBeDefined();
    await removeDir(join(dir, ".git", "index.lock"));
    expect((await h.flush())?.message).toBe("Update DASH-1\n\nDASH-1: human\n");
    expect(h.lastError).toBeUndefined();
  });

  test("a write in progress is staged with its record, never without", async () => {
    const h = await open();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const path = "projects/dash/tickets/DASH-1.md";
    const writing = h.write(
      () => [{ path, author: "agent:r-1" }],
      async () => {
        await put(path, "x");
        await held;
      },
    );
    await Bun.sleep(20);
    const flushing = h.flush();
    await Bun.sleep(50);
    release();
    await writing;
    expect((await flushing)?.message).toBe("Update DASH-1\n\nDASH-1: agent:r-1\n");
  });
});

describe("History.exclusive", () => {
  test("waits for writes under way, and holds new ones until it is done", async () => {
    const h = await open();
    const events: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = h.write(
      () => [],
      async () => {
        await held;
        events.push("first write done");
      },
    );
    await Bun.sleep(10);
    const looking = h.exclusive(async () => {
      events.push("exclusive starts");
      await Bun.sleep(30);
      events.push("exclusive ends");
    });
    await Bun.sleep(10);
    const second = h.write(
      () => [],
      async () => {
        events.push("second write");
      },
    );
    await Bun.sleep(10);
    expect(events).toEqual([]);
    release();
    await Promise.all([first, looking, second]);
    expect(events).toEqual([
      "first write done",
      "exclusive starts",
      "exclusive ends",
      "second write",
    ]);
  });

  test("stop() cancels a pending commit without committing", async () => {
    const h = await open(30);
    await put("projects/dash/tickets/DASH-1.md", "x");
    h.record({ path: "projects/dash/tickets/DASH-1.md", author: "human" });
    h.stop();
    await Bun.sleep(100);
    expect(await messages()).toEqual([]);
    history = undefined;
  });
});

describe("commit messages", () => {
  test("give a count for many tickets and name a lone file", () => {
    const many = Array.from({ length: 6 }, (_, i) => ({
      path: `projects/dash/tickets/DASH-${i + 1}.md`,
      authors: ["human" as const],
      ticket: `DASH-${i + 1}`,
    }));
    expect(commitMessage(many).split("\n")[0]).toBe("Update 6 tickets");
    expect(commitMessage([{ path: ".gitignore", authors: ["system"] }])).toBe(
      "Update .gitignore\n\n.gitignore: system\n",
    );
    expect(
      commitMessage([
        { path: "a", authors: ["manual"] },
        { path: "b", authors: ["manual"] },
      ]).split("\n")[0],
    ).toBe("Update 2 files");
  });

  test("find a path's ticket and check authors", () => {
    expect(ticketOfPath("projects/dash/tickets/DASH-3.md")).toBe("DASH-3");
    expect(ticketOfPath("projects/dash/reviews/DASH-3/round-1.json")).toBe("DASH-3");
    expect(ticketOfPath("projects/dash/project.toml")).toBeUndefined();
    expect(isAuthor("agent:r-12")).toBe(true);
    expect(isAuthor("manual")).toBe(true);
    expect(isAuthor("agent:")).toBe(false);
    expect(isAuthor("robot")).toBe(false);
    expect(isAuthor("github:octocat")).toBe(true);
    expect(isAuthor("github:board-app[bot]")).toBe(true);
    expect(isAuthor("github:")).toBe(false);
  });
});
