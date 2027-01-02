/**
 * Preparing the code for a run (§7.5), on the target node through the node
 * runtime (`hc exec --on <node>`): the project's clone, a fetch, the ticket's
 * worktree on `board/<KEY>`, and `.board/ticket.md`, which git ignores.
 * Agents never set up their own checkout (D12).
 */
import { CONFIG_DEFAULTS, type Project, REQUEST_FILE, TICKET_FILE } from "@herdr-board/core";
import {
  type ExecOptions,
  type ExecResult,
  type NodeRuntime,
  RuntimeError,
} from "../runtime/types.ts";

/** Where a project's clone lives on a node without `[nodes.<name>] clone` (D52). */
export const DEFAULT_CLONE_ROOT = "~/.herdr-board/repos";

/** Seconds a clone or fetch may take (herdr-core's maximum). */
export const NETWORK_TIMEOUT = 600;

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
  /**
   * Start `board/<KEY>` afresh from the base, replacing the ticket's branch
   * and worktree: its pull request merged, so its work is in the base
   * already (§7.5, §8.5).
   */
  fresh?: boolean | undefined;
  /**
   * No run of the project had a worktree on the node yet, so another
   * repository's clone where its own goes is a deleted project's (§7.1). A
   * remote changed later, by hand or with `repo`, is the person's choice.
   */
  isFirstOnNode?: boolean | undefined;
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
  /**
   * The run's expected head (§7.5, §8.5): the head of `board/<KEY>` on the
   * remote that the preparation took in, which the run's push may replace;
   * `""` when the remote has no such branch. Left out when the remote
   * branch has diverged from the run's (`diverged`).
   */
  expectedHead?: string;
  diverged?: boolean;
}

export type CheckoutStep =
  | "home"
  | "clone"
  | "fetch"
  | "remote"
  | "origin_head"
  | "worktree"
  | "exclude"
  | "brief"
  | "merge"
  | "push"
  | "pull_request";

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

/** Shell snippet: add a task file (`$2`) to the worktree's `info/exclude` once. */
const EXCLUDE_SCRIPT = [
  'f=$(git -C "$1" rev-parse --path-format=absolute --git-path info/exclude) || exit',
  'mkdir -p "$(dirname "$f")" || exit',
  'grep -qxF "$2" "$f" 2>/dev/null || printf "%s\\n" "$2" >> "$f"',
].join("\n");

/** Shell snippet: remove the worktree `$1` from its clone, not from inside it. */
const REMOVE_WORKTREE_SCRIPT = [
  'c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir) || exit',
  'git --git-dir="$c" worktree remove --force "$1"',
].join("\n");

/** Shell snippet: write `$3` to `$1/$2`, making its folder. */
const WRITE_SCRIPT = 'mkdir -p "$(dirname "$1/$2")" && printf "%s" "$3" > "$1/$2"';

/**
 * Prepares the ticket's checkout on `request.node` (§7.5):
 *
 * 1. the project's clone exists at its configured path, else it is cloned
 *    from `repo`;
 * 2. a fetch, then the worktree `<worktree_root>/<project>/<KEY>` on branch
 *    `board/<KEY>` from `origin/<base_branch>` (`origin/HEAD` when unset),
 *    never from the clone's local branch; a failed fetch fails the
 *    preparation ({@link fetchOrigin}); a rework run reuses the ticket's
 *    worktree and branch;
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
  const { exec, must } = nodeCommands(runtime, node);
  const configuredWorktree = worktreePath(request.worktreeRoot, project.slug, ticket);
  const { clone, home, cloned } = await readyClone({ exec, must }, request, configuredWorktree);
  const branch = ticketBranch(ticket);

  // 2. The worktree.
  if (request.fresh) await dropBranch({ exec, must }, clone, branch);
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

  // The remote branch's head: taken in when it is ahead, the run's expected head.
  const remote = await takeInRemote(
    { exec, must },
    clone,
    worktree,
    branch,
    request.fresh === true,
  );

  // 3. `.board/ticket.md`, never committed.
  await writeTaskFile(must, worktree, TICKET_FILE, request.brief);

  return { node, clone, worktree, branch, base, cloned, reused, ...remote };
}

/**
 * Removes the ticket's worktree and branch, so it starts afresh from the
 * base (§7.5): its pull request merged, so its work is in the base.
 */
