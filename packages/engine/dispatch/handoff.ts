/**
 * Usage limits and hand-offs (§7.11). When a run's agent rests, becomes
 * blocked or its terminal ends without a submission, the tracker asks
 * {@link checkLimit} to read its terminal: a harness's own limit message
 * marks the account until its reset, and the run ends as
 * `stopped` with its `limit` (its agent killed, no `agent_stopped`). The
 * dispatcher then starts its hand-off before new tickets
 * ({@link pendingHandoffs}, {@link startHandoff}): a run of the same kind
 * for the same ticket, on the same node, with the same profile, routed again
 * (the marked account is skipped), in the same worktree, with a hand-off
 * note, keeping the sets the person approved for the run (§7.12). While no
 * account fits, the hand-off waits.
 */
import {
  ACCEPTANCE_WAIT,
  type AccountMark,
  accountPool,
  agentsGoOn,
  awaitsAcceptance,
  type DetectedLimit,
  detectLimit,
  handoffElevation,
  isRunInProgress,
  LIMIT_READ_LINES,
  latestDecision,
  latestFixRequest,
  latestImplementationRun,
  latestReview,
  type Project,
  permissionWait,
  RATE_LIMIT_MS,
  type Run,
  type RunElevation,
  resolveProfile,
  reviewProfile,
  reworkNeeded,
  type Ticket,
} from "@herdr-board/core";
import { canTakeRuns, type NodesResponse } from "../nodes/service.ts";
import type { NodeSpec } from "../nodes/topology.ts";
import type { NodeRuntime, TerminalAddress } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { effectiveSettings } from "../views/settings.ts";
import { type AccountRouting, routeRun } from "./accounts.ts";
import { killAgent } from "./actions.ts";
import { handOffChatRun } from "./chat.ts";
import { refusalOf } from "./elevation.ts";
import { capacityFor } from "./placement.ts";
import { startPlanRun } from "./plan.ts";
import { startReviewRun } from "./review.ts";
import { signedOutFor } from "./sign-in.ts";
import { reviewSince } from "./standing.ts";
import { type StartRunOptions, type StartRunResult, startRun } from "./start.ts";

export interface LimitCheckOptions {
  store: Store;
  runtime: NodeRuntime;
  now: () => Date;
  /**
   * The node's offset from UTC in minutes, as its node check read it with
   * `date +%z`; the control node's own until a check has (§7.11).
   */
  utcOffset?: (node: string) => number | undefined;
  /** Called once a run stopped at a limit, so its hand-off starts at once. */
  onLimit?: (run: Run) => void;
  onError?: (error: unknown) => void;
}

/**
 * When the message in a terminal can have appeared: `live`, just now, as the
 * agent came to rest; `late`, at reconciliation (§7.8), any time since the run
 * started; or since `since`, when the terminal is read again as the stop grace
 * ends.
 */
export type LimitSeen = "live" | "late" | { since: Date };

/** The engine's own offset from UTC now, in minutes (east positive). */
export function localUtcOffset(now: Date): number {
  return -now.getTimezoneOffset();
}

/**
 * Looks for a usage-limit message in the terminal of a run that rests, is
 * blocked or has ended without a submission (§7.11). On one: the agent is
 * killed, the account marked until the reset, and the run ends as
 * `stopped`, recording its `limit`. Returns the limit, or `undefined` when
 * there is none (or nothing of §7.11 applies: no pool, or a run without an
 * account of it), leaving the run to the tracker.
 */
