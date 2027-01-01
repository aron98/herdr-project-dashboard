/**
 * Starting an implementation run (§7.6): the run record and its token, the
 * ticket's transition with the actor `agent`, the checkout (§7.5), the
 * terminal (`--no-parent`, `board.*` and `herdr.*` labels, D22) and the task.
 */
import { randomBytes } from "node:crypto";
import {
  ACCEPTANCE_WAIT,
  type AccountMark,
  awaitsAcceptance,
  canTransition,
  chooseNode,
  grantedPermissions,
  isRunInProgress,
  latestDecision,
  latestFixRequest,
  latestImplementationRun,
  latestReview,
  omacProfileName,
  type Project,
  type PromptContext,
  pendingFix,
  permissionSetViews,
  type ResolvedProfile,
  type Run,
  type RunElevation,
  type RunPermissions,
  requestedChanges,
  resolveProfile,
  type Sandbox,
  SELF_NODE,
  setsEnforced,
  type Ticket,
  type Workflow,
} from "@herdr-board/core";
import { generateToken } from "../api/token.ts";
import { RUN_LABEL } from "../nodes/service.ts";
import { gitAuthorEnv, type NodeSpec, type Topology } from "../nodes/topology.ts";
import type { NodeRuntime, TerminalInfo } from "../runtime/types.ts";
import { requireOmac, runCommand } from "../sandbox/omac.ts";
import { makeScratch, writeOmacProfile } from "../sandbox/run-files.ts";
import type { Store } from "../store/store.ts";
import { transitionContext } from "../views/tickets.ts";
import {
  type AccountRouting,
  accountEnv,
  handoffNote,
  handoffOf,
  linkHandoff,
  requireAccount,
  routingRecord,
} from "./accounts.ts";
import { killAgent } from "./actions.ts";
import { briefFor } from "./brief.ts";
import { prepareCheckout } from "./checkout.ts";
import { knownBranch } from "./clone-checks.ts";
import { SignOffError, type TakenElevation, takeElevation } from "./elevation.ts";
import type { DispatchCandidate } from "./placement.ts";
import { renderTask } from "./prompts.ts";
import { type DeliverOptions, deliverTask } from "./task.ts";

/** The labels every run terminal carries (§7.6). */
export const TICKET_LABEL = "board.ticket";
export const PROJECT_LABEL = "board.project";
export const SPACE_LABEL = "herdr.space";
export const TAB_LABEL = "herdr.tab";
/** A chat run's chat (§9.3). */
export const CHAT_LABEL = "board.chat";

/** The profile an implementation run uses when the state's `dispatch` effect names none. */
export const DEFAULT_IMPLEMENTER = "implementer";

/** The tab of a planning run, which has no ticket (§9.1). */
export const PLAN_TAB = "plan";
/** The tab of a chat run, which has none either (§9.3). */
export const CHAT_TAB = "chat";

/**
 * The labels of a run's terminal (§7.6). A planning run has no ticket: it
 * has no `board.ticket` label, and its tab is `plan`; nor has a chat run,
 * whose tab is `chat` and which names its chat.
 */
export function runLabels(
  run: Pick<Run, "id" | "project" | "ticket"> & Partial<Pick<Run, "chat">>,
): Record<string, string> {
  return {
    [RUN_LABEL]: run.id,
    ...(run.ticket !== null ? { [TICKET_LABEL]: run.ticket } : {}),
    [PROJECT_LABEL]: run.project,
    ...(run.chat !== undefined ? { [CHAT_LABEL]: run.chat } : {}),
    [SPACE_LABEL]: `board-${run.project}`,
    [TAB_LABEL]: run.ticket ?? (run.chat !== undefined ? CHAT_TAB : PLAN_TAB),
  };
}

/**
 * How long an omac run's one-time bridge code can be spent (§7.9), counted
 * from the moment its terminal starts: the checkout before it may take far
 * longer.
 */
export const BRIDGE_CODE_TTL_MS = 5 * 60_000;

/**
 * What a run gets to act on the board with (§7.6, §13.2): its run token, or
 * for a run in the `omac` sandbox a one-time bridge code, which the
 * `board-bridge` sidecar exchanges for the token outside the sandbox (§7.9).
 */
export type RunCredential = { token: string } | { bridgeCode: string };

/** A new credential for a run of a profile with this sandbox. */
export function newCredential(sandbox: Sandbox | undefined): RunCredential {
  return sandbox === "omac" ? { bridgeCode: generateToken() } : { token: generateToken() };
}

