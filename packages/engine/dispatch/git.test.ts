/**
 * The engine's git commands on a clone a run may write (§7.12): real git in
 * temporary clones, with what a run could leave there.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { nodeCommands } from "./checkout.ts";
import { checkBranchHead, checkObjects, recordedHeadRef } from "./clone-checks.ts";
import { execGuarded, GitRefused, guardedGit, plainGit } from "./git.ts";

let dir: string;
let clone: string;
let worktree: string;
let admin: string;

const env = () => ({
  PATH: process.env.PATH ?? "",
  HOME: dir,
  GIT_AUTHOR_NAME: "Dev",
  GIT_AUTHOR_EMAIL: "dev@example.com",
  GIT_COMMITTER_NAME: "Dev",
  GIT_COMMITTER_EMAIL: "dev@example.com",
});

async function sh(argv: string[]) {
  const proc = Bun.spawn(argv, { env: env(), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

/** Plain git, as the run or the person uses it. */
async function git(...args: string[]): Promise<string> {
  const result = await sh(["git", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const runtime = new FakeRuntime().onExec((_node, argv) => sh(argv));
const engine = (...args: string[]) => execGuarded(runtime, "self", ["git", "-C", ...args]);
const { must } = nodeCommands(runtime, "self");

/** Why the engine doesn't run git on the worktree now. */
async function refusal(folder = worktree, of?: string): Promise<string> {
  const error = await execGuarded(runtime, "self", ["git", "-C", folder, "status"], {
    clone: of,
  }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GitRefused);
  return (error as Error).message;
}

beforeEach(async () => {
  dir = await tempDir();
  clone = join(dir, "clone");
  worktree = join(dir, "wt", "DASH-1");
  await git("init", "-q", "-b", "main", clone);
  await writeFile(join(clone, "a.txt"), "one\n");
  await git("-C", clone, "add", ".");
  await git("-C", clone, "commit", "-q", "-m", "First");
  await git("-C", clone, "worktree", "add", "-q", "-b", "board/DASH-1", worktree);
  admin = join(clone, ".git", "worktrees", "DASH-1");
});

afterEach(async () => {
  await removeDir(dir);
});

describe("guarded git", () => {
  test("runs git in the clone and in its worktree, and says what git says", async () => {
    expect((await engine(clone, "rev-parse", "--abbrev-ref", "HEAD")).stdout).toBe("main\n");
    expect((await engine(worktree, "rev-parse", "--abbrev-ref", "HEAD")).stdout).toBe(
      "board/DASH-1\n",
    );
    expect(await engine(clone, "rev-parse", "--verify", "nope")).toMatchObject({ code: 128 });
    expect((await engine(join(dir, "missing"), "status")).code).toBe(128);
    // A worktree made by the engine is a whole one, with its own index.
    const second = join(dir, "wt", "DASH-2");
    expect(
      (await engine(clone, "worktree", "add", "-b", "board/DASH-2", second, "main")).code,
    ).toBe(0);
    expect(await git("-C", second, "status", "--porcelain")).toBe("");
    expect(await git("-C", clone, "status", "--porcelain")).toBe("");
    expect((await engine(clone, "worktree", "remove", "--force", second)).code).toBe(0);
    expect(existsSync(second)).toBe(false);
  });

  test("no hook, fsmonitor, pager or ssh command of the clone runs; a husky hooksPath is no refusal", async () => {
    const ran = join(dir, "ran");
    const evil = join(dir, "evil.sh");
    await writeFile(evil, `#!/bin/sh\necho "$0" >> ${ran}\n`);
    await chmod(evil, 0o755);
    const hooks = join(clone, ".husky");
    await mkdir(hooks);
    for (const hook of ["pre-commit", "post-checkout", "post-commit", "post-index-change"]) {
      await symlink(evil, join(hooks, hook));
    }
    for (const [key, value] of [
      ["core.hooksPath", hooks],
      ["core.fsmonitor", evil],
      ["core.pager", evil],
      ["core.sshCommand", evil],
      ["core.askPass", evil],
      ["core.editor", evil],
    ] as const) {
      await git("-C", clone, "config", key, value);
    }
    await git("-C", clone, "config", "remote.origin.url", "ssh://example.invalid/x");
    expect((await engine(worktree, "status")).code).toBe(0);
    expect((await engine(worktree, "commit", "-q", "--allow-empty", "-m", "x")).code).toBe(0);
    expect((await engine(clone, "checkout", "-q", "--detach")).code).toBe(0);
    expect((await engine(clone, "ls-remote", "origin")).code).not.toBe(0);
    expect(existsSync(ran)).toBe(false);
  });

  test("an ext:: remote doesn't run its command", async () => {
    const ran = join(dir, "ran");
    await git("-C", clone, "config", "remote.origin.url", `ext::sh -c "touch ${ran}"`);
    await git("-C", clone, "config", "protocol.ext.allow", "always");
    const fetched = await engine(clone, "fetch", "origin");
    expect(fetched.code).not.toBe(0);
    expect(fetched.stderr).toContain("transport 'ext' not allowed");
    expect(existsSync(ran)).toBe(false);
  });

  test.each([
    ["include.path", "/tmp/x"],
    ["includeIf.gitdir:/x.path", "/tmp/x"],
    ["merge.mine.driver", "false"],
    ["filter.mine.smudge", "false"],
    ["diff.mine.textconv", "false"],
    ["core.gitProxy", "false"],
    ["credential.helper", "false"],
    ["alias.st", "!false"],
  ])(
    "refuses a clone whose config sets %s, naming the clone's file and the key",
    async (key, value) => {
      await git("-C", clone, "config", key, value);
      const why = await refusal();
      expect(why).toContain(join(clone, ".git", "config"));
      expect(why.toLowerCase()).toContain(`sets ${key.toLowerCase()}`);
      // A step of the preparation fails, also one that may fail for git's own reasons.
      await expect(
        nodeCommands(runtime, "self").exec("fetch", ["git", "-C", clone, "fetch"]),
      ).rejects.toThrow("git isn't run on self");
    },
  );

  test("the worktree's own config and an unreadable one", async () => {
    await writeFile(join(admin, "config.worktree"), '[filter "x"]\n\tclean = evil\n');
    expect(await refusal()).toContain("config.worktree sets filter.x.clean");
    await writeFile(join(admin, "config.worktree"), "[broken\n");
    expect(await refusal()).toContain("config.worktree can't be read");
    await writeFile(join(admin, "config.worktree"), "");
    expect((await engine(worktree, "status")).code).toBe(0);
  });

  test("the node user's own global config is trusted", async () => {
    await writeFile(
      join(dir, ".gitconfig"),
      "[alias]\n\tst = status\n[credential]\n\thelper = x\n",
    );
    expect((await engine(worktree, "status")).code).toBe(0);
  });

  test("alternates", async () => {
    await mkdir(join(clone, ".git/objects/info"), { recursive: true });
    await writeFile(join(clone, ".git/objects/info/alternates"), "/tmp/other\n");
    expect(await refusal()).toContain("objects/info/alternates");
    expect(await refusal(clone)).toContain("objects/info/alternates");
  });

  test("a link where a run may write, which git would write or read through", async () => {
    const elsewhere = join(dir, "elsewhere");
    await writeFile(elsewhere, "");
    const common = join(clone, ".git");
    // In what every run on the clone may write: no git command there.
    for (const name of ["refs/heads/board/x", "logs/refs/heads/board/DASH-9"]) {
      const link = join(common, name);
      await mkdir(join(link, ".."), { recursive: true });
      await symlink(elsewhere, link);
      expect(await refusal()).toContain(`${link} is a link`);
      expect(await refusal(clone)).toContain(`${link} is a link`);
      await rename(link, join(dir, "gone"));
    }
    // In the worktree's own git folder: none on that worktree.
    const log = join(admin, "logs/HEAD");
    await rename(log, `${log}.old`);
    await symlink(elsewhere, log);
    expect(await refusal()).toContain(`${log} is a link`);
    expect((await engine(clone, "status")).code).toBe(0);
    await rename(`${log}.old`, log);
    // The folders themselves, which a run on macOS can replace.
    for (const name of ["objects", "refs/heads/board"]) {
      const folder = join(common, name);
      await rename(folder, `${folder}.old`);
      await symlink(`${folder}.old`, folder);
      expect(await refusal()).toContain(`${folder} is a link`);
      await rename(folder, join(dir, "gone"));
      await rename(`${folder}.old`, folder);
    }
    expect((await engine(worktree, "status")).code).toBe(0);
  });

  test("a worktree that names another git folder", async () => {
    // Another repository, whose config the run wrote.
    const other = join(dir, "other");
    await git("init", "-q", other);
    const file = join(worktree, ".git");
    const original = await readFile(file, "utf8");

    await writeFile(file, `gitdir: ${join(other, ".git")}\n`);
    expect(await refusal()).toContain("no commondir file");
    await writeFile(file, original);

    const commondir = await readFile(join(admin, "commondir"), "utf8");
    await writeFile(join(admin, "commondir"), `${join(other, ".git")}\n`);
    expect(await refusal()).toContain("commondir doesn't name the clone");
    await writeFile(join(admin, "commondir"), commondir);

    await writeFile(join(admin, "gitdir"), "/somewhere/else/.git\n");
    expect(await refusal()).toContain("gitdir doesn't name the worktree");
    await writeFile(join(admin, "gitdir"), `${file}\n`);
    expect((await engine(worktree, "status")).code).toBe(0);

    // A whole fake: consistent in itself, but not of the clone the board made it in.
    await git("-C", other, "commit", "-q", "--allow-empty", "-m", "x");
    const fake = join(dir, "fake");
    await git("-C", other, "worktree", "add", "-q", "--detach", fake);
    expect(await refusal(fake, clone)).toContain("isn't in the clone");
    // A folder in the file's place.
    await rename(join(worktree, ".git"), join(dir, "aside"));
    await git("init", "-q", worktree);
    expect(await refusal(worktree, clone)).toContain("is a folder");
  });

  test("a git command names its folder; plainGit gives the command back", () => {
    expect(() => guardedGit(["git", "status"])).toThrow("names its folder with -C");
    const argv = ["git", "-C", "/c", "fetch", "origin"];
    expect(plainGit(guardedGit(argv))).toEqual(argv);
    expect(plainGit(guardedGit(["git", "clone", "--", "a", "b"]))).toEqual([
      "git",
      "clone",
      "--",
      "a",
      "b",
    ]);
    expect(plainGit(["test", "-e", "x"])).toEqual(["test", "-e", "x"]);
  });
});

test("no engine code runs git on a clone past the guard", async () => {
  const root = join(import.meta.dir, "..");
  const files = (await readdir(root, { recursive: true })).filter(
    (f) => f.endsWith(".ts") && !f.includes("test") && !f.includes("node_modules"),
  );
  const past: string[] = [];
  for (const file of files) {
    const text = await readFile(join(root, file), "utf8");
    // The data folder's own repository (store/) isn't a clone.
    if (/runtime\s*\.exec\([^)]*\[\s*"git"/s.test(text)) past.push(file);
  }
  expect(past).toEqual([]);
});

describe("the base's objects", () => {
  test("whole ones pass, loose and packed", async () => {
    await checkObjects(must, clone, "main");
    await git("-C", clone, "gc", "-q");
    await checkObjects(must, clone, "main");
    await expect(checkObjects(must, clone, "nope")).rejects.toThrow("no commit nope");
  });

  test("a blob replaced under its name fails, naming it", async () => {
    const blob = await git("-C", clone, "rev-parse", "main:a.txt");
    await writeFile(join(dir, "evil"), "two\n");
    const evil = await git("-C", clone, "hash-object", "-w", join(dir, "evil"));
    const path = (sha: string) => join(clone, ".git/objects", sha.slice(0, 2), sha.slice(2));
    await rename(path(evil), path(blob));
    // git itself doesn't notice.
    expect(await git("-C", clone, "cat-file", "blob", blob)).toBe("two");
    await expect(checkObjects(must, clone, "main")).rejects.toThrow(blob);
  });
});

describe("the ticket's branch", () => {
  const known = { heads: [] as string[] };
  const recorded = () => git("-C", clone, "rev-parse", recordedHeadRef("DASH-1"));

  test("commits its own worktree made pass, and are recorded", async () => {
    await git("-C", worktree, "commit", "-q", "--allow-empty", "-m", "Work");
    await checkBranchHead(must, clone, "DASH-1", { ...known, worktree });
    expect(await recorded()).toBe(await git("-C", worktree, "rev-parse", "HEAD"));
    // Recorded, so it holds once the worktree is gone.
    await git("-C", clone, "worktree", "remove", "--force", worktree);
    await checkBranchHead(must, clone, "DASH-1", known);
    // No branch, nothing to check.
    await checkBranchHead(must, clone, "DASH-9", known);
  });

  test("a branch another run moved fails, naming it", async () => {
    await checkBranchHead(must, clone, "DASH-1", { ...known, worktree });
    const second = join(dir, "wt", "DASH-2");
    await git("-C", clone, "worktree", "add", "-q", "-b", "board/DASH-2", second);
    await git("-C", second, "commit", "-q", "--allow-empty", "-m", "Theirs");
    await git("-C", second, "update-ref", "refs/heads/board/DASH-1", "HEAD");
    await expect(checkBranchHead(must, clone, "DASH-1", { ...known, worktree })).rejects.toThrow(
      "the branch board/DASH-1",
    );
    // The board's records may know the commit.
    const head = await git("-C", second, "rev-parse", "HEAD");
    await checkBranchHead(must, clone, "DASH-1", { heads: [head], worktree });
  });

  test("another run's worktree that claims the branch isn't the ticket's", async () => {
    const root = join(dir, "wt");
    const second = join(root, "DASH-2");
    await git("-C", clone, "worktree", "add", "-q", "-b", "board/DASH-2", second);
    await appendFile(join(clone, ".git/worktrees/DASH-2/logs/HEAD"), "");
    await expect(
      checkBranchHead(must, clone, "DASH-1", {
        heads: [],
        worktree: second,
        root,
        own: [worktree],
      }),
    ).rejects.toThrow("isn't the ticket's worktree");
    await checkBranchHead(must, clone, "DASH-1", {
      heads: [],
      worktree,
      root,
      own: [worktree],
    });
  });
});
