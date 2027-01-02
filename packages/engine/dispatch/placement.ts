/**
 * Where a ticket's run goes and whether it may start (§7.1–§7.4): ready
 * tickets in order, the chosen node and its reachability, the capacity
 * limits, and the `agent_stopped` notice for an unreachable node.
 */
import {
  type AccountMark,
  capabilityList,
  chooseNode,
  combineRequirements,
  DEFAULT_PERMISSION_SET,
  deriveInbox,
  isRunInProgress,
  latestImplementationRun,
  latestReview,
  missingCapabilities,
  type NodeChoice,
  noticeItemId,
  type Project,
  permissionRequests,
  permissionSet,
  type ReadyTicket,
  type Run,
  type RunKind,
  readiness,
  readyTickets,
  resolveProfile,
  reviewProfile,
  runCapacity,
  type Ticket,
  ticketNeeds,
} from "@herdr-board/core";
import { canTakeRuns, type NodesResponse } from "../nodes/service.ts";
import type { NodeSpec, Topology } from "../nodes/topology.ts";
import type { Store } from "../store/store.ts";
import { inboxInput } from "../views/inbox.ts";
import { effectiveSettings } from "../views/settings.ts";
import { accountWait, noteUnroutable, type RoutingNotes } from "./accounts.ts";
import { signOffWait, waitingRequests } from "./elevation.ts";
import { isSignedOutReason, signedOutFor, stillSignedOut } from "./sign-in.ts";
import { DEFAULT_IMPLEMENTER, dispatchProfile } from "./start.ts";

/** The reason of the inbox item for a ticket whose node can't be reached (§7.3). */
export const NODE_UNREACHABLE = "node unreachable";
/** The reason of the inbox item for a ticket whose node lacks what runs need (§4.3, §7.3). */
export const NODE_NOT_READY = "node not ready";
/** The reason of the inbox item for a ticket whose node doesn't have the `worker` role (§7.3). */
export const NODE_NOT_A_WORKER = "node isn't a worker";
/** The reasons of the notices about a ticket's node, besides {@link isCapabilityReason}'s. */
export const NODE_NOTICE_REASONS: ReadonlySet<string> = new Set([
  NODE_UNREACHABLE,
  NODE_NOT_READY,
  NODE_NOT_A_WORKER,
]);

/**
 * The reasons of the notices about a missing capability start so (§7.3):
 * `needs company-vpn: no node has it`.
 */
export const CAPABILITY_REASON_PREFIX = "needs ";

/** Whether a notice's reason says no node with the capabilities a ticket needs can take it. */
export function isCapabilityReason(reason: string | undefined): boolean {
  return reason?.startsWith(CAPABILITY_REASON_PREFIX) === true;
}

/** Whether a notice's reason is about the ticket's node (§7.3): the card shows it. */
export function isNodeNoticeReason(reason: string | undefined): boolean {
  return (
    NODE_NOTICE_REASONS.has(reason ?? "") || isCapabilityReason(reason) || isSignedOutReason(reason)
  );
}

export type Placement =
  | { ok: true; node: NodeSpec; choice: NodeChoice }
  | {
      ok: false;
      /** The node's name as chosen (the default node's, when no node has the capabilities). */
      node: string;
      choice: NodeChoice;
      /** Why the node can't take the run. */
      message: string;
      /**
       * No node check has seen the node yet (just after a start): the ticket
       * waits, but nothing says the node is unreachable.
       */
      unchecked: boolean;
      /** The node is reachable but lacks what runs need (§4.3). */
      notReady?: boolean;
      /**
       * The reason of the ticket's `agent_stopped` notice: "node
       * unreachable", "node not ready", or one that names the missing
       * capabilities ({@link isCapabilityReason}).
       */
      reason: string;
    };

export interface PlaceOptions {
  /**
   * The capabilities the run needs on its node (§7.3); by default the
   * ticket's ({@link ticketRequirements}).
   */
  requires?: readonly string[] | undefined;
  /**
   * Whether a node has room for the run (§7.4): among the workers that have
   * the capabilities, one with room comes first. Every node has room
   * without it.
   */
  hasRoom?: ((node: string) => boolean) | undefined;
  /**
   * Whether the run's agent is signed out on a node (§7.8): such a worker
   * comes after one that could take the run now, but before a full one, so
   * the run waits for the login, which the person is told of, and not
   * silently for room. Nowhere without it.
   */
  signedOut?: ((node: string) => boolean) | undefined;
}