async function dropBranch(
  { exec, must }: { exec: Exec; must: Exec },
  clone: string,
  branch: string,
): Promise<void> {
  const listed = await must("worktree", ["git", "-C", clone, "worktree", "list", "--porcelain"]);
  const existing = worktreeOfBranch(listed.stdout, branch);
  if (existing !== undefined) {
    await must("worktree", ["git", "-C", clone, "worktree", "remove", "--force", existing]);
  }
  await exec("worktree", ["git", "-C", clone, "branch", "-D", branch]);
}

/**
 * Takes in the head of `origin/board/<KEY>` (§7.5, §8.5): the branch is
 * fast-forwarded to it when it is ahead, whoever made its commits, and it
 * becomes the run's expected head, which its push may replace. A remote
 * branch behind the run's is the expected head too; one that has diverged
 * from it isn't taken in, and the run's push is refused. A branch started
 * afresh (`fresh`) takes the remote's head as its expected head without
 * taking it in.
 */
async function takeInRemote(
  { exec, must }: { exec: Exec; must: Exec },
  clone: string,
  worktree: string,
  branch: string,
  fresh: boolean,
): Promise<{ expectedHead?: string; diverged?: boolean }> {
  const rev = async (ref: string) => {
    const found = await exec("worktree", [
      "git",
      "-C",
      clone,
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ]);
    const sha = found.stdout.trim();
    return found.code === 0 && /^[0-9a-f]{4,64}$/.test(sha) ? sha : undefined;
  };
  const remote = await rev(`refs/remotes/origin/${branch}`);
  if (remote === undefined) return { expectedHead: "" };
  if (fresh) return { expectedHead: remote };
  const local = await rev(`refs/heads/${branch}`);
  if (local === undefined || local === remote) return { expectedHead: remote };
  const ancestor = async (a: string, b: string) =>
    (await exec("worktree", ["git", "-C", clone, "merge-base", "--is-ancestor", a, b])).code === 0;
  if (await ancestor(local, remote)) {
    await must("worktree", ["git", "-C", worktree, "merge", "--ff-only", "-q", remote]);
    return { expectedHead: remote };
  }
  if (await ancestor(remote, local)) return { expectedHead: remote };
  return { diverged: true };
}

export interface PlanCheckoutRequest {
  node: string;
  aliases?: readonly string[];
  project: CheckoutRequest["project"];
  /** As {@link CheckoutRequest.isFirstOnNode}. */
  isFirstOnNode?: boolean;
  /** The planning run's id; it names the worktree. */
  run: string;
  worktreeRoot?: string | undefined;
  /** The text of `.board/request.md`: the person's prompt (§9.1). */
  request: string;
}

export interface PlanCheckout {
  node: string;
  clone: string;
  /** A worktree of its own, detached at the base. */
  worktree: string;
  base: string;
  cloned: boolean;
}

/** A planning run's worktree, `<worktree_root>/<project>/plan-<run id>` (§9.1). */
export function planWorktreePath(
  worktreeRoot: string | undefined,
  project: string,
  run: string,
): string {
  return worktreePath(worktreeRoot, project, `plan-${run}`);
}

/**
 * Prepares a planning run's checkout (§9.1): a {@link prepareDetached
 * detached worktree} of its own with `.board/request.md`.
 */
export function preparePlanCheckout(
  runtime: NodeRuntime,
  request: PlanCheckoutRequest,
): Promise<PlanCheckout> {
  return prepareDetached(runtime, {
    ...request,
    worktree: planWorktreePath(request.worktreeRoot, request.project.slug, request.run),
    file: { path: REQUEST_FILE, text: request.request },
  });
}

/** A chat run's worktree, `<worktree_root>/<project>/chat-<run id>` (§9.3). */
export function chatWorktreePath(
  worktreeRoot: string | undefined,
  project: string,
  run: string,
): string {
  return worktreePath(worktreeRoot, project, `chat-${run}`);
}

