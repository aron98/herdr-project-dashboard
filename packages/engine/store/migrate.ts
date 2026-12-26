/**
 * Data folder migrations (§4.6): the data folder records its data format in
 * `data-format` at its root (§5.1). At start-up, before the store loads
 * anything, the engine brings an older data folder to the newest format it
 * understands, one step at a time, with a commit before and after each step,
 * and refuses a data folder of a newer format than it understands.
 */
import { readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { copyFileWhole, writeFileAtomic } from "./atomic.ts";
import { commitMessage, ticketOfPath } from "./commits.ts";
import { markImportedTickets } from "./from-outside-step.ts";
import { commitStaged, git, stageAll } from "./git.ts";
import { isNotFound } from "./keys.ts";
import { DATA_FORMAT_FILE, type DataFolder, LOCK_FILE, RUNTIME_DIR } from "./layout.ts";

/** A data folder without `data-format` is format 1: every one made before §4.6. */
export const FIRST_DATA_FORMAT = 1;

/** What a migration step can do besides rewriting the folder's files. */
export interface MigrationContext {
  folder: DataFolder;
  /**
   * Copies `runtime/<path>` (relative to `runtime/`, `/` separators) to
   * `runtime/<path>.before-format-<from>` before the step changes it, since
   * git doesn't keep `runtime/` (§4.6). A file that doesn't exist is skipped,
   * and so is a second call for the same file: the copy keeps what it was
   * before the step.
   */
  keepRuntimeFile(path: string): Promise<void>;
}

/** One step: from format `from` to `from + 1`. */
export interface Migration {
  from: number;
  /** What the step does, for its commit messages and errors. */
  name: string;
  run(context: MigrationContext): Promise<void>;
}

/**
 * The engine's migrations, in order. Format 2 only starts recording the
 * format: its step changes nothing else, and so exercises the path on every
 * data folder made before it.
 */
export const MIGRATIONS: readonly Migration[] = [
  { from: 1, name: "record the data format", run: async () => {} },
  { from: 2, name: "mark tickets imported from GitHub", run: markImportedTickets },
];

/** The newest data format this engine understands. */
export const DATA_FORMAT: number = FIRST_DATA_FORMAT + MIGRATIONS.length;

/** The steps and the newest format they reach; tests pass their own. */
export interface DataFormatOptions {
  migrations: readonly Migration[];
  /** The newest format understood: the last step's `from + 1`, or 1 without steps. */
  newest: number;
}

export const ENGINE_DATA_FORMAT: DataFormatOptions = {
  migrations: MIGRATIONS,
  newest: DATA_FORMAT,
};

/** What the caller does around the steps. */
export interface MigrationHooks {
  /**
   * Called once before the first step runs, so that what changed while the
   * engine was stopped is committed as usual (§5.6), with its authors, and
   * the commit before the step only marks the point.
   */
  commitPending?: () => Promise<void>;
}

/** What the start-up check did. */
export interface MigrationResult {
  /** The format the data folder was at. */
  from: number;
  /** The format it is at now. */
  to: number;
  /** The commit made before the first step, when a step ran (to roll back to, §4.6). */
  before?: string;
  /** The `runtime/` copies the steps made, relative to the data folder. */
  kept: string[];
  /** A new data folder got `data-format` written, for the caller to commit. */
  created?: true;
}

/** The engine can't start on this data folder; the message says why and what to do. */
export class DataFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataFormatError";
  }
}

/** How the subject of every commit made before a step begins; a rollback looks for it (`rollback.ts`). */
export const BEFORE_STEP_PREFIX = "Before data format step ";

/** How the subject of every step's own commit begins. */
export const STEP_PREFIX = "Data format step ";

/** The subject of the commit made before a step; {@link newerFormatError} looks for it. */
export function beforeStepSubject(from: number): string {
  return `${BEFORE_STEP_PREFIX}${from} to ${from + 1}`;
}

function stepCommitSubject(step: Migration, before: boolean): string {
  return before
    ? `${beforeStepSubject(step.from)}: ${step.name}`
    : `${STEP_PREFIX}${step.from} to ${step.from + 1}: ${step.name}`;
}

/**
 * A step commit's message: its subject, then the staged files and tickets
 * as `system` (§5.6), as the history readers expect. The commit before a
 * step is usually empty, and then has only its subject.
 */
export function stepCommitMessage(subject: string, staged: readonly string[]): string {
  if (staged.length === 0) return `${subject}\n`;
  const body = commitMessage(
    staged.map((path) => ({ path, authors: ["system"], ticket: ticketOfPath(path) })),
  );
  return `${subject}${body.slice(body.indexOf("\n"))}`;
}

