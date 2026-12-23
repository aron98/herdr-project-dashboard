/**
 * The `integrate` effect (§6.3, §8.5): what happens to `board/<KEY>` when a
 * ticket enters a state that has it (`done` in the default workflow), by the
 * project's `[integrate] mode`:
 *
 * - `none`: nothing;
 * - `merge`: squash-merge the branch into `base_branch` in the project's
 *   clone on the node of the ticket's latest implementation run, with
 *   "<KEY>: <title>" as the commit message, and with `push_base` push it to
 *   the remote's base branch (`push-base.ts`);
 * - `pr` (the default): the ticket's pull request is marked ready, the
 *   person's approval posted and auto-merge turned on
 *   (`forge/pull-requests.ts`); the ticket waits in that state until it
 *   merges. A `pr` project without a supported forge or its credentials
 *   works as `none` (§8.5).
 *
 * The engine integrates **before** the ticket moves, so a branch that
 * doesn't integrate leaves the ticket in human review with an inbox item
 * `integration_failed` instead of closing it (§8.5).
 */
import type { InboxNotice, IntegrateMode, Project, Run, Ticket, Workflow } from "@herdr-board/core";
import type { GitHubAppService } from "../forge/github/credentials.ts";
import { integrationOf, pushesBase } from "../forge/integration.ts";
import { integratePullRequest } from "../forge/pull-requests.ts";
import { gitAuthorEnv, Topology } from "../nodes/topology.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import {
  baseRef,
  CheckoutError,
  clonePath,
  type Exec,
  expandHome,
  NETWORK_TIMEOUT,
  nodeCommands,
  nodeHome,
  ticketBranch,
  worktreePath,
} from "./checkout.ts";
import { checkBranchHead, checkObjects, knownBranch } from "./clone-checks.ts";
import { findNode } from "./placement.ts";
import {
  type BaseClone,
  commitAt,
  followBase,
  isAncestor,
  moveBase,
  pushBase,
} from "./push-base.ts";
import { nodeAliases } from "./start.ts";

/** Whether `state` has the effect `effect` in its `on_enter` (§6.3). */
export function hasEffect(
  workflow: Pick<Workflow, "states">,
  state: string,
  effect: "integrate" | "cleanup",
): boolean {
  const found = workflow.states.find((s) => s.id === state);
  return (found?.on_enter ?? []).some((e) => e.effect === effect);
}

export { integrateMode } from "../forge/integration.ts";

/** What integrating a ticket's branch did. */
export type IntegrationOutcome =
  | {
      ok: true;
      /**
       * `skipped`: nothing to integrate (mode `none`, or no run checked out
       * the branch);
       * `merged`: a squash commit on the base (`merge`), or the pull request
       * merged (`pr`); `unchanged`: the base already had the branch's
       * changes; `auto_merge`: the pull request merges once it can (`pr`).
       */
      result: "skipped" | "merged" | "unchanged" | "auto_merge";
      /** The squash commit (`merged` under `merge`). */
      commit?: string;
      /** The pull request's URL (`pr`). */
      pullRequest?: string;
      /** What the person should know though it integrated: the local base didn't follow the push (`push_base`). */
      warning?: string;
    }
  | { ok: false; reason: string };

/** Where and how a ticket's branch would be integrated; `undefined` when there is nothing to do. */
export interface IntegrationPlan {
  mode: Exclude<IntegrateMode, "none">;
  /** The node of the ticket's latest implementation run, whose clone has the branch. */
  node: string;
  /** That run, which knows where the branch was left (§7.12). */
  run: Run;
}

/**
 * What entering an `integrate` state would do for `ticket` (§8.5): nothing
 * under mode `none`, or for a ticket no implementation run checked out a
 * branch for (none started, or each failed before its worktree, so the
 * work, if any, was done elsewhere); otherwise the mode and the node of the
 * latest implementation run that did.
 */
export function integrationPlan(
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "key">,
): IntegrationPlan | undefined {
  const mode = integrationOf(project, store.global).effective;
  if (mode === "none") return undefined;
  const latest = store
    .runs()
    .filter(
      (r) =>
        r.kind === "implement" &&
        r.project === project.slug &&
        r.ticket === ticket.key &&
        r.branch !== null,
    )
    .reduce<Run | undefined>(
      (best, r) => (best === undefined || r.started_at >= best.started_at ? r : best),
      undefined,
    );
  if (latest === undefined) return undefined;
  return { mode, node: latest.node, run: latest };
}

