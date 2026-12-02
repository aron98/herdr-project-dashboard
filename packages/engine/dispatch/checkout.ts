/**
 * Preparing the code for a run (§7.5), on the target node through the node
 * runtime (`hc exec --on <node>`): the project's clone, a fetch, the ticket's
 * worktree on `board/<KEY>`, and `.board/ticket.md`, which git ignores.
 * Agents never set up their own checkout (D12).
 */
import { CONFIG_DEFAULTS, type Project, TICKET_FILE } from "@herdr-board/core";
import { type ExecOptions, type NodeRuntime, RuntimeError } from "../runtime/types.ts";

/** Where a project's clone lives on a node without `[nodes.<name>] clone` (D52). */
export const DEFAULT_CLONE_ROOT = "~/.herdr-board/repos";

/** Seconds a clone or fetch may take (herdr-core's maximum). */
const NETWORK_TIMEOUT = 600;

export interface CheckoutRequest {
  /** The node's name in the config. */
  node: string;
  /** Other names the project's `[nodes.*]` may use for it (`self` for the control node). */
  aliases?: readonly string[];
  project: Pick<Project, "slug" | "repo" | "base_branch" | "nodes">;
  ticket: string;
  /** `worktree_root` (§12.1); the default when left out. */
  worktreeRoot?: string | undefined;
  /** The text of `.board/ticket.md`. */
  brief: string;
}

export interface Checkout {
  node: string;
  /** Absolute paths on the node. */
  clone: string;
  worktree: string;
  branch: string;
  /** The ref a new branch started from; `null` when the branch already existed. */
  base: string | null;
  /** Whether the clone was made now. */
  cloned: boolean;
  /** Whether the ticket's worktree or branch already existed (a rework run). */
  reused: boolean;
}

export type CheckoutStep = "home" | "clone" | "fetch" | "worktree" | "exclude" | "brief";

/**
 * A step of the preparation failed. `unreachable` when the node couldn't be
 * reached at all, rather than a command failing on it.
 */
export class CheckoutError extends Error {
  override readonly name = "CheckoutError";
  constructor(
    readonly step: CheckoutStep,
    message: string,
    readonly unreachable: boolean,
  ) {
    super(message);
  }
}

/** The branch a ticket's runs work on (§7.5). */
export function ticketBranch(ticket: string): string {
  return `board/${ticket}`;
}

/** The ref a ticket's branch starts from: `base_branch` on the remote, else its default branch (D52). */
export function baseRef(project: Pick<Project, "base_branch">): string {
  return project.base_branch ? `origin/${project.base_branch}` : "origin/HEAD";
}

/** The project's clone path on a node, as configured (may start with `~/`). */
export function clonePath(
  project: Pick<CheckoutRequest["project"], "slug" | "nodes">,
  node: string,
  aliases: readonly string[] = [],
): string {
  for (const name of [node, ...aliases]) {
    const clone = project.nodes?.[name]?.clone;
    if (clone !== undefined) return clone;
  }
  return `${DEFAULT_CLONE_ROOT}/${project.slug}`;
}

/** The ticket's worktree path (`<worktree_root>/<project>/<KEY>`), may start with `~/`. */
export function worktreePath(
  worktreeRoot: string | undefined,
  project: string,
  ticket: string,
): string {
  const root = (worktreeRoot ?? CONFIG_DEFAULTS.worktree_root).replace(/\/+$/, "");
  return `${root}/${project}/${ticket}`;
}

/** Shell snippet: add `.board/ticket.md` to the worktree's `info/exclude` once. */
const EXCLUDE_SCRIPT = [
  'f=$(git -C "$1" rev-parse --path-format=absolute --git-path info/exclude) || exit',
  'mkdir -p "$(dirname "$f")" || exit',
  'grep -qxF "$2" "$f" 2>/dev/null || printf "%s\\n" "$2" >> "$f"',
].join("\n");

/** Shell snippet: write `$3` to `$1/$2`, making its folder. */
const WRITE_SCRIPT = 'mkdir -p "$(dirname "$1/$2")" && printf "%s" "$3" > "$1/$2"';

/**
 * Prepares the ticket's checkout on `request.node` (§7.5):
 *
 * 1. the project's clone exists at its configured path, else it is cloned
 *    from `repo`;
 * 2. a fetch, then the worktree `<worktree_root>/<project>/<KEY>` on branch
 *    `board/<KEY>` from `base_branch` (the remote's default branch when
 *    unset); a rework run reuses the ticket's worktree and branch;
 * 3. `.board/ticket.md` is written into the worktree and added to its
 *    `info/exclude`, so it is never committed.
 *
 * Throws {@link CheckoutError} naming the step that failed.
 */
