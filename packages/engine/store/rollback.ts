/**
 * Putting the data folder back when an update that migrated it is rolled
 * back (spec §4.6, Data folder migrations). The previous engine does it,
 * from its own binary, before it opens the folder again: it needs nothing
 * from the new engine but the commits a migration makes.
 */
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Author, commitMessage, ticketOfPath } from "./commits.ts";
import { commitStaged, git, stageAll } from "./git.ts";
import { isNotFound } from "./keys.ts";
import { DataFolder } from "./layout.ts";
import { acquireEngineLock } from "./lock.ts";
import {
  BEFORE_STEP_PREFIX,
  DATA_FORMAT,
  FIRST_DATA_FORMAT,
  readDataFormat,
  STEP_PREFIX,
  stepCommitMessage,
} from "./migrate.ts";
import { canRead } from "./readable.ts";

/** The branch the migrated state is kept on. */
export function rollbackBranch(version: string): string {
  return `update-rollback/v${version}`;
}

/** How the subjects of the rollback's own commits begin. */
const LAST_STATE_PREFIX = "Data folder before the rollback of ";
const CARRIED_PREFIX = "Hand edits kept in the rollback of ";

export interface DataRollback {
  /** The commit the folder is back at: the one before the first step. */
  commit: string;
  /** Files edited by hand after the migration, whose edits are in the folder again. */
  carried: string[];
  /**
   * Files changed after the migration that are only on the branch: rewritten
   * by the migration too, changed by nobody knows whom, or made by hand in a
   * form this engine can't read.
   */
  setAside: string[];
  /** The branch the migrated state is on; `undefined` when nothing had changed. */
  branch?: string;
}

/**
 * Restores the folder to the commit made before the first migration step
 * the new engine ran, if it ran one: the first `Before data format step`
 * commit after `head`, the folder's last commit before the switch. What the
 * folder holds now, uncommitted changes included, stays on the branch
 * {@link rollbackBranch}. A file edited by hand since then keeps its edit if
 * the migration left that file alone and this engine can read it ({@link
 * changedSince}). The `runtime/`
 * files the steps copied go back too.
 * Resolves with `undefined` when nothing was migrated. Running it again
 * after it was cut short finishes it.
 *
 * `format` is the newest data format the previous engine understands.
 */
export async function restoreBeforeMigration(
  dataDir: string,
  options: { head: string | null; version: string; format?: number },
): Promise<DataRollback | undefined> {
  const folder = new DataFolder(dataDir);
  const format = options.format ?? DATA_FORMAT;
  const lock = acquireEngineLock(folder.lock);
  try {
    const before = await firstStepCommit(folder, options.head);
    if (before === undefined) {
      const recorded = (await readDataFormat(folder)) ?? FIRST_DATA_FORMAT;
      if (recorded > format) {
        throw new Error(
          `the data folder ${folder.root} is at data format ${recorded}, newer than ${format}, ` +
            "and its history has no commit from before that migration",
        );
      }
      return undefined;
    }
    const name = rollbackBranch(options.version);
    // Cut short after the folder went back: what it holds now stays.
    const done = (await isRestored(folder, before))
      ? await keepBranch(folder, name, before, before)
      : undefined;
    let branch = done;
    if (done === undefined) {
      const staged = await stageAll(folder.root);
      if (staged.length > 0) {
        await commitStaged(
          folder.root,
          stepCommitMessage(`${LAST_STATE_PREFIX}v${options.version}`, staged),
        );
      }
      const now = (await git(folder.root, ["rev-parse", "HEAD"])).trim();
      branch = await keepBranch(folder, name, now, before);
    }
    let { carried, setAside } =
      branch === undefined
        ? { carried: [], setAside: [] }
        : await changedSince(folder, before, branch);
    if (done === undefined) {
      let target = before;
      if (branch !== undefined && carried.length > 0) {
        try {
          target = await commitCarried(folder, before, branch, carried, options.version);
        } catch (error) {
          // Going back matters more; the edits are on the branch.
          console.error(`board-engine: can't carry hand edits back: ${String(error)}`);
          setAside = [...setAside, ...carried].sort();
          carried = [];
        }
      }
      await git(folder.root, ["reset", "--quiet", "--hard", target]);
    }
    await restoreRuntimeCopies(folder.runtime, format);
    return { commit: before, carried, setAside, ...(branch !== undefined ? { branch } : {}) };
  } finally {
    lock.release();
  }
}

