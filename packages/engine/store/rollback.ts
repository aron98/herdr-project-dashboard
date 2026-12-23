/**
 * Putting the data folder back when an update that migrated it is rolled
 * back (spec §4.6, Data folder migrations). The previous engine does it,
 * from its own binary, before it opens the folder again: it needs nothing
 * from the new engine but the commits a migration makes.
 */
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { commitStaged, git, stageAll } from "./git.ts";
import { isNotFound } from "./keys.ts";
import { DataFolder } from "./layout.ts";
import { acquireEngineLock } from "./lock.ts";
import {
  BEFORE_STEP_PREFIX,
  DATA_FORMAT,
  FIRST_DATA_FORMAT,
  readDataFormat,
  stepCommitMessage,
} from "./migrate.ts";

/** The branch the migrated state is kept on. */
export function rollbackBranch(version: string): string {
  return `update-rollback/v${version}`;
}

export interface DataRollback {
  /** The commit the folder is back at. */
  commit: string;
  /** The branch the migrated state is on; `undefined` when nothing had changed. */
  branch?: string;
}

/**
 * Restores the folder to the commit made before the first migration step
 * the new engine ran, if it ran one: the first `Before data format step`
 * commit after `head`, the folder's last commit before the switch. What the
 * folder holds now, uncommitted changes included, stays on the branch
 * {@link rollbackBranch}. The `runtime/` files the steps copied go back too.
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
    const staged = await stageAll(folder.root);
    if (staged.length > 0) {
      await commitStaged(
        folder.root,
        stepCommitMessage(`Data folder before the rollback of v${options.version}`, staged),
      );
    }
    const now = (await git(folder.root, ["rev-parse", "HEAD"])).trim();
    const branch = await keepBranch(folder, rollbackBranch(options.version), now, before);
    await git(folder.root, ["reset", "--quiet", "--hard", before]);
    await restoreRuntimeCopies(folder.runtime, format);
    return { commit: before, ...(branch !== undefined ? { branch } : {}) };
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