/**
 * The profiles a ticket's runs use, which share its worktree and so its
 * node: `implementer` and the profile of every `dispatch` and `review`
 * effect of the project's workflow (§6.3, §7.3).
 */
export function workflowProfiles(project: Pick<Project, "workflow">): string[] {
  const names = new Set([DEFAULT_IMPLEMENTER]);
  for (const state of project.workflow.states) {
    for (const effect of state.on_enter ?? []) {
      if (effect.effect === "dispatch" || effect.effect === "review") names.add(effect.profile);
    }
  }
  return [...names];
}

/**
 * What a ticket's runs need on their node (§7.3), added up: the project's
 * `[placement] requires`, the ticket's `needs:<capability>` labels, the
 * `requires` of every profile its runs may use ({@link workflowProfiles}),
 * since its implementation, review and rework runs share one worktree, and
 * the `requires` of `default`, which every implementation run is granted,
 * and of each permission set the ticket asks for, approved or not (§7.12),
 * so it waits for a node that can take it before the person is asked.
 */
export function ticketRequirements(
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "labels" | "permissions">,
): string[] {
  return combineRequirements(
    project.placement?.requires,
    ticketNeeds(ticket),
    ...workflowProfiles(project).map(
      (name) => resolveProfile(name, store.global, project)?.requires,
    ),
    permissionSet(store.global, DEFAULT_PERMISSION_SET)?.requires,
    ...permissionRequests(ticket).map((r) => permissionSet(store.global, r.set)?.requires),
  );
}

/** The workers that have every capability of `required`, in config order. */
function capableWorkers(topology: Topology, required: readonly string[]): NodeSpec[] {
  return topology.nodes.filter(
    (n) => n.roles.includes("worker") && missingCapabilities(n.capabilities, required).length === 0,
  );
}

/**
 * The nodes a ticket's run may go to (§7.3), in order of preference: the
 * node its `node:<name>` label pins, or the default node (the project's,
 * else the global one) when it has every required capability, or else every
 * worker that has them. Empty when no node qualifies.
 */
function candidates(
  topology: Topology,
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "labels" | "permissions">,
  required: readonly string[],
): { choice: NodeChoice; nodes: NodeSpec[]; pinned: NodeSpec | undefined } {
  const choice = chooseNode(ticket, project, store.global);
  const chosen = findNode(topology, choice.node);
  if (choice.source === "label" || required.length === 0) {
    return { choice, nodes: chosen ? [chosen] : [], pinned: chosen };
  }
  if (chosen && missingCapabilities(chosen.capabilities, required).length === 0) {
    return { choice, nodes: [chosen], pinned: chosen };
  }
  return { choice, nodes: capableWorkers(topology, required), pinned: undefined };
}

/**
 * The node a ticket's run goes to (§7.3), and whether it can take it now.
 *
 * - A `node:<name>` label pins the node; it is refused when that node lacks
 *   a required capability.
 * - Otherwise the default node (the project's, else the global one), when it
 *   has every required capability (without requirements, it always does).
 * - Otherwise the first worker, in config order, that has them all, is
 *   reachable and ready, has room (`hasRoom`) and where its agent isn't
 *   signed out (`signedOut`); else one with room, else the first.
 *
 * The node must be in the config, have the `worker` role and have been
 * reachable and ready at the last check (`reachability`). Before a check has
 * seen the chosen node, or any of the capable workers when none of them can
 * take the run, the failure is `unchecked`.
 */