/** Reads `data-format`: its format, or `undefined` when the file is missing. */
export async function readDataFormat(folder: DataFolder): Promise<number | undefined> {
  let text: string;
  try {
    text = await readFile(folder.dataFormat, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const trimmed = text.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    throw new DataFormatError(
      `${folder.dataFormat}: not a data format (a positive integer): ${JSON.stringify(trimmed)}`,
    );
  }
  return Number(trimmed);
}

export async function writeDataFormat(folder: DataFolder, format: number): Promise<void> {
  await writeFileAtomic(folder.dataFormat, `${format}\n`);
}

/**
 * Brings the data folder to `options.newest` (§4.6). The folder must be a
 * git repository whose `.gitignore` keeps `runtime/` out, and the caller
 * holds the engine lock.
 *
 * - A new data folder (no `data-format`, no commit) gets the
 *   newest format written; the caller commits it with the rest.
 * - An older one is migrated step by step, each after a commit that names
 *   it, each committed itself. A step that fails puts the folder back at the
 *   commit before it and throws {@link DataFormatError}; the steps before it
 *   stay.
 * - A newer one is refused with {@link DataFormatError}.
 */
export async function migrateDataFolder(
  folder: DataFolder,
  options: DataFormatOptions = ENGINE_DATA_FORMAT,
  hooks: MigrationHooks = {},
): Promise<MigrationResult> {
  const recorded = await readDataFormat(folder);
  if (recorded === undefined && (await isNewFolder(folder))) {
    await writeDataFormat(folder, options.newest);
    return { from: options.newest, to: options.newest, kept: [], created: true };
  }
  if (recorded === undefined) await refuseLostDataFormat(folder);
  const from = recorded ?? FIRST_DATA_FORMAT;
  if (from > options.newest) throw await newerFormatError(folder, from, options.newest);

  const result: MigrationResult = { from, to: from, kept: [] };
  for (let format = from; format < options.newest; format++) {
    const step = options.migrations.find((m) => m.from === format);
    if (!step) {
      throw new DataFormatError(
        `the engine has no migration from data format ${format} to ${format + 1}`,
      );
    }
    if (format === from) await hooks.commitPending?.();
    const before = await commitAll(folder, stepCommitSubject(step, true));
    result.before ??= before;
    const runtimeBefore = new Set(await runtimeFiles(folder));
    const ignoredBefore = new Set(await untrackedFiles(folder));
    const dirsBefore = new Set(await directories(folder.root));
    const kept: string[] = [];
    try {
      await step.run({
        folder,
        keepRuntimeFile: async (path) => {
          const source = join(folder.runtime, ...path.split("/"));
          const copy = `${source}.before-format-${step.from}`;
          const name = relative(folder.root, copy).split(sep).join("/");
          if (kept.includes(name)) return;
          try {
            await copyFileWhole(source, copy);
          } catch (error) {
            if (isNotFound(error)) return;
            throw error;
          }
          kept.push(name);
        },
      });
      await writeDataFormat(folder, step.from + 1);
      await commitAll(folder, stepCommitSubject(step, false));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        await restore(
          folder,
          before,
          { runtime: runtimeBefore, ignored: ignoredBefore, dirs: dirsBefore },
          kept,
        );
      } catch (restoreError) {
        const why = restoreError instanceof Error ? restoreError.message : String(restoreError);
        throw new DataFormatError(
          `data format step ${step.from} to ${step.from + 1} (${step.name}) failed: ${reason}; ` +
            `putting the data folder back at commit ${before} failed too: ${why}`,
        );
      }
      throw new DataFormatError(
        `data format step ${step.from} to ${step.from + 1} (${step.name}) failed: ${reason}; ` +
          `the data folder ${folder.root} is back at commit ${before}, at data format ${step.from}`,
      );
    }
    result.kept.push(...kept);
    result.to = step.from + 1;
  }
  return result;
}

/**
 * No `data-format` and no commit: a folder the engine just made, or files
 * put there by hand or by a tool before any engine ran on them. An engine
 * that ran commits what it found (§5.6), so a folder of an older format has
 * history.
 */