export async function prepareCheckout(
  runtime: NodeRuntime,
  request: CheckoutRequest,
): Promise<Checkout> {
  const { node, project, ticket } = request;
  const exec = async (step: CheckoutStep, argv: string[], options: ExecOptions = {}) => {
    try {
      return await runtime.exec(node, argv, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const unreachable =
        error instanceof RuntimeError &&
        ["unavailable", "machine_unknown", "unknown_node", "hc_missing", "timeout"].includes(
          error.kind,
        );
      throw new CheckoutError(step, `${step} on ${node}: ${message}`, unreachable);
    }
  };
  const must = async (step: CheckoutStep, argv: string[], options: ExecOptions = {}) => {
    const result = await exec(step, argv, options);
    if (result.code !== 0 || result.timedOut) {
      const why = result.timedOut
        ? "timed out"
        : (result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`).slice(
            0,
            2000,
          );
      throw new CheckoutError(step, `${step} on ${node} failed: ${why}`, false);
    }
    return result;
  };

  const configuredClone = clonePath(project, node, request.aliases);
  const configuredWorktree = worktreePath(request.worktreeRoot, project.slug, ticket);
  let home: string | undefined;
  if ([configuredClone, configuredWorktree].some(isHomeRelative)) {
    home = (await must("home", ["sh", "-c", 'printf "%s" "$HOME"'])).stdout.trim();
    if (!home.startsWith("/")) {
      throw new CheckoutError("home", `home on ${node}: no home folder (${home})`, false);
    }
  }
  const clone = expandHome(configuredClone, home);
  const branch = ticketBranch(ticket);

  // 1. The clone.
  const exists = (await exec("clone", ["test", "-e", `${clone}/.git`])).code === 0;
  if (!exists) {
    await must("clone", ["git", "clone", "--", project.repo, clone], {
      timeoutSeconds: NETWORK_TIMEOUT,
    });
  }

  // 2. Fetch, then the worktree.
  await must("fetch", ["git", "-C", clone, "fetch", "--prune", "origin"], {
    timeoutSeconds: NETWORK_TIMEOUT,
  });
  await must("worktree", ["git", "-C", clone, "worktree", "prune"]);
  const listed = await must("worktree", ["git", "-C", clone, "worktree", "list", "--porcelain"]);
  const existing = worktreeOfBranch(listed.stdout, branch);
  let worktree: string;
  let base: string | null = null;
  let reused = true;
  if (existing !== undefined) {
    worktree = existing;
  } else {
    worktree = expandHome(configuredWorktree, home);
    const hasBranch =
      (
        await exec("worktree", [
          "git",
          "-C",
          clone,
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/heads/${branch}`,
        ])
      ).code === 0;
    if (hasBranch) {
      await must("worktree", ["git", "-C", clone, "worktree", "add", worktree, branch]);
    } else {
      reused = false;
      base = baseRef(project);
      await must("worktree", [
        "git",
        "-C",
        clone,
        "worktree",
        "add",
        "--no-track",
        "-b",
        branch,
        worktree,
        base,
      ]);
    }
  }

  // 3. `.board/ticket.md`, never committed.
  await must("exclude", ["sh", "-c", EXCLUDE_SCRIPT, "sh", worktree, `/${TICKET_FILE}`]);
  await must("brief", ["sh", "-c", WRITE_SCRIPT, "sh", worktree, TICKET_FILE, request.brief]);

  return { node, clone, worktree, branch, base, cloned: !exists, reused };
}

function isHomeRelative(path: string): boolean {
  return path === "~" || path.startsWith("~/");
}

function expandHome(path: string, home: string | undefined): string {
  if (!isHomeRelative(path) || home === undefined) return path;
  return path === "~" ? home : `${home.replace(/\/+$/, "")}/${path.slice(2)}`;
}

/** The path of the worktree that has `branch` checked out, from `git worktree list --porcelain`. */
export function worktreeOfBranch(porcelain: string, branch: string): string | undefined {
  for (const block of porcelain.split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (path !== undefined && lines.includes(`branch refs/heads/${branch}`)) return path;
  }
  return undefined;
}