/**
 * The credential as `Store.writeRun` keeps it when the run is first
 * written: the token. A bridge code is kept only by {@link grantBridgeCode},
 * as the terminal starts.
 */
export function storedCredential(credential: RunCredential): { token?: string } {
  return "token" in credential ? { token: credential.token } : {};
}

/**
 * Right before a run's terminal starts: gives an omac run its bridge code,
 * spendable for {@link BRIDGE_CODE_TTL_MS} from now (§7.9). The window
 * starts here, not when the run was written, so a long checkout doesn't
 * use it up. Does nothing for a run with a token.
 */
export async function grantBridgeCode(
  store: Store,
  run: Pick<Run, "id">,
  credential: RunCredential,
  now: Date,
): Promise<void> {
  if (!("bridgeCode" in credential)) return;
  await store.grantBridgeCode(
    run.id,
    credential.bridgeCode,
    new Date(now.getTime() + BRIDGE_CODE_TTL_MS),
  );
}

/**
 * The environment of a run's terminal (§7.6), with the node's git identity
 * when the config gives it one. An omac run gets `BOARD_BRIDGE_CODE` instead
 * of `BOARD_TOKEN`, so the token never enters the sandbox (§7.9). A run that
 * only reads has its scratch folder as `TMPDIR`, and an omac run's global git
 * config is the one the engine wrote for it (§7.12). A chat run also gets its
 * chat's id (§9.3).
 */
export function runEnv(
  run: Pick<Run, "id" | "ticket"> & Partial<Pick<Run, "chat" | "scratch" | "git_config">>,
  credential: string | RunCredential,
  engineUrl: string,
  node?: Pick<NodeSpec, "gitAuthor">,
): Record<string, string> {
  const secret =
    typeof credential === "string"
      ? { BOARD_TOKEN: credential }
      : "token" in credential
        ? { BOARD_TOKEN: credential.token }
        : { BOARD_BRIDGE_CODE: credential.bridgeCode };
  return {
    ...(node ? gitAuthorEnv(node) : {}),
    // A commit starts no gc, which a sandboxed run couldn't finish (§7.12).
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "gc.auto",
    GIT_CONFIG_VALUE_0: "0",
    ...(run.git_config !== undefined ? { GIT_CONFIG_GLOBAL: run.git_config } : {}),
    ...(run.scratch !== undefined ? { TMPDIR: run.scratch } : {}),
    BOARD_URL: engineUrl,
    ...secret,
    BOARD_TICKET: run.ticket ?? "",
    BOARD_RUN: run.id,
    ...(run.chat !== undefined ? { BOARD_CHAT: run.chat } : {}),
  };
}

/**
 * Checks that the run's node has what the profile's sandbox needs (§7.9):
 * for `omac`, omac-herdr 0.5.0 or newer and `board-bridge`. Throws why not.
 */
export async function checkSandbox(
  runtime: NodeRuntime,
  profile: Pick<ResolvedProfile, "sandbox">,
  node: string,
): Promise<void> {
  if (profile.sandbox === "omac") await requireOmac(runtime, node);
}

/**
 * What a run needs on its node once its worktree is there (§7.12): a
 * scratch folder for a run that only reads, whatever its sandbox, and for
 * an omac run its git config and the sandbox profile of its granted sets. Each is on the run's
 * record, so it goes when the run ends. Throws when a set can't be applied.
 */
export async function prepareRunFiles(
  options: Pick<StartRunOptions, "store" | "runtime">,
  run: Run,
  profile: ResolvedProfile,
  checkout: { worktree: string; clone: string },
  /** The account the run was routed to: omac opens the config home its `env` names. */
  routing: Pick<AccountRouting, "env"> | undefined,
): Promise<Run> {
  const { store, runtime } = options;
  let prepared = run;
  if (run.kind !== "implement") {
    const scratch = await makeScratch(runtime, run);
    prepared = await store.updateRun(run.id, (current) => ({ ...current, scratch }));
  }
  if (profile.sandbox !== "omac") return prepared;
  // On the record first, so a file written as the engine stops is removed too.
  prepared = await store.updateRun(run.id, (current) => ({
    ...current,
    sandbox_profile: omacProfileName(run.id),
  }));
  const gitConfig = await writeOmacProfile(
    runtime,
    store,
    prepared,
    profile,
    checkout,
    routing?.env,
  );
  return store.updateRun(run.id, (current) => ({ ...current, git_config: gitConfig }));
}