async function isNewFolder(folder: DataFolder): Promise<boolean> {
  try {
    await git(folder.root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    return false;
  } catch {
    return true;
  }
}

/**
 * Refuses a folder without `data-format` whose history has one (§4.6): it
 * was deleted from a folder already migrated, and reading it as format 1
 * would run every migration again on migrated data.
 */
async function refuseLostDataFormat(folder: DataFolder): Promise<void> {
  const out = await git(folder.root, ["log", "-1", "--format=%H", "--", DATA_FORMAT_FILE]).catch(
    () => "",
  );
  const commit = out.trim();
  if (commit === "") return;
  throw new DataFormatError(
    `the data folder ${folder.root} has no ${DATA_FORMAT_FILE}, but its history has one ` +
      `(commit ${commit}), so it was deleted from a data folder already migrated; ` +
      `put it back (git -C ${folder.root} log -p -- ${DATA_FORMAT_FILE} shows its contents) ` +
      `and start the engine again`,
  );
}

/**
 * Stages everything and commits it with `subject` and the staged paths,
 * even when nothing changed; returns the commit.
 */
async function commitAll(folder: DataFolder, subject: string): Promise<string> {
  const staged = await stageAll(folder.root);
  await commitStaged(folder.root, stepCommitMessage(subject, staged), { allowEmpty: true });
  return (await git(folder.root, ["rev-parse", "HEAD"])).trim();
}

/**
 * Untracked files outside `runtime/`, ignored ones included (relative, `/`
 * separators). Right after the commit before a step these are only ignored
 * files, such as an editor's swap file, that were there before the step.
 */
async function untrackedFiles(folder: DataFolder): Promise<string[]> {
  const out = await git(folder.root, [
    "ls-files",
    "-z",
    "--others",
    "--",
    ".",
    `:(exclude)${RUNTIME_DIR}/`,
  ]);
  return out.split("\0").filter((p) => p !== "");
}

/**
 * Puts the folder back at `commit` after a failed step: tracked files as
 * committed, files the step created removed (ignored ones too), `runtime/`
 * files the step changed back from their copies and the ones it created
 * removed, and the directories it made emptied that way. `before` lists the
 * untracked files and the directories there were before the step.
 */
async function restore(
  folder: DataFolder,
  commit: string,
  before: {
    runtime: ReadonlySet<string>;
    ignored: ReadonlySet<string>;
    dirs: ReadonlySet<string>;
  },
  kept: readonly string[],
): Promise<void> {
  await git(folder.root, ["reset", "--quiet", "--hard", commit]);
  // Everything else was committed before the step, so the rest is its own.
  for (const path of await untrackedFiles(folder)) {
    if (!before.ignored.has(path)) await rm(join(folder.root, ...path.split("/")), { force: true });
  }
  for (const copy of kept) {
    const path = join(folder.root, ...copy.split("/"));
    await rename(path, path.replace(/\.before-format-\d+$/, ""));
  }
  for (const path of await runtimeFiles(folder)) {
    if (!before.runtime.has(path)) await rm(path, { force: true });
  }
  // Deepest first, so a directory whose children were all new goes too.
  const made = (await directories(folder.root)).filter((d) => !before.dirs.has(d));
  for (const dir of made.sort((a, b) => b.length - a.length)) {
    await rmdir(dir).catch(() => {});
  }
}

/** Every directory under `dir` (absolute paths), `.git` left out. */
async function directories(dir: string): Promise<string[]> {
  let entries: { name: string; isDirectory(): boolean }[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === ".git") continue;
    const path = join(dir, entry.name);
    dirs.push(path, ...(await directories(path)));
  }
  return dirs;
}

/** Every file under `runtime/` (absolute paths) but the engine lock. */
async function runtimeFiles(folder: DataFolder, dir: string = folder.runtime): Promise<string[]> {
  let entries: { name: string; isDirectory(): boolean }[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await runtimeFiles(folder, path)));
    else if (path !== join(folder.runtime, LOCK_FILE)) files.push(path);
  }
  return files;
}

/**
 * The refusal of a newer data folder (§4.6): its format, the newest this
 * engine understands, and the two ways on, naming the commit made before
 * the first step this engine doesn't know when the history has it.
 */
async function newerFormatError(
  folder: DataFolder,
  format: number,
  newest: number,
): Promise<DataFormatError> {
  let commit = "";
  try {
    commit = (
      await git(folder.root, [
        "log",
        "-1",
        "--format=%H",
        "--fixed-strings",
        `--grep=${beforeStepSubject(newest)}:`,
      ])
    ).trim();
  } catch {
    // No history to name a commit from.
  }
  const restoreHint = commit
    ? `restore the data folder to the commit before the migration, ${commit} ` +
      `(git -C ${folder.root} reset --hard ${commit}; changes made since are lost)`
    : `restore the data folder to a commit made before its migration to data format ${newest + 1}`;
  return new DataFormatError(
    `the data folder ${folder.root} is at data format ${format}, but this engine understands ` +
      `data formats up to ${newest}; it doesn't downgrade a data folder. Run a newer engine, ` +
      `or ${restoreHint}`,
  );
}