export function placeTicket(
  topology: Topology,
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "labels" | "permissions">,
  reachability: NodesResponse | undefined,
  options: PlaceOptions = {},
): Placement {
  const required = options.requires ?? ticketRequirements(store, project, ticket);
  const { choice, nodes, pinned } = candidates(topology, store, project, ticket, required);
  const fail = (
    message: string,
    reason: string,
    unchecked = false,
    notReady = false,
  ): Placement => ({
    ok: false,
    node: choice.node,
    choice,
    message,
    unchecked,
    ...(notReady ? { notReady } : {}),
    reason,
  });
  if (pinned !== undefined || nodes.length === 0) {
    if (!pinned) {
      if (required.length === 0 || choice.source === "label") {
        return fail(`no node named ${choice.node} in the config`, NODE_UNREACHABLE);
      }
      const reason = noCapableNode(topology, required);
      return fail(`no worker has what the ticket needs: ${reason}`, reason);
    }
    const missing = missingCapabilities(pinned.capabilities, required);
    if (missing.length > 0) {
      const reason = `${needs(missing)}: ${pinned.name} (its node: label) lacks ${pronoun(missing)}`;
      return fail(`node ${pinned.name} lacks ${capabilityList(missing)}`, reason);
    }
    if (!pinned.roles.includes("worker")) {
      return fail(`node ${pinned.name} isn't a worker`, NODE_NOT_A_WORKER);
    }
    const seen = reachability?.nodes.find((n) => n.node === pinned.name);
    if (!seen) return fail(`node ${pinned.name} hasn't been checked yet`, NODE_UNREACHABLE, true);
    if (!seen.reachable) {
      return fail(seen.message ?? `node ${pinned.name} is ${seen.state}`, NODE_UNREACHABLE);
    }
    if (seen.ready === false) {
      return fail(seen.message ?? `node ${pinned.name} isn't ready`, NODE_NOT_READY, false, true);
    }
    return { ok: true, node: pinned, choice };
  }
  // The default node lacks a capability: the workers that have them all.
  const capable: NodeChoice = { node: choice.node, source: "capability" };
  let full: NodeSpec | undefined;
  let out: NodeSpec | undefined;
  const down: { node: NodeSpec; reachable: boolean }[] = [];
  let unseen = false;
  for (const node of nodes) {
    const seen = reachability?.nodes.find((n) => n.node === node.name);
    if (!seen) {
      unseen = true;
      continue;
    }
    if (!canTakeRuns(seen)) {
      down.push({ node, reachable: seen.reachable });
      continue;
    }
    if (options.hasRoom === undefined || options.hasRoom(node.name)) {
      if (options.signedOut?.(node.name) !== true) {
        return { ok: true, node, choice: { ...capable, node: node.name } };
      }
      out ??= node;
    }
    full ??= node;
  }
  const waits = out ?? full;
  if (waits) return { ok: true, node: waits, choice: { ...capable, node: waits.name } };
  // A capable worker no check has seen yet may still take the run: wait
  // without a notice rather than name only the ones that are down.
  if (unseen) {
    return fail(`not every worker with ${capabilityList(required)} has been checked yet`, "", true);
  }
  const reason = `${needs(required)}: ${unavailable(down, required)}`;
  return fail(`no worker with ${capabilityList(required)} can take runs now: ${reason}`, reason);
}

/**
 * Whether the node of a ticket's worktree has what its review or rework run
 * needs (§7.3): those runs go where the worktree is. The reason of the
 * ticket's notice when it lacks something, else `undefined`.
 */
export function worktreeNodeLacks(
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "labels" | "permissions">,
  node: NodeSpec,
): string | undefined {
  const missing = missingCapabilities(
    node.capabilities,
    ticketRequirements(store, project, ticket),
  );
  if (missing.length === 0) return undefined;
  return `${needs(missing)}: ${node.name}, where its worktree is, lacks ${pronoun(missing)}`;
}

/** `needs a` or `needs a and b`. */
function needs(capabilities: readonly string[]): string {
  return `${CAPABILITY_REASON_PREFIX}${capabilityList(capabilities)}`;
}

function pronoun(capabilities: readonly string[]): string {
  return capabilities.length === 1 ? "it" : "them";
}

/**
 * Why no worker has every required capability: the ones no worker has at
 * all (`needs mail: no node has it`), else all of them
 * (`needs a and b: no node has them all`).
 */
function noCapableNode(topology: Topology, required: readonly string[]): string {
  const workers = topology.nodes.filter((n) => n.roles.includes("worker"));
  const nowhere = required.filter((c) => !workers.some((n) => (n.capabilities ?? []).includes(c)));
  if (nowhere.length > 0) return `${needs(nowhere)}: no node has ${pronoun(nowhere)}`;
  return `${needs(required)}: no node has them all`;
}