/** The profile of the `dispatch` effect of a state (§6.3), if it has one. */
export function dispatchProfile(workflow: Pick<Workflow, "states">, state: string): string {
  const effect = workflow.states
    .find((s) => s.id === state)
    ?.on_enter?.find((e) => e.effect === "dispatch");
  return effect?.profile ?? DEFAULT_IMPLEMENTER;
}

/** A new run id: `r_` and 12 hex digits, unused in the store. */
export function newRunId(store: Store): string {
  for (;;) {
    const id = `r_${randomBytes(6).toString("hex")}`;
    if (!store.run(id)) return id;
  }
}

export interface StartRunOptions {
  store: Store;
  runtime: NodeRuntime;
  topology: Topology;
  /** Where profiles' own prompt templates are (`~/.config/herdr-board`, §12.3). */
  configDir: string;
  /** `BOARD_URL` for the agent, or how to find it for the run's node (it may throw why not). */
  engineUrl: string | ((node: NodeSpec) => string);
  now: () => Date;
  /** For `task = "send"` (tests shorten the wait for `idle`). */
  delivery?: Pick<DeliverOptions, "timeoutMs" | "verbatim">;
  /**
   * Restarting a stopped or failed run (§7.8), or a rework run (§8.3): the
   * ticket is already in the candidate's `to` state, so it doesn't move; the
   * run is cancelled if it has left that state.
   */
  restart?: boolean;
  /** The accounts marked unavailable after a usage limit (§7.11); none by default. */
  accountMarks?: () => readonly AccountMark[];
  /**
   * Why the recorded run may no longer start, or `undefined` while it may.
   * Asked again after every step of the start ({@link whileDue}). By default
   * a run is dropped once its ticket has left the state it runs for ({@link
   * movedAway}, §7.6); a hand-off has its own rules (§7.11).
   */
  dropped?: (run: Run) => string | undefined;
}

/** Thrown inside a start whose run may no longer start (`StartRunOptions.dropped`). */
export class StartDropped extends Error {}

/**
 * Awaits a step of a run's start, then throws {@link StartDropped} when the
 * run was dropped meanwhile, so nothing after the step happens.
 */
export async function whileDue<T>(
  options: Pick<StartRunOptions, "dropped">,
  run: Run,
  step: Promise<T>,
): Promise<T> {
  const result = await step;
  const reason = options.dropped?.(run);
  if (reason !== undefined) throw new StartDropped(reason);
  return result;
}

/**
 * Why a run that is starting is dropped: its ticket is gone or `left` the
 * state the run is for, moved by the person while the start was under way.
 * A ticket the run itself moved by submitting (an agent can be that quick)
 * hasn't left: its submission is on the run before the ticket moves. `left`
 * may give another reason than a move to drop the run for.
 */
export function movedAway(
  store: Store,
  run: Run,
  left: (ticket: Ticket) => boolean | string,
): string | undefined {
  const latest = store.run(run.id) ?? run;
  if (latest.submitted_at !== undefined) return undefined;
  if (latest.kind === "implement" && latest.head !== undefined) return undefined;
  const ticket = store.ticket(run.project, run.ticket as string);
  // Deleted: a file that is only invalid for now keeps its last valid version (§5.6).
  if (ticket === undefined) return `${run.ticket} no longer exists`;
  const why = left(ticket);
  if (why === true) return `${ticket.key} was moved to ${ticket.status} meanwhile`;
  return why === false ? undefined : why;
}

/**
 * Starts a run's terminal and records it (`working`). The run may be dropped
 * until the very call that starts it; one dropped while that call was under
 * way has its agent killed again before {@link StartDropped} is thrown.
 */
export async function launch(
  options: StartRunOptions,
  run: Run,
  node: string,
  argv: string[],
  start: { cwd: string; env: Promise<Record<string, string>> },
): Promise<Run> {
  const { store, runtime } = options;
  const env = await whileDue(options, run, start.env);
  const terminal: TerminalInfo = await runtime.start(node, argv, {
    cwd: start.cwd,
    labels: runLabels(run),
    env,
  });
  const reason = options.dropped?.(run);
  const started = await store.updateRun(run.id, (current) => ({
    ...current,
    terminal: terminal.address,
    // The tracker (§7.8) may have seen it already.
    state: current.state === "starting" ? "working" : current.state,
  }));
  if (reason !== undefined) {
    await killAgent(runtime, started);
    throw new StartDropped(reason);
  }
  return started;
}

