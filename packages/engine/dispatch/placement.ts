/**
 * Where a ticket's run goes and whether it may start (§7.1–§7.4): ready
 * tickets in order, the chosen node and its reachability, the capacity
 * limits, and the `agent_stopped` notice for an unreachable node.
 */
import {
  chooseNode,
  deriveInbox,
  type NodeChoice,
  noticeItemId,
  type Project,
  type ReadyTicket,
  type Run,
  type RunKind,
  readyTickets,
  runCapacity,
  type Ticket,
} from "@herdr-board/core";
import type { NodesResponse } from "../nodes/service.ts";
import type { NodeSpec, Topology } from "../nodes/topology.ts";
import type { Store } from "../store/store.ts";
import { inboxInput } from "../views/inbox.ts";
import { effectiveSettings } from "../views/settings.ts";

/** The reason of the inbox item for a ticket whose node can't be reached (§7.3). */
export const NODE_UNREACHABLE = "node unreachable";
/** The reason of the inbox item for a ticket whose node lacks what runs need (§4.3, §7.3). */
export const NODE_NOT_READY = "node not ready";
/** The reasons of the notices about a ticket's node. */
export const NODE_NOTICE_REASONS: ReadonlySet<string> = new Set([NODE_UNREACHABLE, NODE_NOT_READY]);

export type Placement =
  | { ok: true; node: NodeSpec; choice: NodeChoice }
  | {
      ok: false;
      /** The node's name as chosen. */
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
    };

/**
 * The node a ticket's run goes to (§7.3), and whether it can take it: it is
 * in the config, has the `worker` role and was reachable and ready at the
 * last check (`reachability`; without one, no worker is known to be
 * reachable, and the failure is `unchecked`).
 */
export function placeTicket(
  topology: Topology,
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "labels">,
  reachability: NodesResponse | undefined,
): Placement {
  const choice = chooseNode(ticket, project, store.global);
  const spec = findNode(topology, choice.node);
  const fail = (message: string, unchecked = false, notReady = false): Placement => ({
    ok: false,
    node: choice.node,
    choice,
    message,
    unchecked,
    ...(notReady ? { notReady } : {}),
  });
  if (!spec) return fail(`no node named ${choice.node} in the config`);
  if (!spec.roles.includes("worker")) return fail(`node ${spec.name} isn't a worker`);
  const seen = reachability?.nodes.find((n) => n.node === spec.name);
  if (!seen) return fail(`node ${spec.name} hasn't been checked yet`, true);
  if (!seen.reachable) return fail(seen.message ?? `node ${spec.name} is ${seen.state}`);
  if (seen.ready === false) {
    return fail(seen.message ?? `node ${spec.name} isn't ready`, false, true);
  }
  return { ok: true, node: spec, choice };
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
 * the project, on the node the ticket would go to (§7.3). A node that isn't
 * in the config has no limit here; dispatch refuses it anyway.
 */
export function ticketCapacity(
  store: Store,
  topology: Topology,
  project: Project,
  ticket: Pick<Ticket, "labels">,
): true | string {
  const { node } = chooseNode(ticket, project, store.global);
  return capacityFor(store, topology, project, "implement", node);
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

export interface PlanOptions {
  topology: Topology;
  /** The latest node check (`NodesService.check()`). */
  reachability: NodesResponse | undefined;
  now: Date;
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
    await resolveNodeNotices(store, topology, reachability, project.slug);
  } catch {
    // An invalid runtime/inbox.json; raising a notice below reports it.
  }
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
    const placement = placeTicket(topology, store, project, candidate.ticket, reachability);
    if (!placement.ok && placement.unchecked) {
      skipped.push({ ticket: candidate.ticket.key, reason: placement.message });
      continue;
    }
    if (!placement.ok) {
      let reason = placement.message;
      try {
        await raiseNodeUnreachable(
          store,
          project,
          candidate.ticket,
          now,
          placement.notReady ? NODE_NOT_READY : NODE_UNREACHABLE,
        );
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
    return { next: { ...candidate, node: placement.node }, skipped, full: undefined };
  }
  return { next: undefined, skipped, full: undefined };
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
): Promise<number> {
  if (reachability === undefined) return 0;
  const inbox = store.inbox();
  const notices = inbox.notices ?? [];
  const kept = notices.filter((n) => {
    if (n.kind !== "agent_stopped" || !NODE_NOTICE_REASONS.has(n.reason ?? "")) return true;
    if (project !== undefined && n.project !== project) return true;
    const p = store.project(n.project);
    const ticket = p && store.ticket(n.project, n.ticket);
    if (!p || !ticket) return true;
    const placement = placeTicket(topology, store, p, ticket, reachability);
    // A notice whose reason no longer holds goes; the next pass raises the right one.
    if (placement.ok) return false;
    if (placement.unchecked) return true;
    return (placement.notReady ? NODE_NOT_READY : NODE_UNREACHABLE) === n.reason;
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