/** `laptop has it but is unreachable`, or for several nodes, why none can take runs. */
function unavailable(
  down: readonly { node: NodeSpec; reachable: boolean }[],
  required: readonly string[],
): string {
  const it = pronoun(required);
  if (down.length === 1) {
    const [only] = down as [{ node: NodeSpec; reachable: boolean }];
    return `${only.node.name} has ${it} but ${only.reachable ? "isn't ready" : "is unreachable"}`;
  }
  const names = capabilityList(down.map((d) => d.node.name));
  const why = down.every((d) => !d.reachable)
    ? "are unreachable"
    : down.every((d) => d.reachable)
      ? "aren't ready"
      : "are unreachable or not ready";
  return `${names} have ${it} but ${why}`;
}

/** A node by name (`self` names the control node), or `undefined`. */
export function findNode(topology: Topology, name: string): NodeSpec | undefined {
  try {
    return topology.node(name);
  } catch {
    return undefined;
  }
}

/** A run's node by its configured name, so `self` and the control node's name count as one. */
function canonicalNode(topology: Topology, name: string): string {
  return findNode(topology, name)?.name ?? name;
}

/**
 * Whether the limits allow another run of `kind` for the project on `node`
 * (§7.4): the project's `max_agents` or `max_reviewers`, and the node's
 * `max_agents` over every project. Without `node`, only the project limits.
 * The runs `except` (ids) don't count (runs about to be replaced).
 */
export function capacityFor(
  store: Store,
  topology: Topology,
  project: Project,
  kind: RunKind,
  node: string | undefined,
  except?: string | ReadonlySet<string>,
): true | string {
  const settings = effectiveSettings(store, project);
  const spec = node === undefined ? undefined : findNode(topology, node);
  const skip = typeof except === "string" ? new Set([except]) : (except ?? new Set<string>());
  // A removed project's runs are no longer followed and nothing ends them
  // (§7.8): they don't take anyone's place.
  const runs = store
    .runs()
    .filter((r) => !skip.has(r.id) && store.project(r.project) !== undefined)
    .map((r): Run => ({ ...r, node: canonicalNode(topology, r.node) }));
  return runCapacity(kind, project.slug, spec?.name ?? node, runs, {
    maxAgents: settings.maxAgents,
    maxReviewers: settings.maxReviewers,
    nodeMaxAgents: spec?.maxAgents,
  });
}

/**
 * The `capacity` guard for a ticket (§6.3, §7.4): an implementation run of
 * the project, on the node the ticket would go to (§7.3), or on any of the
 * workers it may go to for its capabilities. A node that isn't in the
 * config has no limit here; dispatch refuses it anyway.
 */
export function ticketCapacity(
  store: Store,
  topology: Topology,
  project: Project,
  ticket: Pick<Ticket, "labels" | "permissions">,
): true | string {
  const required = ticketRequirements(store, project, ticket);
  const { choice, nodes, pinned } = candidates(topology, store, project, ticket, required);
  if (pinned !== undefined || nodes.length === 0) {
    return capacityFor(store, topology, project, "implement", pinned?.name ?? choice.node);
  }
  let first: string | undefined;
  for (const node of nodes) {
    const room = capacityFor(store, topology, project, "implement", node.name);
    if (room === true) return true;
    first ??= room;
  }
  return first ?? true;
}

/** A ticket the dispatcher can start now, and where. */
export interface DispatchCandidate extends ReadyTicket {
  node: NodeSpec;
}

/** A ready ticket the dispatcher passed over, and why. */
export interface DispatchSkip {
  ticket: string;
  reason: string;
}

export interface DispatchPlan {
  /** The next ticket to start, if any. */
  next: DispatchCandidate | undefined;
  /** Ready tickets before it that can't start now. */
  skipped: DispatchSkip[];
  /** Set when the project's own limit is reached: nothing starts. */
  full: string | undefined;
}