/**
 * Prepares a worktree for a run that reads the project's code and changes
 * nothing (§9.1, §9.3): the project's clone and a fetch as for any run
 * (§7.5), then the worktree, detached at the base (no branch), with the
 * run's task file, which git ignores. Throws {@link CheckoutError}.
 */
export async function prepareDetached(
  runtime: NodeRuntime,
  request: Pick<PlanCheckoutRequest, "node" | "aliases" | "project" | "isFirstOnNode"> & {
    worktree: string;
    file: { path: string; text: string };
  },
): Promise<PlanCheckout> {
  const { node, project } = request;
  const commands = nodeCommands(runtime, node);
  const configuredWorktree = request.worktree;
  const { clone, home, cloned } = await readyClone(commands, request, configuredWorktree);
  const worktree = expandHome(configuredWorktree, home);
  const base = baseRef(project);
  await commands.must("worktree", [
    "git",
    "-C",
    clone,
    "worktree",
    "add",
    "--detach",
    worktree,
    base,
  ]);
  await writeTaskFile(commands.must, worktree, request.file.path, request.file.text);
  return { node, clone, worktree, base, cloned };
}

/**
 * Removes the worktree of a planning run once its draft is accepted or
 * discarded (§9.1), or of a chat run once it ended (§9.3). The clone keeps
 * nothing of it.
 */
export async function removePlanWorktree(
  runtime: NodeRuntime,
  node: string,
  worktree: string,
): Promise<void> {
  const { must } = nodeCommands(runtime, node);
  await must("worktree", ["sh", "-c", REMOVE_WORKTREE_SCRIPT, "sh", worktree]);
}

export type Exec = (
  step: CheckoutStep,
  argv: string[],
  options?: ExecOptions,
) => Promise<ExecResult>;