/** The oldest commit after `head` that a migration step made before it ran. */
async function firstStepCommit(
  folder: DataFolder,
  head: string | null,
): Promise<string | undefined> {
  const out = await git(folder.root, [
    "log",
    "--reverse",
    "--format=%H %s",
    head === null ? "HEAD" : `${head}..HEAD`,
  ]).catch((error) => {
    // A folder without any commit wasn't migrated.
    if (head === null) return "";
    throw error;
  });
  for (const line of out.split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0 && line.slice(at + 1).startsWith(BEFORE_STEP_PREFIX)) return line.slice(0, at);
  }
  return undefined;
}

/** Whether the folder is at `before`, or at the commit with the hand edits on top of it. */
async function isRestored(folder: DataFolder, before: string): Promise<boolean> {
  const out = await git(folder.root, ["log", "-1", "--format=%H%n%P%n%s"]);
  const [commit, parent, subject] = out.split("\n");
  return commit === before || (parent === before && subject?.startsWith(CARRIED_PREFIX) === true);
}

/**
 * What changed on `branch` after the migration was done, but for the
 * engine's own housekeeping, which the previous engine does itself. An edit
 * can be carried back when every commit that has it says it was made by hand,
 * the migration left the file as it was, and this engine can read what it
 * holds: a file made by hand meanwhile may be in the new format, which the
 * migration says nothing about. Of a migration that wasn't finished nothing is
 * known: a half-done step's changes look like edits.
 */
async function changedSince(
  folder: DataFolder,
  before: string,
  branch: string,
): Promise<{ carried: string[]; setAside: string[] }> {
  const carried: string[] = [];
  const setAside: string[] = [];
  const log = await git(folder.root, ["log", "--format=%H %s", `${before}..${branch}`]);
  const later: { commit: string; subject: string }[] = [];
  let migrated: string | undefined;
  for (const line of log.split("\n")) {
    const commit = line.slice(0, line.indexOf(" "));
    const subject = line.slice(commit.length + 1);
    if (subject.startsWith(BEFORE_STEP_PREFIX)) break;
    if (subject.startsWith(STEP_PREFIX)) {
      migrated = commit;
      break;
    }
    if (commit !== "") later.push({ commit, subject });
  }
  if (migrated === undefined) return { carried, setAside };

  const authors = new Map<string, Set<Author | "unknown">>();
  for (const { commit, subject } of later) {
    const body = (await git(folder.root, ["log", "-1", "--format=%b", commit])).split("\n");
    const lines = body.filter((line) => line !== "");
    // A key counter is listed under the ticket that raised it, not its path.
    const allManual = lines.length > 0 && lines.every((line) => line.endsWith(": manual"));
    for (const path of await changedPaths(folder, `${commit}^`, commit)) {
      const by = authors.get(path) ?? new Set();
      authors.set(path, by);
      const label = `${ticketOfPath(path) ?? path}: `;
      const line = lines.find((l) => l.startsWith(label));
      // Found uncommitted: nobody recorded whose it was.
      if (subject.startsWith(LAST_STATE_PREFIX)) by.add("unknown");
      else if (line === undefined) by.add(allManual ? "manual" : "unknown");
      else for (const author of line.slice(label.length).split(", ")) by.add(author as Author);
    }
  }
  const byMigration = new Set(await changedPaths(folder, before, migrated));
  for (const path of await changedPaths(folder, migrated, branch)) {
    const by = [...(authors.get(path) ?? ["unknown"])];
    if (by.every((author) => author === "system")) continue;
    const safe =
      by.every((author) => author === "manual") &&
      !byMigration.has(path) &&
      (await readableAt(folder, branch, path));
    (safe ? carried : setAside).push(path);
  }
  return { carried, setAside };
}

/** Whether this engine can read the file at `path` on `branch`; one removed there is no problem. */
async function readableAt(folder: DataFolder, branch: string, path: string): Promise<boolean> {
  const { root } = folder;
  if ((await git(root, ["ls-tree", "-z", "--name-only", branch, "--", path])) === "") return true;
  return canRead(path, await git(root, ["show", `${branch}:${path}`]));
}

