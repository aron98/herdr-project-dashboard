/**
 * Git, run as a subprocess in the data folder (§5.6). The person's own git
 * configuration is ignored, so signing, hooks or a missing identity can never
 * stop the engine from committing.
 */
import { existsSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";

/** The identity of the engine's commits; the authors of a change are in the message. */
export const COMMITTER_NAME = "herdr-board";
export const COMMITTER_EMAIL = "herdr-board@localhost";

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(`git ${args[0] ?? ""} failed (${exitCode}): ${stderr.trim()}`);
    this.name = "GitError";
  }
}

/** Environment for git: no system or global config, and nothing inherited that points elsewhere. */
function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: COMMITTER_NAME,
    GIT_AUTHOR_EMAIL: COMMITTER_EMAIL,
    GIT_COMMITTER_NAME: COMMITTER_NAME,
    GIT_COMMITTER_EMAIL: COMMITTER_EMAIL,
  };
}

/** Runs `git <args>` in `cwd`, with `input` on standard input, and returns its standard output. Throws {@link GitError}. */
export async function git(cwd: string, args: readonly string[], input?: string): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    env: gitEnv(),
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new GitError(args, exitCode, stderr);
  return stdout;
}

/**
 * Makes `root` a git repository unless it already is one. Only `root/.git`
 * counts: a data folder inside another repository still gets its own.
 */
export async function ensureRepository(root: string): Promise<void> {
  if (existsSync(join(root, ".git"))) return;
  await git(root, ["init", "--quiet", "--initial-branch=main"]);
}

/**
 * The repository's last commit, or `null` when it has no commit at all.
 * Throws for everything else that keeps git from naming it.
 */
export async function headCommit(root: string): Promise<string | null> {
  try {
    return (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).trim();
  } catch (error) {
    // Exit code 1 is also a branch that can't be read, or one without
    // commits next to others: then this finds a commit, or fails itself.
    if (!(error instanceof GitError) || error.exitCode !== 1) throw error;
    if ((await git(root, ["rev-list", "--max-count=1", "--all"])).trim() === "") return null;
    throw error;
  }
}

/**
 * Stages every change in the folder and returns the staged paths, relative to
 * the root with `/` separators. Ignored paths (`runtime/`) are left out.
 */
export async function stageAll(root: string): Promise<string[]> {
  await git(root, ["add", "--all", "--", "."]);
  const out = await git(root, ["diff", "--cached", "--name-only", "--no-renames", "-z"]);
  return out.split("\0").filter((p) => p !== "");
}

/**
 * Commits what is staged with `message`, without hooks or signing; with
 * `allowEmpty`, also when nothing is staged.
 */
export async function commitStaged(
  root: string,
  message: string,
  options: { allowEmpty?: boolean } = {},
): Promise<void> {
  await git(
    root,
    [
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "--no-verify",
      "--no-gpg-sign",
      ...(options.allowEmpty ? ["--allow-empty"] : []),
      "--file=-",
    ],
    message,
  );
}
