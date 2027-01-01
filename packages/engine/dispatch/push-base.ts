/**
 * The base branch in `merge` mode (§8.5): moving the clone's local
 * `base_branch` to the squash commit, and under `push_base` pushing the
 * commit to the remote's base branch first.
 *
 * - The push must find the remote's base where the fetch left it
 *   (`--force-with-lease` on that commit, which the squash commit sits on,
 *   so it is always a fast-forward); a remote that moved meanwhile, in any
 *   direction, refuses it.
 * - A project on GitHub pushes with the App's token, with the guards of
 *   `forge/github/push.ts`; any other with the node's own git credentials.
 * - Once pushed, the work is in the base for good: whatever then keeps the
 *   local base from following is a warning, not a failure.
 */
import type { Project } from "@herdr-board/core";
import type { GitHubAppService } from "../forge/github/credentials.ts";
import { originIsRepo, pushWithAppToken } from "../forge/github/push.ts";
import { projectGitHubRepo, repoName } from "../forge/github/remote.ts";
import type { NodeExec, PushOutcome } from "../forge/types.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import { type Exec, NETWORK_TIMEOUT, redactUrl, worktreeOfBranch } from "./checkout.ts";
import { execGuarded } from "./git.ts";

/** The clone whose base branch moves, on its node. */
export interface BaseClone {
  node: string;
  exec: Exec;
  must: Exec;
  clone: string;
  /** The base branch's name, without `origin/`. */
  base: string;
}

/** What a command said, for a reason. */
function said(result: { stdout: string; stderr: string }): string {
  return (result.stderr.trim() || result.stdout.trim()).slice(0, 2000);
}

/** The commit `ref` is at in the clone; `undefined` when there is none. */
export async function commitAt(target: BaseClone, ref: string): Promise<string | undefined> {
  const found = await target.exec("merge", [
    "git",
    "-C",
    target.clone,
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  const sha = found.stdout.trim();
  return found.code === 0 && sha !== "" ? sha : undefined;
}

/** Whether `ancestor` is `commit` or one of its ancestors. */
export async function isAncestor(
  target: BaseClone,
  ancestor: string,
  commit: string,
): Promise<boolean> {
  const git = ["git", "-C", target.clone, "merge-base", "--is-ancestor", ancestor, commit];
  return (await target.exec("merge", git)).code === 0;
}

/**
 * Moves the local base from `old` (`undefined` when it doesn't exist yet)
 * forward to `commit`: by a fast-forward in the worktree that has it checked
 * out, which git refuses if it would overwrite changes there, else by a ref
 * update that checks nobody moved it meanwhile. Returns why it couldn't.
 */
export async function moveBase(
  target: BaseClone,
  commit: string,
  old: string | undefined,
): Promise<string | undefined> {
  const { exec, must, clone, base } = target;
  const listed = await must("merge", ["git", "-C", clone, "worktree", "list", "--porcelain"]);
  const checkedOut = worktreeOfBranch(listed.stdout, base);
  if (checkedOut !== undefined) {
    const forward = await exec("merge", [
      "git",
      "-C",
      checkedOut,
      "merge",
      "--ff-only",
      "-q",
      commit,
    ]);
    return forward.code === 0
      ? undefined
      : `${base} is checked out at ${checkedOut} and can't move to the squash commit: ${said(forward)}`;
  }
  // `""` as the old value: the branch must not exist yet.
  const moved = await exec("merge", [
    "git",
    "-C",
    clone,
    "update-ref",
    `refs/heads/${base}`,
    commit,
    old ?? "",
  ]);
  return moved.code === 0 ? undefined : `${base} moved during the merge: ${said(moved)}`;
}

/**
 * Pushes `commit`, made on `upstream`, to the remote's base branch, which
 * must still be at `upstream`. Returns why it failed, for the
 * `integration_failed` item.
 */
export async function pushBase(
  options: { runtime: NodeRuntime; github?: GitHubAppService | undefined },
  project: Pick<Project, "repo">,
  target: BaseClone,
  commit: string,
  upstream: string,
): Promise<string | undefined> {
  const { base, node } = target;
  const ref = `refs/heads/${base}`;
  const refspec = `${commit}:${ref}`;
  const lease = { ref, expected: upstream };
  const repo = projectGitHubRepo(project);
  let pushed: PushOutcome;
  if (repo === undefined) {
    pushed = await pushAsNode(target, refspec, lease);
  } else {
    const state = await options.github?.state();
    if (state === undefined || !state.configured) {
      return `push_base pushes to ${repoName(repo)} as the board's GitHub App, which isn't set up ([github], §12.1)`;
    }
    if (!state.ok) return state.problem;
    const exec: NodeExec = (argv, execOptions) =>
      execGuarded(options.runtime, node, argv, execOptions);
    pushed = await pushWithAppToken(state.app, exec, { repo, clone: target.clone, refspec, lease });
    if (pushed.ok && (await originIsRepo(exec, target.clone, repo))) {
      // That push went to the HTTPS address, not to `origin`: show it there too.
      const track = ["update-ref", `refs/remotes/origin/${base}`, commit, upstream];
      await target.exec("push", ["git", "-C", target.clone, ...track]).catch(() => undefined);
    }
  }
  if (pushed.ok) return undefined;
  return pushed.refused
    ? `the remote refused the push to ${base} (it moved meanwhile, or a rule there forbids it): ${pushed.reason}`
    : `the push to ${base} failed: ${pushed.reason}`;
}

/**
 * `git push origin` with the node's own git credentials, never asking for
 * any. No hook runs, as in the App's push: a `pre-push` hook is for the
 * person's own pushes, and a slow or failing one would fail the approval.
 */
async function pushAsNode(
  target: BaseClone,
  refspec: string,
  lease: { ref: string; expected: string },
): Promise<PushOutcome> {
  const result = await target.exec(
    "push",
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-C",
      target.clone,
      "push",
      "--porcelain",
      `--force-with-lease=${lease.ref}:${lease.expected}`,
      "origin",
      refspec,
    ],
    { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutSeconds: NETWORK_TIMEOUT },
  );
  if (result.timedOut) return { ok: false, reason: "the push timed out", refused: false };
  if (result.code === 0) return { ok: true, stdout: result.stdout, stderr: result.stderr };
  // `--porcelain` marks a ref the remote refused with `!`, and says why there.
  const refusal = /^!\t.*$/m.exec(result.stdout)?.[0].split("\t").at(-1);
  const why = [refusal, result.stderr.trim()].filter(Boolean).join(": ");
  return {
    ok: false,
    reason: redactUrl(why || `git push exited with ${result.code}`).slice(0, 2000),
    refused: refusal !== undefined,
  };
}

/**
 * The local base follows the remote's to `commit`, once that is there. One
 * that has it already stays; one with commits of its own is left as it is.
 * Never throws: returns the warning to give, if any.
 */
export async function followBase(target: BaseClone, commit: string): Promise<string | undefined> {
  const { base, clone, node } = target;
  const place = `the local ${base} of ${clone} on ${node}`;
  try {
    // Read now: another ticket's integration may have moved it since.
    const local = await commitAt(target, `refs/heads/${base}`);
    if (local !== undefined) {
      if (await isAncestor(target, commit, local)) return undefined;
      if (!(await isAncestor(target, local, commit))) {
        return `${place} has commits of its own and was left as it is: the ticket's changes are on the remote's ${base} only`;
      }
    }
    const problem = await moveBase(target, commit, local);
    return problem && `${place} doesn't follow the remote's: ${problem}`;
  } catch (error) {
    return `${place} doesn't follow the remote's: ${(error as Error).message}`;
  }
}