/**
 * Ends a run whose start didn't go through: `cancelled` and marked `dropped` when it was dropped
 * (also when a step failed after that), else `failed`. One whose agent was
 * started and couldn't be killed is `failed`, so the person sees it.
 */
export async function endStart(
  options: Pick<StartRunOptions, "store" | "now" | "dropped">,
  run: Run,
  error: unknown,
): Promise<StartRunResult> {
  const message = error instanceof Error ? error.message : String(error);
  const launched = (options.store.run(run.id) ?? run).terminal !== null;
  const dropped =
    error instanceof StartDropped ? message : launched ? undefined : options.dropped?.(run);
  const ended = await options.store.updateRun(run.id, ({ error: _, ...current }) => ({
    ...current,
    state: dropped !== undefined ? "cancelled" : "failed",
    ended_at: options.now().toISOString(),
    ...(dropped !== undefined ? { dropped: true as const } : { error: message }),
  }));
  return dropped !== undefined
    ? { started: false, run: ended, reason: dropped }
    : { started: false, run: ended, error: message };
}

/**
 * The environment of a routed run's terminal (§7.11): the account's `env`,
 * with a leading `~` under the node's home, then the run's own ({@link
 * runEnv}), which an account can't change.
 */
export async function routedEnv(
  runtime: NodeRuntime,
  node: string,
  routing: AccountRouting | undefined,
  env: Record<string, string>,
): Promise<Record<string, string>> {
  if (routing === undefined) return env;
  return { ...(await accountEnv(runtime, node, routing.env)), ...env };
}

export type StartRunResult =
  /** The ticket moved and the terminal runs; `delivered` settles once a `send` task is in. */
  | { started: true; run: Run; delivered: Promise<void> }
  /**
   * The ticket couldn't move (it changed since it was planned), or the
   * hand-off was dropped during its start (§7.11): the run was cancelled.
   */
  | { started: false; run: Run; reason: string }
  /** The ticket moved, but the run failed before its agent got the task. */
  | { started: false; run: Run; error: string };

/**
 * Starts an implementation run for a planned ticket (§7.6):
 *
 * 1. routes it to an account of the pool (§7.11), if there is one: when no
 *    account fits, nothing starts and an {@link AccountsExhaustedError} is
 *    thrown; then records the run (`starting`) with a new run token, and
 *    its account, model, effort and tier;
 * 2. moves the ticket to the planned `active` state as the agent; if that is
 *    no longer allowed the run is cancelled;
 * 3. prepares the checkout on the node (§7.5) and renders the task (§7.7);
 * 4. starts the profile's command (with the account's harness, model and
 *    effort) in a kept terminal without a parent, with the run's labels and
 *    environment (and the account's `env`), and records it (`working`);
 * 5. delivers the task (§7.6): in the command for `task = "argv"`, typed in
 *    once the agent is idle for `task = "send"`, in the background.
 *
 * A failure after the ticket moved fails the run with its `error` and
 * leaves the ticket where it is, which raises `agent_stopped` (§7.8). A
 * ticket the person moves on before the agent runs cancels the run, whose
 * agent isn't started, or is killed again ({@link movedAway}).
 */