export async function checkLimit(
  options: LimitCheckOptions,
  run: Run,
  address: TerminalAddress,
  seen: LimitSeen,
): Promise<DetectedLimit | undefined> {
  const { store, runtime } = options;
  if (run.submitted_at !== undefined || run.account === undefined) return undefined;
  const pool = store.global ? accountPool(store.global) : undefined;
  const account = pool?.accounts.find((a) => a.name === run.account)?.account;
  if (account === undefined) return undefined;
  let text: string;
  try {
    text = (await runtime.read(address, LIMIT_READ_LINES)).text;
  } catch (error) {
    // A terminal that can't be read shows no limit; the tracker goes on as usual.
    options.onError?.(error);
    return undefined;
  }
  const now = options.now();
  const limit = detectLimit(account, text, {
    now,
    offsetMinutes: options.utcOffset?.(run.node) ?? localUtcOffset(now),
    seen: seen === "live" ? "live" : "late",
    notBefore: typeof seen === "object" ? seen.since : new Date(run.started_at),
  });
  if (limit === undefined) return undefined;
  try {
    await killAgent(runtime, { ...run, terminal: address });
  } catch (error) {
    // The new run kills it before it starts in the worktree (§7.8).
    options.onError?.(error);
  }
  // Marked before the run is stopped, and kept even if it submitted
  // meanwhile (no hand-off then): the account really is out (D133).
  // A reset that has passed (read late) marks nothing, and replaces no mark.
  if (Date.parse(limit.until) > now.getTime()) {
    await store.accounts.mark(
      {
        account: run.account,
        until: limit.until,
        reason: limit.reason,
        message: limit.message,
        run: run.id,
        at: now.toISOString(),
      },
      now,
    );
  }
  const stopped = await store.updateRun(run.id, (current) =>
    !isRunInProgress(current) || current.submitted_at !== undefined
      ? undefined
      : {
          ...current,
          state: "stopped",
          terminal: current.terminal ?? address,
          ended_at: now.toISOString(),
          limit: { account: run.account as string, reason: limit.reason, until: limit.until },
        },
  );
  if (stopped.limit === undefined) return undefined;
  options.onLimit?.(stopped);
  return limit;
}

/**
 * Whether a run that stopped at a usage limit still waits for its hand-off
 * (§7.11): it hasn't been handed off yet, and the person hasn't dropped it.
 * A cancel makes it `cancelled`; for an implementation run, a restart starts
 * a later run and a take over moves the ticket out of its `active` state;
 * a review run's hand-off goes once its ticket leaves the review state.
 * A hand-off dropped so stays dropped when the ticket comes back for new
 * work: a rework run asked for since (a rejected review, requested changes
 * or the pull request's fix request, §8.3–§8.5) starts as one, not as a
 * hand-off that keeps the old run's grant (§7.12), and a review run that
 * started before the ticket entered its review state again is not resumed
 * at its old commit. A chat run's goes once its chat is ended (§9.3).
 *
 * An implementation run's hand-off waits only while agents go on with its
 * ticket ({@link agentsGoOn}): not while it is `agent: never`, which a take
 * over sets too. One dropped during its own start, as the ticket moved or was
 * set so (§7.6), leaves the run waiting as before that start, so the work
 * goes on when the ticket is moved back.
 *
 * With `by`, the run taking over, whose start is under way: whether it may
 * still go on, by the same rules, as if that run weren't there yet.
 */
export function waitsForHandoff(
  store: Store,
  project: Project,
  run: Run,
  by?: Pick<Run, "id">,
): boolean {
  if (run.state !== "stopped" || run.limit === undefined) return false;
  // Refused for its sets (§7.12): the run is the person's to restart or cancel.
  if (run.handoff_refused !== undefined) return false;
  // An implementation run's hand-off dropped during its start did no work: another is due.
  const counts = (r: Run) => r.id !== by?.id && !(run.kind === "implement" && r.dropped === true);
  const to = run.handed_off_to;
  if (to !== undefined && to !== by?.id) {
    const taker = store.run(to);
    if (taker === undefined || counts(taker)) return false;
  }
  const others = store.runs().filter(counts);
  // A run that took over is written before the link back to it: if the engine
  // stopped between the two, `handed_off_to` is missing, but it isn't due again.
  if (others.some((r) => r.handed_off_from === run.id)) return false;
  if (run.kind === "plan") return true;
  // Ending the chat drops its hand-off (§9.3).
  if (run.kind === "chat") return run.ended === undefined;
  const ticket = run.ticket === null ? undefined : store.ticket(project.slug, run.ticket);
  if (!ticket) return false;
  const runs = others.filter(
    (r) => r.project === project.slug && r.ticket === ticket.key && r.kind === run.kind,
  );
  if (run.kind === "implement") {
    if (latestImplementationRun(runs)?.id !== run.id) return false;
    const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
    return agentsGoOn(ticket, category, run) && !reworkAsked(store, project, ticket, runs);
  }
  if (reviewProfile(project.workflow, ticket.status) === undefined) return false;
  if (Date.parse(run.started_at) < Date.parse(reviewSince(store, project, ticket))) return false;
  return !runs.some(
    (r) => r.id !== run.id && Date.parse(r.started_at) >= Date.parse(run.started_at),
  );
}