export interface PlanOptions extends RoutingNotes {
  topology: Topology;
  /** The latest node check (`NodesService.check()`). */
  reachability: NodesResponse | undefined;
  now: Date;
  /** The accounts marked unavailable after a usage limit (§7.11); none by default. */
  accountMarks?: readonly AccountMark[] | undefined;
}

/**
 * The project's next implementation run (§7.1–§7.4): the first ready ticket
 * in dispatch order whose node is a reachable worker with room. A ticket
 * whose node can't take it stays ready and raises an `agent_stopped` item
 * with reason "node unreachable", once per spell of the node being
 * unreachable (resolved when it is reachable again); before any node check
 * has seen the node, the ticket only waits. One whose node is full waits. When the project's limit is reached, nothing
 * starts.
 */
export async function planDispatch(
  store: Store,
  project: Project,
  options: PlanOptions,
): Promise<DispatchPlan> {
  const { topology, reachability, now } = options;
  const skipped: DispatchSkip[] = [];
  try {
    await resolveNodeNotices(store, topology, reachability, project.slug, options);
  } catch {
    // An invalid runtime/inbox.json; raising a notice below reports it.
  }
  await raiseBeforeSignOff(store, project, options);
  const projectFull = capacityFor(store, topology, project, "implement", undefined);
  if (projectFull !== true) return { next: undefined, skipped, full: projectFull };
  const settings = effectiveSettings(store, project);
  const reviews = store.reviews(project.slug);
  const ready = readyTickets(
    store.tickets(project.slug),
    store.runs().filter((r) => r.project === project.slug),
    {
      workflow: project.workflow,
      now,
      maxRounds: settings.maxRounds,
      humanReview: settings.humanReview,
      permissionWait: (ticket) => signOffWait(store, project, ticket),
      reviewOf: (key) =>
        reviews
          .filter((r) => r.ticket === key)
          .reduce<(typeof reviews)[number] | null>(
            (latest, r) => (latest === null || r.round > latest.round ? r : latest),
            null,
          ),
    },
  );
  for (const candidate of ready) {
    const out = (node: string) =>
      signedOutFor({ store, topology, reachability }, project, {
        kind: "implement",
        ticket: candidate.ticket,
        profile: dispatchProfile(project.workflow, candidate.to),
        node,
        now,
        marks: options.accountMarks,
      });
    const placement = placeTicket(topology, store, project, candidate.ticket, reachability, {
      hasRoom: (node) => capacityFor(store, topology, project, "implement", node) === true,
      signedOut: (node) => out(node) !== undefined,
    });
    if (!placement.ok && placement.unchecked) {
      skipped.push({ ticket: candidate.ticket.key, reason: placement.message });
      continue;
    }
    if (!placement.ok) {
      let reason = placement.message;
      try {
        await raiseNodeUnreachable(store, project, candidate.ticket, now, placement.reason);
      } catch (error) {
        // An invalid runtime/inbox.json: the ticket still waits.
        reason += ` (no inbox item: ${error instanceof Error ? error.message : String(error)})`;
      }
      skipped.push({ ticket: candidate.ticket.key, reason });
      continue;
    }
    const room = capacityFor(store, topology, project, "implement", placement.node.name);
    if (room !== true) {
      skipped.push({ ticket: candidate.ticket.key, reason: room });
      continue;
    }
    // No account of the pool fits now (§7.11): the ticket stays ready.
    const account = noteUnroutable(
      options,
      project.slug,
      candidate.ticket,
      "implement",
      accountWait(store, project, {
        kind: "implement",
        ticket: candidate.ticket,
        profile: resolveProfile(
          dispatchProfile(project.workflow, candidate.to),
          store.global,
          project,
        ),
        now,
        marks: options.accountMarks,
      }),
    );
    if (account !== undefined) {
      skipped.push({ ticket: candidate.ticket.key, reason: account.message });
      continue;
    }
    // Its agent would stop at its sign-in screen there (§7.8).
    const signIn = out(placement.node.name);
    if (signIn !== undefined) {
      let reason = signIn.message;
      if (!signIn.shown) {
        try {
          await raiseNodeUnreachable(store, project, candidate.ticket, now, signIn.reason);
        } catch (error) {
          reason += ` (no inbox item: ${error instanceof Error ? error.message : String(error)})`;
        }
      }
      skipped.push({ ticket: candidate.ticket.key, reason });
      continue;
    }
    return { next: { ...candidate, node: placement.node }, skipped, full: undefined };
  }
  return { next: undefined, skipped, full: undefined };
}

