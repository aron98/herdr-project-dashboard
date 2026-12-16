/**
 * The `integrate` effect (§6.3, §8.5): what happens to `board/<KEY>` when a
 * ticket enters a state that has it (`done` in the default workflow), by the
 * project's `[integrate] mode`:
 *
 * - `none`: nothing;
 * - `merge`: squash-merge the branch into `base_branch` in the project's
 *   clone on the node of the ticket's latest implementation run, with
 *   "<KEY>: <title>" as the commit message;
 * - `push`: push the branch to the clone's remote, and open a pull request
 *   when the remote is GitHub and `gh` is there. With the board's GitHub
 *   App (`[github]`, §8.6), a push to GitHub carries a token for that push
 *   only, through a one-shot credential helper (`forge/github/push.ts`).
 *
 * The engine integrates **before** the ticket moves, so a branch that
 * doesn't integrate leaves the ticket in human review with an inbox item
 * `integration_failed` instead of closing it (§8.5).
 */
import {
  CONFIG_DEFAULTS,
  type InboxNotice,
  type IntegrateMode,
  type Project,
  type Run,
  type Ticket,
  type Workflow,
} from "@herdr-board/core";
import type { GitHubAppService } from "../forge/github/credentials.ts";
import { pushWithAppToken } from "../forge/github/push.ts";
import { parseGitHubRepo, projectGitHubRepo, sameRepo } from "../forge/github/remote.ts";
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
  worktreeOfBranch,
  worktreePath,
} from "./checkout.ts";
import { findNode } from "./placement.ts";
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

/** The project's `[integrate] mode` (§8.5, §12.2), `merge` by default. */
export function integrateMode(project: Pick<Project, "integrate">): IntegrateMode {
  return project.integrate?.mode ?? CONFIG_DEFAULTS.integrate.mode;
}

/** What integrating a ticket's branch did. */
export type IntegrationOutcome =
  | {
      ok: true;
      /**
       * `skipped`: nothing to integrate (mode `none`, or no run checked out
       * the branch);
       * `merged`: a squash commit on the base; `unchanged`: the base already
       * had the branch's changes; `pushed`: the branch is on the remote.
       */
      result: "skipped" | "merged" | "unchanged" | "pushed";
      /** The squash commit (`merged`). */
      commit?: string;
      /** The pull request's URL, when one was opened or already open (`pushed`). */
      pullRequest?: string;
    }
  | { ok: false; reason: string };

/** Where and how a ticket's branch would be integrated; `undefined` when there is nothing to do. */
export interface IntegrationPlan {
  mode: Exclude<IntegrateMode, "none">;
  /** The node of the ticket's latest implementation run, whose clone has the branch. */
  node: string;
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
  const mode = integrateMode(project);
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
  return { mode, node: latest.node };
}

export interface IntegrateOptions {
  runtime: NodeRuntime;
  topology: Topology;
  /** `worktree_root` (§12.1); the default when left out. */
  worktreeRoot?: string | undefined;
  /** The board's GitHub App (§8.6); without it, pushes use the node's own git credentials. */
  github?: GitHubAppService | undefined;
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
): Promise<IntegrationOutcome> {
  const plan = integrationPlan(store, project, ticket);
  if (plan === undefined) return { ok: true, result: "skipped" };
  return oneAtATime(`${project.slug}/${ticket.key}`, async () => {
    try {
      const target = await integrationTarget(options, project, ticket, plan.node);
      return plan.mode === "merge"
        ? await squashMerge(options, project, ticket, target)
        : await pushBranch(options, project, ticket, target);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: message };
    }
  });
}

/** The clone a ticket's branch is integrated in, on its node. */
interface Target {
  node: string;
  exec: Exec;
  must: Exec;
  clone: string;
  /** The node's home folder, when a path needed it. */
  home: string | undefined;
  branch: string;
  /** The base branch's name, without `origin/`. */
  base: string;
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
 */
async function squashMerge(
  options: IntegrateOptions,
  project: Project,
  ticket: Pick<Ticket, "key" | "title">,
  target: Target,
): Promise<IntegrationOutcome> {
  const { exec, must, clone, branch, base } = target;
  const git = (...args: string[]) => ["git", "-C", clone, ...args];
  // The remote's base as far as it can be had; an unreachable remote isn't a failure.
  await exec("fetch", git("fetch", "--prune", "origin"), { timeoutSeconds: NETWORK_TIMEOUT });
  const local = await exec("merge", git("rev-parse", "--verify", "--quiet", `refs/heads/${base}`));
  const old = local.code === 0 && local.stdout.trim() !== "" ? local.stdout.trim() : undefined;
  const remote = await exec(
    "merge",
    git("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}^{commit}`),
  );
  const upstream =
    remote.code === 0 && remote.stdout.trim() !== "" ? remote.stdout.trim() : undefined;
  // The squash commit goes on the newer of the two: the local base when it
  // has commits of its own, else the remote's, so the squash holds only the
  // ticket's changes.
  let start = old ?? upstream;
  if (start === undefined) {
    return { ok: false, reason: `the clone has no branch ${base} to merge into` };
  }
  if (old !== undefined && upstream !== undefined && old !== upstream) {
    const behind = await exec("merge", git("merge-base", "--is-ancestor", old, upstream));
    if (behind.code === 0) start = upstream;
  }

  const worktree = expandHome(
    integrateWorktreePath(options.worktreeRoot, project.slug, ticket.key),
    target.home,
  );
  const inWorktree = (...args: string[]) => ["git", "-C", worktree, ...args];
  // A worktree left by an engine that stopped mid-merge goes first.
  await exec("worktree", git("worktree", "remove", "--force", worktree));
  await must("worktree", git("worktree", "prune"));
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
      return { ok: true, result: "unchanged" };
    }
    await must(
      "merge",
      inWorktree("commit", "-q", "-m", `${ticket.key}: ${ticket.title}`),
      Object.keys(target.gitEnv).length > 0 ? { env: target.gitEnv } : {},
    );
    const commit = (await must("merge", inWorktree("rev-parse", "HEAD"))).stdout.trim();

    const listed = await must("merge", git("worktree", "list", "--porcelain"));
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
      if (forward.code !== 0) {
        const why = (forward.stderr.trim() || forward.stdout.trim()).slice(0, 2000);
        return {
          ok: false,
          reason: `${base} is checked out at ${checkedOut} and can't move to the squash commit: ${why}`,
        };
      }
    } else {
      // `""` as the old value: the branch must not exist yet.
      const moved = await exec("merge", git("update-ref", `refs/heads/${base}`, commit, old ?? ""));
      if (moved.code !== 0) {
        const why = (moved.stderr.trim() || moved.stdout.trim()).slice(0, 2000);
        return { ok: false, reason: `${base} moved during the merge: ${why}` };
      }
    }
    return { ok: true, result: "merged", commit };
  } finally {
    await exec("worktree", git("worktree", "remove", "--force", worktree)).catch(() => {});
  }
}