export async function startRun(
  base: StartRunOptions,
  project: Project,
  candidate: DispatchCandidate & {
    /** The profile, for a rework run (§8.3); the `dispatch` effect's of `to` by default. */
    profile?: string;
    /**
     * The account, already chosen by {@link requireAccount} (a rework run
     * routes before it ends the runs it replaces); routed here by default.
     */
    routing?: AccountRouting;
    /**
     * The run this one takes over from after a usage limit (§7.11): the new
     * run records it, and its task and `.board/ticket.md` carry the note.
     */
    handoff?: Run;
    /**
     * What the run is elevated to, when it continues another's work (the
     * person's restart, §7.8, or a hand-off, §7.11); the ticket's grant by default (§7.12).
     */
    elevation?: RunElevation;
  },
): Promise<StartRunResult> {
  const { store, runtime, now } = base;
  const { ticket, to, node, handoff } = candidate;
  const options: StartRunOptions = {
    ...base,
    dropped: base.dropped ?? ((run) => movedAway(store, run, (t) => t.status !== to)),
  };
  const profileName = candidate.profile ?? dispatchProfile(project.workflow, to);
  const asking = store.ticket(project.slug, ticket.key) ?? ticket;
  const resolved = resolveProfile(profileName, store.global, project);
  const routing =
    candidate.routing ??
    (resolved &&
      requireAccount(store, project, {
        kind: "implement",
        ticket,
        profile: resolved,
        now: now(),
        marks: options.accountMarks?.(),
      }));
  const credential = newCredential(resolved?.sandbox);
  const sandbox = resolved?.sandbox;
  // A ticket that doesn't move takes its elevation before anything is
  // recorded: a run cancelled for a missing sign-off would count as the
  // rework done. One that moves takes it as it moves.
  let taken: TakenElevation | undefined = options.restart
    ? takeElevation(store, project, asking, profileName, candidate.elevation)
    : undefined;
  let run: Run = await store.writeRun(
    {
      id: newRunId(store),
      kind: "implement",
      project: project.slug,
      ticket: ticket.key,
      profile: profileName,
      node: node.name,
      terminal: null,
      worktree: null,
      branch: null,
      state: "starting",
      ...routingRecord(routing),
      ...(handoff !== undefined ? { handed_off_from: handoff.id } : {}),
      started_at: now().toISOString(),
      ended_at: null,
      // Its sets as the ticket asks for them now; they never change while it runs (§7.12).
      permissions: grantedPermissions(
        "implement",
        asking,
        project,
        setsEnforced(sandbox),
        taken?.elevation,
      ),
    },
    storedCredential(credential),
  );
  if (handoff !== undefined) await linkHandoff(store, handoff, run);
  // 2. The ticket moves first, so nothing else starts a run for it.
  let moved: Ticket;
  // The sets as the ticket asks for them when it moves, worked out with the
  // same project as the wait check, so a pre-approval removed in between
  // can't drop a set from the grant unnoticed (§7.12).
  let granted: RunPermissions | undefined;
  try {
    moved = options.restart
      ? stillIn(store, project, ticket.key, to)
      : await store.updateTicket(
          project.slug,
          ticket.key,
          (current) => {
            const p = store.project(project.slug) ?? project;
            if (awaitsAcceptance(current)) throw new TransitionRefused([ACCEPTANCE_WAIT]);
            const check = canTransition(
              current,
              to,
              { type: "agent", ticket: current.key },
              // Capacity was checked when the run was planned; the new run counts now.
              transitionContext(store, p, current, true, now()),
            );
            if (!check.allowed) throw new TransitionRefused(check.reasons.map((r) => r.message));
            // Readiness saw the ticket as it was planned: a set asked for since
            // that needs sign-off (or is unknown) makes the run wait, never start
            // without it (§7.1 rule 5, §7.12).
            taken = takeElevation(store, p, current, profileName);
            granted = grantedPermissions(
              "implement",
              current,
              p,
              setsEnforced(sandbox),
              taken.elevation,
            );
            return { ...current, status: to, updated: now().toISOString() };
          },
          `agent:${run.id}`,
        );
  } catch (error) {
    taken?.giveBack();
    const message = error instanceof Error ? error.message : String(error);
    const reason = error instanceof SignOffError ? `the ticket can't move: ${message}` : message;
    return endStart(options, run, new StartDropped(reason));
  }
  // A restart doesn't move the ticket: its sets as it asks for them now.
  granted ??= grantedPermissions(
    "implement",
    moved,
    store.project(project.slug) ?? project,
    setsEnforced(sandbox),
    taken?.elevation,
  );
  await store.grants.written();
  // They may have changed since the run was recorded.
  if (JSON.stringify(granted) !== JSON.stringify(run.permissions)) {
    run = await store.updateRun(run.id, (current) => ({ ...current, permissions: granted }));
  }

  const due = <T>(step: Promise<T>) => whileDue(options, run, step);
  try {
    const engineUrl =
      typeof options.engineUrl === "function" ? options.engineUrl(node) : options.engineUrl;
    const profile = routing?.profile ?? resolved;
    if (!profile) throw new Error(`no agent profile named ${profileName}`);
    const task = await due(
      renderTask(profile, promptContext(store, project, moved, run, handoff), options.configDir),
    );
    await due(checkSandbox(runtime, profile, node.name));

    // 3. The checkout, without an agent of an earlier run still in it.
    await due(endRestingAgents(options, run));
    const checkout = await prepareCheckout(runtime, {
      node: node.name,
      aliases: nodeAliases(options.topology, node, chooseNode(moved, project, store.global).node),
      project,
      ticket: moved.key,
      worktreeRoot: store.global?.worktree_root,
      brief: briefFor(store, project, moved, handoff && handoffNote(handoff)),
      fresh: startsAfresh(store, project.slug, moved.key),
      known: knownBranch(earlierOnNode(store, run)),
    });
    run = await store.updateRun(run.id, (current) => ({
      ...current,
      worktree: checkout.worktree,
      clone: checkout.clone,
      branch: checkout.branch,
      ...(checkout.expectedHead !== undefined ? { expected_head: checkout.expectedHead } : {}),
      ...(checkout.diverged ? { diverged: true as const } : {}),
    }));

    // 4. The terminal; an omac run's bridge code is spendable from here (§7.9).
    run = await due(prepareRunFiles(options, run, profile, checkout, routing));
    await due(grantBridgeCode(store, run, credential, now()));
    run = await launch(
      options,
      run,
      node.name,
      runCommand(profile, task, checkout.worktree, run.sandbox_profile),
      {
        cwd: checkout.worktree,
        env: routedEnv(runtime, node.name, routing, runEnv(run, credential, engineUrl, node)),
      },
    );

    // 5. The task.
    const delivered = deliver(options, run, profile, task, run.terminal as string);
    return { started: true, run, delivered };
  } catch (error) {
    return endStart(options, run, error);
  }
}