export interface IntegrateOptions {
  runtime: NodeRuntime;
  topology: Topology;
  /** `worktree_root` (§12.1); the default when left out. */
  worktreeRoot?: string | undefined;
  /** The board's GitHub App (§8.6), for pull requests. */
  github?: GitHubAppService | undefined;
}

/** What the integration is for. */
export interface IntegrateRequest {
  /** The person's Approve: under `pr`, their approval is posted (§8.5). */
  approval?: boolean;
  now?: Date;
}

/**
 * The options to integrate with, from what the engine has: none without a
 * node runtime; the topology from the global config when not given.
 */
export function integrateOptions(
  store: Store,
  runtime: NodeRuntime | undefined,
  topology: Topology | undefined,
  github?: GitHubAppService | undefined,
): IntegrateOptions | undefined {
  if (!runtime) return undefined;
  return {
    runtime,
    topology: topology ?? Topology.fromConfig(store.global),
    worktreeRoot: store.global?.worktree_root,
    github,
  };
}

/** Integrations under way, by ticket: one ticket's take turns (a double click). */
const underWay = new Map<string, Promise<unknown>>();

/** Runs `work` after the integration of the same ticket under way, if any. */
export function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = underWay.get(key) ?? Promise.resolve();
  const result = before.catch(() => {}).then(work);
  const settled = result.catch(() => {});
  underWay.set(key, settled);
  settled.then(() => {
    if (underWay.get(key) === settled) underWay.delete(key);
  });
  return result;
}

/**
 * Runs `work` in the ticket's turn for moves into or after integration: the
 * person's move and decision, and the move after a review (§8.2, §8.5) take
 * turns, so a branch integrated for one of them is followed by its move
 * before another move of the ticket starts. The store's queue isn't held
 * meanwhile: a merge can take minutes, and every other write would wait.
 */
export function moveTurn<T>(project: string, key: string, work: () => Promise<T>): Promise<T> {
  return oneAtATime(`move:${project}/${key}`, work);
}

/**
 * Integrates the ticket's branch as the project's mode says (§8.5), on the
 * node of its latest implementation run. Never throws: a failure is an
 * outcome with the reason, for the `integration_failed` item.
 */
export async function integrateTicket(
  options: IntegrateOptions,
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "key" | "title">,
  request: IntegrateRequest = {},
): Promise<IntegrationOutcome> {
  const plan = integrationPlan(store, project, ticket);
  if (plan === undefined) return { ok: true, result: "skipped" };
  return oneAtATime(`${project.slug}/${ticket.key}`, async () => {
    try {
      if (plan.mode === "pr") {
        const outcome = await integratePullRequest(options.github, store, project, ticket, {
          approval: request.approval === true,
          now: request.now ?? new Date(),
        });
        if (!outcome.ok) return outcome;
        return {
          ok: true,
          result: outcome.result === "merged" ? "merged" : "auto_merge",
          pullRequest: outcome.pullRequest,
        };
      }
      const target = await integrationTarget(options, project, ticket, plan.node, plan.run);
      return await squashMerge(options, project, ticket, target);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: message };
    }
  });
}

/** The clone a ticket's branch is integrated in, on its node. */
interface Target extends BaseClone {
  /** The node's home folder, when a path needed it. */
  home: string | undefined;
  branch: string;
  /** The node's configured git identity for commits (`git_author`, §7.6); empty without one. */
  gitEnv: Record<string, string>;
}

/**
 * The clone and branches. A clone without `board/<KEY>` is a failure: a run
 * checked the branch out there, so it was deleted (or the clone replaced),
 * and closing the ticket would drop its work without a word.
 */