/**
 * Raises the node notice (§7.3) of each ticket that would be ready but for
 * its sets' sign-off and that no node can take, so it waits for a node
 * before the person is asked (§7.12).
 */
async function raiseBeforeSignOff(
  store: Store,
  project: Project,
  options: PlanOptions,
): Promise<void> {
  const tickets = store.tickets(project.slug);
  const waiting = tickets.filter((t) => waitingRequests(store, project, t).length > 0);
  if (waiting.length === 0) return;
  const settings = effectiveSettings(store, project);
  const runs = store.runs().filter((r) => r.project === project.slug);
  const reviews = store.reviews(project.slug);
  for (const ticket of waiting) {
    const ready = readiness(ticket, tickets, runs, {
      workflow: project.workflow,
      now: options.now,
      maxRounds: settings.maxRounds,
      humanReview: settings.humanReview,
      reviewOf: (key) => latestReview(reviews, key) ?? null,
    });
    if (!ready.ready) continue;
    const placement = placeTicket(options.topology, store, project, ticket, options.reachability);
    if (placement.ok || placement.unchecked) continue;
    try {
      await raiseNodeUnreachable(store, project, ticket, options.now, placement.reason);
    } catch {
      // An invalid runtime/inbox.json: the ticket waits all the same.
    }
  }
}

/**
 * Drops the "node unreachable" notices (of `project`, or of every project)
 * whose ticket's node can take it again by `reachability` (§7.3): the notice
 * is raised once per spell of the node being unreachable, and goes away when
 * the spell ends. Notices whose ticket can't be loaded are kept. Returns how
 * many it dropped.
 */
export async function resolveNodeNotices(
  store: Store,
  topology: Topology,
  reachability: NodesResponse | undefined,
  project?: string,
  options: SignInOptions = {},
): Promise<number> {
  if (reachability === undefined) return 0;
  const inbox = store.inbox();
  const notices = inbox.notices ?? [];
  const kept = notices.filter((n) => {
    if (n.kind !== "agent_stopped" || !isNodeNoticeReason(n.reason)) return true;
    if (project !== undefined && n.project !== project) return true;
    const p = store.project(n.project);
    const ticket = p && n.ticket !== null ? store.ticket(n.project, n.ticket) : undefined;
    if (!p || !ticket) return true;
    if (isSignedOutReason(n.reason)) {
      const reason = n.reason as string;
      return (
        stillSignedOut(reason, topology, reachability) &&
        waitsSignedOut(store, topology, p, ticket, reachability, reason, options)
      );
    }
    const now = waitReason(store, topology, p, ticket, reachability);
    // A notice whose reason no longer holds goes; the next pass raises the right one.
    if (now === "unchecked") return true;
    return now === n.reason;
  });
  const dropped = notices.length - kept.length;
  if (dropped === 0) return 0;
  const ids = new Set(kept.map(noticeItemId));
  await store.writeInbox({
    ...inbox,
    notices: kept,
    dismissed: (inbox.dismissed ?? []).filter((d) => ids.has(d.id)),
  });
  return dropped;
}

/** The time and the accounts' marks a run would be routed with (§7.11); now and none by default. */
type SignInOptions = Partial<Pick<PlanOptions, "now" | "accountMarks">>;

/**
 * Whether the ticket's next run would still wait for the login that `reason`
 * names (§7.8): not once it goes to another node or uses another login, nor
 * while no run of it is due (one is under way, agents may not take it).
 */