/** The ticket's implementation run before `run` that had its branch on the same node. */
function earlierOnNode(store: Store, run: Run): Run | undefined {
  return latestImplementationRun(
    store
      .runs()
      .filter(
        (r) =>
          r.project === run.project &&
          r.ticket === run.ticket &&
          r.node === run.node &&
          r.id !== run.id &&
          r.branch !== null,
      ),
  );
}

/**
 * Kills the agents of the ticket's earlier implementation runs on the node
 * that have ended (§7.8): a stopped run's agent still rests in the worktree
 * after a cancel or a take over, as does one that submitted while resting,
 * and the new run must work there alone. Only live terminals on the node
 * whose `board.run` label names one of those runs are killed: a run's
 * stored address may since have been reused by an unrelated terminal.
 */
async function endRestingAgents(options: StartRunOptions, current: Run): Promise<void> {
  const ended = new Map(
    options.store
      .runs()
      .filter(
        (r) =>
          r.kind === "implement" &&
          r.project === current.project &&
          r.ticket === current.ticket &&
          r.node === current.node &&
          r.id !== current.id &&
          r.terminal !== null &&
          !isRunInProgress(r),
      )
      .map((r) => [r.id, r]),
  );
  if (ended.size === 0) return;
  const labels: Record<string, string> = { [PROJECT_LABEL]: current.project };
  if (current.ticket !== null) labels[TICKET_LABEL] = current.ticket;
  const terminals = await options.runtime.list(current.node, labels);
  for (const terminal of terminals) {
    const run = ended.get(terminal.labels[RUN_LABEL] ?? "");
    if (run === undefined || terminal.state !== "live") continue;
    await killAgent(options.runtime, { ...run, terminal: terminal.address });
  }
}

/** Delivers a `send` task in the background; a failure fails the run (§7.6). */
export function deliver(
  options: StartRunOptions,
  run: Run,
  profile: ResolvedProfile,
  task: string,
  terminal: string,
): Promise<void> {
  if (profile.task === "argv") return Promise.resolve();
  const { store, now } = options;
  return deliverTask(options.runtime, terminal, profile, task, {
    ...options.delivery,
    labels: { [RUN_LABEL]: run.id },
  }).then(
    () => undefined,
    async (error: unknown) => {
      const message = `the task wasn't delivered: ${
        error instanceof Error ? error.message : String(error)
      }`;
      await store.updateRun(run.id, (current) =>
        current.ended_at !== null
          ? undefined
          : { ...current, state: "failed", ended_at: now().toISOString(), error: message },
      );
    },
  );
}

/**
 * What the task prompt needs (§7.7): the ticket, the rejected review a
 * rework run fixes, the person's comment from "Request changes" (§8.4)
 * when it is the latest word on the ticket, and the pull request's fix
 * request (§8.5) while it is; the sets the run is granted (§7.12) and, when
 * it continues a run that ended to ask for more, that run's request.
 */