async function changedPaths(folder: DataFolder, from: string, to: string): Promise<string[]> {
  const out = await git(folder.root, ["diff", "--name-only", "--no-renames", "-z", from, to]);
  return out.split("\0").filter((path) => path !== "");
}

/** Commits `paths` as `branch` has them on top of `before`; the folder itself isn't touched. */
async function commitCarried(
  folder: DataFolder,
  before: string,
  branch: string,
  paths: readonly string[],
  version: string,
): Promise<string> {
  const { root } = folder;
  const files = new Map<string, string>();
  for (const entry of (await git(root, ["ls-tree", "-r", "-z", branch])).split("\0")) {
    const tab = entry.indexOf("\t");
    const [mode, , blob] = entry.slice(0, tab).split(" ");
    if (tab > 0) files.set(entry.slice(tab + 1), `${mode} ${blob}\t`);
  }
  const removed = `0 ${"0".repeat(before.length)}\t`;
  // Removals first: a file may be where a folder was.
  const index = [...paths]
    .sort((a, b) => Number(files.has(a)) - Number(files.has(b)))
    .map((path) => `${files.get(path) ?? removed}${path}\0`)
    .join("");
  const body = commitMessage(
    paths.map((path) => ({ path, authors: ["manual"], ticket: ticketOfPath(path) })),
  );
  const message = `${CARRIED_PREFIX}v${version}${body.slice(body.indexOf("\n"))}`;
  try {
    await git(root, ["read-tree", before]);
    await git(root, ["update-index", "-z", "--index-info"], index);
    const tree = (await git(root, ["write-tree"])).trim();
    return (await git(root, ["commit-tree", tree, "-p", before], message)).trim();
  } finally {
    // The index is the folder's again, so the reset removes what only it has.
    await git(root, ["read-tree", "HEAD"]);
  }
}

/**
 * Keeps `now` on `name`, or on `name-2`… when an earlier rollback of the
 * same version has another state there. When the folder is at `before`
 * already (this was cut short, or no step changed anything), nothing new is
 * kept, and the branch is the one an earlier try made.
 */
async function keepBranch(
  folder: DataFolder,
  name: string,
  now: string,
  before: string,
): Promise<string | undefined> {
  const at = async (branch: string) =>
    (
      await git(folder.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(
        () => "",
      )
    ).trim();
  let last: string | undefined;
  for (let i = 1; ; i++) {
    const branch = i === 1 ? name : `${name}-${i}`;
    const commit = await at(branch);
    if (now === before) {
      if (commit === "") return last;
      // One that holds this migration, not an earlier rollback's.
      const holds = await git(folder.root, ["merge-base", "--is-ancestor", before, commit]).then(
        () => true,
        () => false,
      );
      if (holds) last = branch;
      continue;
    }
    if (commit === now) return branch;
    if (commit !== "") continue;
    await git(folder.root, ["branch", branch, now]);
    return branch;
  }
}

/**
 * Puts back the `runtime/` files that steps from `format` on copied before
 * they changed them (`<name>.before-format-<n>`). A file several steps
 * changed has a copy of each; the oldest one is what the previous engine had.
 */
async function restoreRuntimeCopies(runtime: string, format: number): Promise<void> {
  const oldest = new Map<string, number>();
  const copies: { path: string; target: string; from: number }[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: { name: string; isDirectory(): boolean }[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      const match = /^(.+)\.before-format-(\d+)$/.exec(entry.name);
      if (!match) continue;
      const from = Number(match[2]);
      // Copies of migrations this engine knows are from before the switch.
      if (from < format) continue;
      const target = join(dir, match[1] as string);
      copies.push({ path, target, from });
      oldest.set(target, Math.min(oldest.get(target) ?? from, from));
    }
  };
  await walk(runtime);
  // The later copies go first: were this cut short, the oldest is still there.
  for (const copy of copies.sort((a, b) => b.from - a.from)) {
    if (copy.from === oldest.get(copy.target)) await rename(copy.path, copy.target);
    else await rm(copy.path, { force: true });
  }
}