/** Whether a rework run was asked for since the ticket's latest implementation run started (§8.3–§8.5). */
function reworkAsked(
  store: Store,
  project: Project,
  ticket: Ticket,
  runs: readonly Run[],
): boolean {
  return reworkNeeded(
    ticket,
    project.workflow,
    runs,
    latestReview(store.reviews(project.slug), ticket.key),
    effectiveSettings(store, project).maxRounds,
    latestDecision(store.decisions(project.slug), ticket.key),
    latestFixRequest(store.fixRequests(project.slug), ticket.key),
  );
}

/** A project's runs whose hand-off waits ({@link waitsForHandoff}), the longest-waiting first. */
export function pendingHandoffs(store: Store, project: Project): Run[] {
  return store
    .runs()
    .filter((r) => r.project === project.slug && waitsForHandoff(store, project, r))
    .sort(
      (a, b) => Date.parse(a.ended_at ?? a.started_at) - Date.parse(b.ended_at ?? b.started_at),
    );
}

/**
 * Records on the project's runs which hand-offs wait for a login (§7.8):
 * those of `held`, by run, with why, and no other, so a run's item goes once
 * its hand-off starts, is dropped or waits for something else.
 */
export async function recordHeldHandoffs(
  store: Store,
  project: Pick<Project, "slug">,
  held: ReadonlyMap<string, string>,
): Promise<void> {
  for (const run of store.runs()) {
    if (run.project !== project.slug || run.handoff_held === held.get(run.id)) continue;
    await store.updateRun(run.id, ({ handoff_held: _, ...current }) => {
      const why = held.get(run.id);
      return (why === undefined ? current : { ...current, handoff_held: why }) as Run;
    });
  }
}

export type HandoffOutcome =
  /** The new run was started (it may have failed in its start, as any run). */
  | { started: StartRunResult }
  /** No account fits it now: it waits until `until` (§7.11). */
  | { waits: string; ticket: Ticket | null }
  /** Its agent is signed out on its node (§7.8): the stopped run's item says so while it waits. */
  | { signedOut: string }
  /** It can't start now for another reason (its node, the limits), or ever: the dispatcher reports why. */
  | { held: string }
  /** The person dropped it since it was listed (§7.11): nothing was recorded or started. */
  | { dropped: true }
  /**
   * Its elevated sets can't be granted any more (§7.12): recorded on the
   * stopped run, whose `agent_stopped` item shows, and never tried again.
   */
  | { refused: string };

/**
 * The marks a hand-off is routed with (§7.11): the accounts' own, and one for
 * the account its run just ran out on, for {@link RATE_LIMIT_MS} after the
 * run stopped when its reset is sooner (or was misread). So a hand-off never
 * goes straight back to that account, whatever the message's reset said.
 */
function handoffMarks(from: Run, marks: readonly AccountMark[]): readonly AccountMark[] {
  if (from.limit === undefined) return marks;
  const stopped = Date.parse(from.ended_at ?? from.started_at);
  const until = stopped + RATE_LIMIT_MS;
  if (Date.parse(from.limit.until) >= until) return marks;
  return [...marks, { account: from.limit.account, until: new Date(until).toISOString() }];
}

/**
 * Starts the hand-off of a run that stopped at a usage limit (§7.11): a run
 * of the same kind on the same node with the same profile, routed again.
 * The limits apply as to a restart: the replaced run, finished, doesn't
 * count. An implementation run continues in the same worktree and branch
 * (as a restart, the ticket doesn't move); a review run reviews the same
 * commit in the review worktree; a planning run plans the same request; a
 * chat run goes on in its chat (§9.3).
 *
 * The person may drop the hand-off at any moment, also while another one or
 * this one starts: whether it still waits is checked here on the run as it is
 * now, whatever list `listed` came from, and again after every step of the
 * start until its agent runs (`StartRunOptions.dropped`). One dropped during
 * its start ends as `cancelled`.
 */