function promptContext(
  store: Store,
  project: Project,
  ticket: Ticket,
  run: Run,
  handoff: Run | undefined,
): PromptContext {
  const latest = latestReview(store.reviews(project.slug), ticket.key);
  const decision = latestDecision(store.decisions(project.slug), ticket.key);
  const comment = requestedChanges(ticket.key, latest, decision, store.runs());
  const fix = pendingFix(
    ticket.key,
    latest,
    decision,
    latestFixRequest(store.fixRequests(project.slug), ticket.key),
  );
  return {
    kind: "implement",
    ticket: { key: ticket.key, title: ticket.title },
    project: { name: project.name },
    // A fix run answers the pull request, not an earlier review (§8.5).
    ...(latest && latest.verdict === "reject" && !fix
      ? { review: { round: latest.round, findings: latest.findings, criteria: latest.criteria } }
      : {}),
    ...(comment ? { comment } : {}),
    ...(handoff !== undefined ? { handoff: handoffOf(handoff) } : {}),
    ...(fix ? { fix } : {}),
    ...promptPermissions(store, run),
    ...continuedRequest(store, run),
  };
}

/** A run's granted sets, and those it may ask for, as its task prompt lists them (§12.3). */
export function promptPermissions(
  store: Store,
  run: Pick<Run, "permissions">,
): Pick<PromptContext, "permissions" | "requestable"> {
  const views = permissionSetViews(store.global, []);
  const sets = run.permissions?.sets ?? [];
  return {
    permissions: views.filter((view) => sets.includes(view.name)),
    requestable: views.filter((view) => !view.builtin),
  };
}

/**
 * The request of the ticket's implementation run before `run`, when that
 * one ended to ask for more (§7.12) and this one has some of it.
 */
function continuedRequest(store: Store, run: Run): Pick<PromptContext, "elevation"> {
  const before = latestImplementationRun(
    store
      .runs()
      .filter((r) => r.project === run.project && r.ticket === run.ticket && r.id !== run.id),
  );
  const request = before?.elevation_requested;
  if (request === undefined) return {};
  const has = run.permissions?.sets ?? [];
  return {
    elevation: {
      granted: request.sets.filter((set) => has.includes(set)),
      refused: request.sets.filter((set) => !has.includes(set)),
      reason: request.reason,
    },
  };
}

/**
 * Other names a project's `[nodes.*]` may use for the node: `self` and the
 * name as chosen, when that names the same node (a run placed for its
 * capabilities, §7.3, may go to another node than the one chosen).
 */
export function nodeAliases(topology: Topology, node: NodeSpec, chosen: string): string[] {
  const aliases = new Set<string>();
  if (chosen !== node.name && sameNode(topology, chosen, node)) aliases.add(chosen);
  if (node === topology.control && node.name !== SELF_NODE) aliases.add(SELF_NODE);
  return [...aliases];
}

function sameNode(topology: Topology, name: string, node: NodeSpec): boolean {
  try {
    return topology.node(name) === node;
  } catch {
    return false;
  }
}

/** The ticket of a restarted run, if it is still in `state`; throws otherwise. */
function stillIn(store: Store, project: Project, key: string, state: string): Ticket {
  const current = store.ticket(project.slug, key);
  if (!current) throw new Error(`${key} no longer exists`);
  if (current.status !== state) {
    throw new Error(`${key} is no longer in ${state} (it is in ${current.status})`);
  }
  if (awaitsAcceptance(current)) throw new Error(`${key} can't start: ${ACCEPTANCE_WAIT}`);
  return current;
}

class TransitionRefused extends Error {
  constructor(reasons: string[]) {
    super(`the ticket can't move: ${reasons.join("; ")}`);
  }
}

/**
 * Whether a ticket's next implementation run starts `board/<KEY>` afresh
 * from the base (§7.5): its pull request merged, and no implementation run
 * has started since, so its work is in the base already.
 */
export function startsAfresh(store: Store, project: string, ticket: string): boolean {
  const record = store.prs?.get(project, ticket);
  if (record?.state !== "merged" || record.merged_at == null) return false;
  const merged = Date.parse(record.merged_at);
  return !store
    .runs()
    .some(
      (r) =>
        r.kind === "implement" &&
        r.project === project &&
        r.ticket === ticket &&
        r.branch !== null &&
        !(Date.parse(r.started_at) < merged),
    );
}