/** Commands on a node: `exec` reports an unreachable node, `must` also a failed command. */
export function nodeCommands(runtime: NodeRuntime, node: string): { exec: Exec; must: Exec } {
  const exec: Exec = async (step, argv, options = {}) => {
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
  const must: Exec = async (step, argv, options = {}) => {
    const result = await exec(step, argv, options);
    if (result.code !== 0 || result.timedOut) {
      throw new CheckoutError(step, `${step} on ${node} failed: ${failure(result)}`, false);
    }
    return result;
  };
  return { exec, must };
}

/**
 * Steps 1 and 2 of §7.5 up to the worktree: the home folder if a path needs
 * it, the clone (cloned from `repo` if missing), a fetch and a worktree prune.
 */
async function readyClone(
  { exec, must }: { exec: Exec; must: Exec },
  request: Pick<CheckoutRequest, "node" | "aliases" | "project" | "isFirstOnNode">,
  configuredWorktree: string,
): Promise<{ clone: string; home: string | undefined; cloned: boolean }> {
  const { node, project } = request;
  const configuredClone = clonePath(project, node, request.aliases);
  const home = await nodeHome(must, node, [configuredClone, configuredWorktree]);
  const clone = expandHome(configuredClone, home);

  // 1. The clone.
  const kept = (await exec("clone", ["test", "-e", `${clone}/.git`])).code === 0;
  const isDefault = configuredClone === `${DEFAULT_CLONE_ROOT}/${project.slug}`;
  const mayMove = kept && isDefault && request.isFirstOnNode === true;
  const exists = kept && !(mayMove && (await movedAside({ exec, must }, node, clone, project)));
  if (!exists) {
    await must("clone", ["git", "clone", "--", project.repo, clone], {
      timeoutSeconds: NETWORK_TIMEOUT,
    });
  }

  // 2. Fetch, and forget worktrees whose folder is gone.
  await fetchOrigin({ exec, must }, node, clone, project);
  await must("worktree", ["git", "-C", clone, "worktree", "prune"]);
  return { clone, home, cloned: !exists };
}

/**
 * Makes room where the board's clone of the project goes when another
 * repository's is there (§7.5): a deleted project's (§7.1) had the slug. It
 * is renamed, never removed, since its branches may hold work; while a
 * worktree still uses it, the preparation fails instead.
 */
async function movedAside(
  { exec, must }: { exec: Exec; must: Exec },
  node: string,
  clone: string,
  project: Pick<Project, "slug" | "repo">,
): Promise<boolean> {
  const origin = (
    await exec("remote", ["git", "-C", clone, "config", "--get", "remote.origin.url"])
  ).stdout.trim();
  if (origin === "" || repoPath(origin) === repoPath(project.repo)) return false;
  await must("worktree", ["git", "-C", clone, "worktree", "prune"]);
  const listed = await must("worktree", ["git", "-C", clone, "worktree", "list", "--porcelain"]);
  if (listed.stdout.split("\n").filter((l) => l.startsWith("worktree ")).length > 1) {
    throw new CheckoutError(
      "clone",
      `clone on ${node}: ${clone} is a clone of ${redactUrl(origin)}, not of the project's repo ${redactUrl(project.repo)}, and worktrees still use it; remove them, or set the project's clone path on ${node}`,
      false,
    );
  }
  await must("clone", ["sh", "-c", MOVE_ASIDE_SCRIPT, "sh", clone]);
  return true;
}

/** Shell snippet: rename the folder `$1` to the first free `$1.old-<n>`. */
const MOVE_ASIDE_SCRIPT =
  'n=1; while [ -e "$1.old-$n" ]; do n=$((n + 1)); done; mv "$1" "$1.old-$n"';

/**
 * The last two parts of a repository's address, `owner/name`, which its
 * HTTPS and SSH addresses and host aliases have in common.
 */
function repoPath(url: string): string {
  const parts = url
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split(/[/:]+/);
  return parts.slice(-2).join("/").toLowerCase();
}

/**
 * Fetches the project's remote into the clone (§7.5), so that new branches
 * and worktrees start from `origin/<base_branch>`, never from the clone's
 * local branch. A fetch that fails fails the preparation with an error
 * naming the remote, rather than branching from a stale base. Without a
 * `base_branch`, `origin/HEAD` is set from the remote when the clone lacks
 * it (a clone the person made by hand, or with `git init`).
 */
export async function fetchOrigin(
  { exec, must }: { exec: Exec; must: Exec },
  node: string,
  clone: string,
  project: Pick<Project, "repo" | "base_branch">,
): Promise<void> {
  const fetched = await exec("fetch", ["git", "-C", clone, "fetch", "--prune", "origin"], {
    timeoutSeconds: NETWORK_TIMEOUT,
  });
  if (fetched.code !== 0 || fetched.timedOut) {
    const url = (await exec("remote", ["git", "-C", clone, "remote", "get-url", "origin"])).stdout;
    const remote = redactUrl(url.trim() || project.repo);
    throw new CheckoutError(
      "fetch",
      `fetch on ${node} failed for the remote origin (${remote}), so no worktree is made from a stale base: ${failure(fetched)}`,
      false,
    );
  }
  if (project.base_branch) return;
  const hasHead =
    (
      await exec("origin_head", [
        "git",
        "-C",
        clone,
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/remotes/origin/HEAD",
      ])
    ).code === 0;
  if (!hasHead) {
    await must("origin_head", ["git", "-C", clone, "remote", "set-head", "origin", "--auto"], {
      timeoutSeconds: NETWORK_TIMEOUT,
    });
  }
}

/**
 * `text` with the user part of every URL in it removed: a password or token
 * (`https://user:secret@host/…`), and also a plain user name
 * (`ssh://git@host/…` becomes `ssh://host/…`). Works on a URL alone and on
 * git's messages, which can quote the remote's URL.
 */
export function redactUrl(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/@\s'"]*@/gi, "$1");
}

/** Why a command failed, for an error: timed out, or its output, without credentials. */
function failure(result: ExecResult): string {
  if (result.timedOut) return "timed out";
  const why = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
  return redactUrl(why).slice(0, 2000);
}

/** The node's home folder, when one of `paths` starts with `~/`. */
export async function nodeHome(
  must: Exec,
  node: string,
  paths: readonly string[],
): Promise<string | undefined> {
  if (!paths.some(isHomeRelative)) return undefined;
  const home = (await must("home", ["sh", "-c", 'printf "%s" "$HOME"'])).stdout.trim();
  if (!home.startsWith("/")) {
    throw new CheckoutError("home", `home on ${node}: no home folder (${home})`, false);
  }
  return home;
}

/** Writes a task file (`.board/…`) into a worktree and adds it to `info/exclude`, so it is never committed. */
async function writeTaskFile(must: Exec, worktree: string, file: string, text: string) {
  await must("exclude", ["sh", "-c", EXCLUDE_SCRIPT, "sh", worktree, `/${file}`]);
  await must("brief", ["sh", "-c", WRITE_SCRIPT, "sh", worktree, file, text]);
}

/** The worktree a ticket's review runs read (§8.2): next to the ticket's own, `<KEY>-review`. */
export function reviewWorktreePath(
  worktreeRoot: string | undefined,
  project: string,
  ticket: string,
): string {
  return `${worktreePath(worktreeRoot, project, ticket)}-review`;
}

export interface ReviewCheckoutRequest extends Omit<CheckoutRequest, "brief"> {
  /** The text of `.board/ticket.md`, given the commits under review. */
  brief: (diff: { base: string; head: string }) => string;
  /**
   * The submitted commit (§8.2.1), as the implementation run recorded it;
   * left out for a ticket that arrived without a submission, which is
   * reviewed at the head of `board/<KEY>`.
   */
  commit?: string | undefined;
}

export interface ReviewCheckout {
  node: string;
  clone: string;
  /** The review's own worktree, detached at `head`. */
  worktree: string;
  /** The ticket's branch, `board/<KEY>`. */
  branch: string;
  /** The commit the branch left the base at (`git merge-base`), and the base's name. */
  base: { ref: string; commit: string };
  /** The submitted commit the worktree is detached at. */
  head: string;
}

/**
 * Prepares a review run's checkout (§8.2) on `request.node`: a fetch, then a
 * **separate worktree** `<worktree_root>/<project>/<KEY>-review` in the
 * project's clone, detached at the submitted commit (`request.commit`), or
 * at the head of `board/<KEY>` for a ticket that arrived without a
 * submission, so the reviewer reads the submitted commit outside the
 * implementer's worktree, whatever the implementer commits afterwards.
 * A review worktree left from an earlier round is replaced. The base is
 * where the branch left `base_branch` (`git merge-base`). Writes
 * `.board/ticket.md`, which git ignores. Throws {@link CheckoutError}.
 */
export async function prepareReviewCheckout(
  runtime: NodeRuntime,
  request: ReviewCheckoutRequest,
): Promise<ReviewCheckout> {
  const { node, project, ticket } = request;
  const { exec, must } = nodeCommands(runtime, node);
  const configuredClone = clonePath(project, node, request.aliases);
  const configuredWorktree = reviewWorktreePath(request.worktreeRoot, project.slug, ticket);
  const home = await nodeHome(must, node, [configuredClone, configuredWorktree]);
  const clone = expandHome(configuredClone, home);
  const worktree = expandHome(configuredWorktree, home);
  const branch = ticketBranch(ticket);

  if ((await exec("clone", ["test", "-e", `${clone}/.git`])).code !== 0) {
    throw new CheckoutError(
      "clone",
      `clone on ${node}: no clone of the project at ${clone}`,
      false,
    );
  }
  await fetchOrigin({ exec, must }, node, clone, project);
  const head = (
    await must("worktree", [
      "git",
      "-C",
      clone,
      "rev-parse",
      "--verify",
      request.commit === undefined ? `refs/heads/${branch}^{commit}` : `${request.commit}^{commit}`,
    ])
  ).stdout.trim();
  const ref = baseRef(project);
  const base = (
    await must("worktree", ["git", "-C", clone, "merge-base", ref, head])
  ).stdout.trim();

  // A worktree left from an earlier round goes; the new one starts clean.
  await exec("worktree", ["git", "-C", clone, "worktree", "remove", "--force", worktree]);
  await must("worktree", ["git", "-C", clone, "worktree", "prune"]);
  await must("worktree", ["git", "-C", clone, "worktree", "add", "--detach", worktree, head]);

  await writeTaskFile(must, worktree, TICKET_FILE, request.brief({ base, head }));
  return { node, clone, worktree, branch, base: { ref, commit: base }, head };
}

function isHomeRelative(path: string): boolean {
  return path === "~" || path.startsWith("~/");
}

export function expandHome(path: string, home: string | undefined): string {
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