async function integrationTarget(
  options: IntegrateOptions,
  project: Project,
  ticket: Pick<Ticket, "key">,
  nodeName: string,
  run: Run,
): Promise<Target> {
  const spec = findNode(options.topology, nodeName);
  if (spec === undefined) throw new Error(`the node ${nodeName} is no longer in the config`);
  const node = spec.name;
  const { exec, must } = nodeCommands(options.runtime, node);
  const configuredClone = clonePath(project, node, nodeAliases(options.topology, spec, nodeName));
  const configuredWorktree = integrateWorktreePath(options.worktreeRoot, project.slug, ticket.key);
  const home = await nodeHome(must, node, [configuredClone, configuredWorktree]);
  const clone = expandHome(configuredClone, home);
  if ((await exec("clone", ["test", "-e", `${clone}/.git`])).code !== 0) {
    throw new CheckoutError("clone", `no clone of the project at ${clone} on ${node}`, false);
  }
  const branch = ticketBranch(ticket.key);
  const hasBranch =
    (
      await exec("merge", [
        "git",
        "-C",
        clone,
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${branch}^{commit}`,
      ])
    ).code === 0;
  if (!hasBranch) {
    throw new Error(
      `the clone at ${clone} on ${node} has no branch ${branch}: restore it, or set [integrate] mode = "none" to close the ticket without integrating`,
    );
  }
  // Another run on the clone may have moved the branch since its review (§7.12).
  await checkBranchHead(must, clone, ticket.key, knownBranch(run));
  return {
    node,
    exec,
    must,
    clone,
    home,
    branch,
    base: await baseBranch(must, clone, project),
    gitEnv: gitAuthorEnv(spec),
  };
}

/** `base_branch`, else the remote's default branch (D52), without `origin/`. */
async function baseBranch(
  must: Exec,
  clone: string,
  project: Pick<Project, "base_branch">,
): Promise<string> {
  if (project.base_branch) return project.base_branch;
  const ref = (
    await must("merge", ["git", "-C", clone, "symbolic-ref", "--short", baseRef(project)])
  ).stdout.trim();
  return ref.replace(/^origin\//, "");
}

/** The temporary worktree a squash merge is made in: `<worktree_root>/<project>/<KEY>-integrate`. */
export function integrateWorktreePath(
  worktreeRoot: string | undefined,
  project: string,
  ticket: string,
): string {
  return `${worktreePath(worktreeRoot, project, ticket)}-integrate`;
}

/**
 * `merge` (§8.5): after a fetch, the squash commit is made in a temporary
 * worktree detached at the local base branch, or at the remote's when the
 * local one is behind it or missing, so no working tree of the person's is
 * touched and the commit holds only the ticket's changes. The base branch then moves to
 * it: by a fast-forward in the worktree that has it checked out (which git
 * refuses if that would overwrite local changes there), else by a ref
 * update that checks nobody moved it meanwhile. A branch whose changes the
 * base already has is `unchanged`; one that conflicts fails, naming the
 * files.
 *
 * Under `push_base` the fetch must work, the squash commit is made on the
 * remote's base and pushed there first ({@link pushBase}), and then the
 * local base follows as far as it can ({@link followBase}).
 */
async function squashMerge(
  options: IntegrateOptions,
  project: Project,
  ticket: Pick<Ticket, "key" | "title">,
  target: Target,
): Promise<IntegrationOutcome> {
  const { exec, must, clone, branch, base } = target;
  const git = (...args: string[]) => ["git", "-C", clone, ...args];
  const push = pushesBase(project);
  // The remote's base as far as it can be had; an unreachable remote is a
  // failure only when the commit is to be pushed there.
  await (push ? must : exec)("fetch", git("fetch", "--prune", "origin"), {
    timeoutSeconds: NETWORK_TIMEOUT,
  });
  const old = await commitAt(target, `refs/heads/${base}`);
  const upstream = await commitAt(target, `refs/remotes/origin/${base}`);
  if (push && upstream === undefined) {
    return { ok: false, reason: `the remote has no branch ${base} to push to` };
  }
  // The squash commit goes on the remote's base when it is pushed there;
  // otherwise on the newer of the two: the local base when it has commits
  // of its own, else the remote's, so the squash holds only the ticket's
  // changes.
  let start = push ? upstream : (old ?? upstream);
  if (start === undefined) {
    return { ok: false, reason: `the clone has no branch ${base} to merge into` };
  }
  if (!push && old !== undefined && upstream !== undefined && old !== upstream) {
    if (await isAncestor(target, old, upstream)) start = upstream;
  }

  const worktree = expandHome(
    integrateWorktreePath(options.worktreeRoot, project.slug, ticket.key),
    target.home,
  );
  const inWorktree = (...args: string[]) => ["git", "-C", worktree, ...args];
  // A worktree left by an engine that stopped mid-merge goes first.
  await exec("worktree", git("worktree", "remove", "--force", worktree));
  await must("worktree", git("worktree", "prune"));
  await checkObjects(must, clone, start);
  await must("worktree", git("worktree", "add", "--detach", worktree, start));
  try {
    const merged = await exec("merge", inWorktree("merge", "--squash", branch));
    if (merged.code !== 0) {
      const conflicts = (
        await exec("merge", inWorktree("diff", "--name-only", "--diff-filter=U"))
      ).stdout
        .split("\n")
        .map((f) => f.trim())
        .filter((f) => f !== "");
      const why =
        conflicts.length > 0
          ? `conflicts in ${conflicts.join(", ")}`
          : (merged.stderr.trim() || merged.stdout.trim()).slice(0, 2000);
      return { ok: false, reason: `${branch} doesn't merge cleanly into ${base}: ${why}` };
    }
    // Nothing staged: the base already has the branch's changes.
    if ((await exec("merge", inWorktree("diff", "--cached", "--quiet"))).code === 0) {
      // A push that landed though its answer was lost, say: the local base still follows.
      return { ok: true, result: "unchanged", ...(push ? await followed(target, start) : {}) };
    }
    await must(
      "merge",
      inWorktree("commit", "-q", "-m", `${ticket.key}: ${ticket.title}`),
      Object.keys(target.gitEnv).length > 0 ? { env: target.gitEnv } : {},
    );
    const commit = (await must("merge", inWorktree("rev-parse", "HEAD"))).stdout.trim();

    if (push) {
      const refused = await pushBase(options, project, target, commit, start);
      if (refused !== undefined) return { ok: false, reason: refused };
      return { ok: true, result: "merged", commit, ...(await followed(target, commit)) };
    }
    const stuck = await moveBase(target, commit, old);
    if (stuck !== undefined) return { ok: false, reason: stuck };
    return { ok: true, result: "merged", commit };
  } finally {
    await exec("worktree", git("worktree", "remove", "--force", worktree)).catch(() => {});
  }
}

/** The local base after a push ({@link followBase}), as the outcome's `warning`. */
async function followed(target: Target, commit: string): Promise<{ warning?: string }> {
  const warning = await followBase(target, commit);
  return warning === undefined ? {} : { warning };
}

/**
 * The state a ticket waits in after its branch failed to integrate (§8.5):
 * its current state if that is a human review state (a `review` state with
 * a `notify` effect), else the workflow's first such state, else where it is.
 */
export function integrationFallback(workflow: Pick<Workflow, "states">, current: string): string {
  const human = workflow.states.filter(
    (s) => s.category === "review" && (s.on_enter ?? []).some((e) => e.effect === "notify"),
  );
  if (human.some((s) => s.id === current)) return current;
  return human[0]?.id ?? current;
}

/**
 * Adds an integration's `warning` to the ticket's `auto_done` item: a review
 * closed it, so no answer to the person carries it (§8.5).
 */
export async function warnOnAutoDone(
  store: Store,
  project: string,
  ticket: string,
  warning: string,
  now: Date,
): Promise<void> {
  const since = now.toISOString();
  try {
    await store.updateInbox((inbox) => ({
      ...inbox,
      notices: (inbox.notices ?? []).map((n) =>
        n.kind === "auto_done" && n.project === project && n.ticket === ticket && n.since === since
          ? { ...n, reason: `closed without human review; ${warning}` }
          : n,
      ),
    }));
  } catch {
    // An invalid runtime/inbox.json: the ticket is closed all the same.
  }
}

/**
 * Raises an `integration_failed` notice (§11) for a ticket that stays in
 * (or went back to) `status`. It replaces the ticket's earlier
 * `integration_failed` notices, so approving again and failing again shows
 * one item, with the latest reason. An invalid `runtime/inbox.json` loses
 * it; the store reports the file.
 */
export async function raiseIntegrationFailed(
  store: Store,
  project: string,
  ticket: string,
  status: string,
  reason: string,
  now: Date,
): Promise<void> {
  const notice: InboxNotice = {
    kind: "integration_failed",
    project,
    ticket,
    status,
    reason,
    since: now.toISOString(),
  };
  try {
    await store.updateInbox((inbox) => ({
      ...inbox,
      notices: [
        ...(inbox.notices ?? []).filter(
          (n) => !(n.kind === "integration_failed" && n.project === project && n.ticket === ticket),
        ),
        notice,
      ],
    }));
  } catch {
    // An invalid runtime/inbox.json: the ticket stays all the same.
  }
}