export async function startHandoff(
  base: StartRunOptions & { reachability: NodesResponse | undefined },
  project: Project,
  listed: Run,
): Promise<HandoffOutcome> {
  const { store, topology } = base;
  const from = store.run(listed.id) ?? listed;
  if (!waitsForHandoff(store, project, from)) return { dropped: true };
  const options = {
    ...base,
    dropped: (started: Run) =>
      waitsForHandoff(
        store,
        store.project(project.slug) ?? project,
        store.run(from.id) ?? from,
        started,
      )
        ? undefined
        : `the hand-off of run ${from.id} was dropped`,
  };
  let node: NodeSpec;
  try {
    node = topology.node(from.node);
  } catch {
    return { held: `its node ${from.node} is no longer in the config` };
  }
  // The account before the node and the limits: while none fits, the hand-off
  // stays in the inbox with its reset, also when it couldn't start anyway.
  const ticket = from.ticket === null ? null : (store.ticket(project.slug, from.ticket) ?? null);
  if (from.ticket !== null && ticket === null) return { held: `${from.ticket} no longer exists` };
  if (from.chat !== undefined && store.chats.get(from.chat) === undefined) {
    return { held: `the file of its chat ${from.chat} is invalid or missing` };
  }
  if (ticket !== null && awaitsAcceptance(ticket)) return { held: ACCEPTANCE_WAIT };
  // The run's elevated sets go on with its work, never dropped silently (§7.12).
  let elevation: RunElevation | undefined;
  if (from.kind === "implement") {
    const asking = ticket as Ticket;
    const grant = store.grants.get(project.slug, asking.key);
    elevation = handoffElevation(from, grant, asking, store.global, project);
    const refusal = refusalOf(store, project, elevation?.sets ?? [], from.profile);
    if (refusal !== undefined) {
      await store.grants.set(project.slug, asking.key, undefined);
      await store.updateRun(from.id, (run) => ({ ...run, handoff_refused: refusal.message }));
      return { refused: refusal.message };
    }
    // Another set asked for since: the elevation item asks for it.
    const wait = permissionWait(asking, store.global, project, elevation?.sets);
    if (wait !== undefined) return { held: wait };
  }
  const resolved = resolveProfile(from.profile, store.global, project);
  let routing: AccountRouting | undefined;
  let unroutable: string | undefined;
  if (resolved !== undefined) {
    const routed = routeRun(store, project, {
      kind: from.kind,
      ticket,
      profile: resolved,
      now: options.now(),
      marks: handoffMarks(from, options.accountMarks?.() ?? []),
    });
    if (routed.pooled && !routed.ok) {
      if (routed.route.waiting) return { waits: routed.route.until, ticket };
      unroutable = routed.route.message;
    } else if (routed.pooled) routing = routed;
  }
  const seen = options.reachability?.nodes.find((n) => n.node === node.name);
  if (!seen || !canTakeRuns(seen)) return { held: `node ${node.name} can't take runs now` };
  // Before the limits: the person can sign in whether or not there is room now.
  const out = signedOutFor({ store, topology, reachability: options.reachability }, project, {
    kind: from.kind,
    ticket,
    profile: from.profile,
    node: node.name,
    now: options.now(),
    marks: handoffMarks(from, options.accountMarks?.() ?? []),
  });
  if (out !== undefined) return { signedOut: out.message };
  const room = capacityFor(store, topology, project, from.kind, node.name, from.id);
  if (room !== true) return { held: room };
  if (unroutable !== undefined) return { held: unroutable };
  const routed = routing !== undefined ? { routing } : {};
  switch (from.kind) {
    case "implement":
      return {
        started: await startRun({ ...options, restart: true }, project, {
          ticket: ticket as Ticket,
          to: (ticket as Ticket).status,
          node,
          profile: from.profile,
          ...routed,
          handoff: from,
          ...(elevation !== undefined ? { elevation } : {}),
        }),
      };
    case "review":
      return {
        started: await startReviewRun(options, project, {
          ticket: ticket as Ticket,
          profile: from.profile,
          node,
          ...(from.head !== undefined
            ? { commit: from.head.slice(from.head.lastIndexOf("@") + 1) }
            : {}),
          ...routed,
          handoff: from,
        }),
      };
    case "plan":
      return {
        started: await startPlanRun(options, project, from.prompt ?? "", {
          from,
          node,
          ...routed,
        }),
      };
    case "chat":
      return { started: await handOffChatRun(options, project, { from, node, ...routed }) };
  }
}