function waitsSignedOut(
  store: Store,
  topology: Topology,
  project: Project,
  ticket: Ticket,
  reachability: NodesResponse,
  reason: string,
  options: SignInOptions,
): boolean {
  const now = options.now ?? new Date();
  const { workflow, slug } = project;
  const runs = store.runs().filter((r) => r.project === slug && r.ticket === ticket.key);
  const category = workflow.states.find((s) => s.id === ticket.status)?.category;
  const reviewer = reviewProfile(workflow, ticket.status);
  const kind = reviewer === undefined ? "implement" : "review";
  if (runs.some((r) => r.kind === kind && isRunInProgress(r) && r.submitted_at === undefined)) {
    return false;
  }
  let profile = reviewer;
  if (profile === undefined) {
    if (ticket.agent === "never") return false;
    if (category === "active") {
      profile = latestImplementationRun(runs)?.profile ?? dispatchProfile(workflow, ticket.status);
    } else {
      const settings = effectiveSettings(store, project);
      const ready = readiness(ticket, store.tickets(slug), runs, {
        workflow,
        now,
        maxRounds: settings.maxRounds,
        humanReview: settings.humanReview,
        permissionWait: (t) => signOffWait(store, project, t),
        reviewOf: (key) => latestReview(store.reviews(slug), key) ?? null,
      });
      if (!ready.ready) return false;
      profile = dispatchProfile(workflow, ready.to);
    }
  }
  const out = (node: string) =>
    signedOutFor({ store, topology, reachability }, project, {
      kind,
      ticket,
      profile,
      node,
      now,
      marks: options.accountMarks,
    });
  let node =
    category === "active" || category === "review"
      ? worktreeNode(store, topology, project, ticket)
      : undefined;
  if (node === undefined) {
    const placement = placeTicket(topology, store, project, ticket, reachability, {
      hasRoom: (n) => capacityFor(store, topology, project, kind, n) === true,
      signedOut: (n) => out(n) !== undefined,
    });
    if (!placement.ok) return placement.unchecked;
    node = placement.node;
  }
  // Its node is being checked: the notice stays until the check has answered.
  if (!reachability.nodes.some((n) => n.node === node.name)) return true;
  return out(node.name)?.reason === reason;
}

/**
 * Why a ticket waits for its node now (§7.3), as its notice would say:
 * for a ticket whose next run goes where its worktree is (a review or
 * rework run: the ticket is in a `review` or `active` state and has had an
 * implementation run), whether that node lacks a capability; otherwise the
 * reason its implementation run can't be placed. `undefined` when nothing
 * holds it back; `unchecked` before a node check has seen its node.
 */
export function waitReason(
  store: Store,
  topology: Topology,
  project: Project,
  ticket: Ticket,
  reachability: NodesResponse | undefined,
): string | undefined | "unchecked" {
  const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
  if (category === "review" || category === "active") {
    const node = worktreeNode(store, topology, project, ticket);
    if (node) return worktreeNodeLacks(store, project, ticket, node);
  }
  const placement = placeTicket(topology, store, project, ticket, reachability);
  if (placement.ok) return undefined;
  return placement.unchecked ? "unchecked" : placement.reason;
}

/** The node of a ticket's latest implementation run, where its worktree is; `undefined` without one. */
export function worktreeNode(
  store: Store,
  topology: Topology,
  project: Project,
  ticket: Pick<Ticket, "key">,
): NodeSpec | undefined {
  const latest = latestImplementationRun(
    store.runs().filter((r) => r.project === project.slug && r.ticket === ticket.key),
  );
  return latest === undefined ? undefined : findNode(topology, latest.node);
}

/**
 * Records an `agent_stopped` notice with reason "node unreachable" (or
 * "node not ready") for the ticket (§7.3, §11), unless one is already open
 * for it in its current state. Returns whether it raised one.
 */
export async function raiseNodeUnreachable(
  store: Store,
  project: Project,
  ticket: Ticket,
  now: Date,
  reason: string = NODE_UNREACHABLE,
): Promise<boolean> {
  const open = deriveInbox(inboxInput(store, now)).some(
    (item) =>
      item.kind === "agent_stopped" &&
      item.project === project.slug &&
      item.ticket === ticket.key &&
      item.reason === reason,
  );
  if (open) return false;
  const inbox = store.inbox();
  await store.writeInbox({
    ...inbox,
    notices: [
      ...(inbox.notices ?? []),
      {
        kind: "agent_stopped",
        project: project.slug,
        ticket: ticket.key,
        status: ticket.status,
        reason,
        since: now.toISOString(),
      },
    ],
  });
  return true;
}