/** Whether a remote URL is on GitHub (`git@github.com:…`, `https://github.com/…`). */
export function isGitHubRemote(url: string): boolean {
  return /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?github\.com[:/]/i.test(url.trim());
}

/**
 * `push` (§8.5): pushes `board/<KEY>` to the clone's `origin`, then, when
 * that remote is GitHub and `gh` is on the node, opens a pull request into
 * the base branch, titled "<KEY>: <title>". A pull request that is already
 * open for the branch is kept. When the project's `repo` is on GitHub and
 * the board's App is set up (§8.6), the push goes to that repository's
 * HTTPS address with a token for that push only, as `board doctor` checks
 * it (the project's `repo`, not the clone's `origin`, decides both); an App
 * that is set up but can't be used fails the push rather than falling back
 * to the node's credentials.
 */
async function pushBranch(
  options: IntegrateOptions,
  project: Project,
  ticket: Pick<Ticket, "key" | "title">,
  target: Target,
): Promise<IntegrationOutcome> {
  const { exec, clone, branch, base } = target;
  const url = (await exec("push", ["git", "-C", clone, "remote", "get-url", "origin"])).stdout;
  const repo = projectGitHubRepo(project);
  const app =
    repo && options.github ? await options.github.state() : { configured: false as const };
  if (repo && app.configured) {
    if (!app.ok) return { ok: false, reason: `pushing ${branch} failed: ${app.problem}` };
    const pushed = await pushWithAppToken(
      app.app,
      (argv, execOptions) => exec("push", argv, execOptions),
      { repo, clone, refspec: `refs/heads/${branch}:refs/heads/${branch}` },
    );
    if (!pushed.ok) return { ok: false, reason: `pushing ${branch} failed: ${pushed.reason}` };
    // The push went to the HTTPS address, not to `origin`, so git didn't
    // move the clone's `origin/<branch>`: move it, when `origin` is that
    // repository, so that whatever reads it later as what was pushed (a
    // lease, for one) sees this push. A failure here doesn't undo the push.
    const origin = parseGitHubRepo(url);
    if (origin !== undefined && sameRepo(origin, repo))
      await exec("push", [
        "git",
        "-C",
        clone,
        "update-ref",
        `refs/remotes/origin/${branch}`,
        `refs/heads/${branch}`,
      ]).catch(() => undefined);
  } else {
    const pushed = await exec(
      "push",
      ["git", "-C", clone, "push", "origin", `${branch}:${branch}`],
      { timeoutSeconds: NETWORK_TIMEOUT },
    );
    if (pushed.code !== 0 || pushed.timedOut) {
      const why = pushed.timedOut
        ? "timed out"
        : (pushed.stderr.trim() || pushed.stdout.trim()).slice(0, 2000);
      return { ok: false, reason: `pushing ${branch} failed: ${why}` };
    }
  }
  if (!isGitHubRemote(url)) return { ok: true, result: "pushed" };
  if ((await exec("pull_request", ["sh", "-c", "command -v gh"])).code !== 0) {
    return { ok: true, result: "pushed" };
  }
  const body = `${ticket.key} (${project.name}), integrated by the Herdr board.`;
  const created = await exec(
    "pull_request",
    [
      "gh",
      "pr",
      "create",
      "--head",
      branch,
      "--base",
      base,
      "--title",
      `${ticket.key}: ${ticket.title}`,
      "--body",
      body,
    ],
    { cwd: clone, timeoutSeconds: NETWORK_TIMEOUT },
  );
  const output = `${created.stdout}\n${created.stderr}`;
  const link = /https:\/\/\S+\/pull\/\d+/.exec(output)?.[0];
  if (created.code === 0 || /already exists/i.test(output)) {
    return { ok: true, result: "pushed", ...(link ? { pullRequest: link } : {}) };
  }
  const why = (created.stderr.trim() || created.stdout.trim()).slice(0, 2000);
  return { ok: false, reason: `${branch} is pushed, but opening a pull request failed: ${why}` };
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
