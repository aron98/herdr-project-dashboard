/**
 * Elevations as the views show them (§3.1, §7.12, §11): which tickets wait
 * for the person's sign-off now, and what each set they ask for adds.
 */
import {
  awaitsElevation,
  type ElevationView,
  elevatedRequests,
  handoffElevation,
  type InboxElevation,
  isRunInProgress,
  latestDecision,
  latestFixRequest,
  latestImplementationRun,
  latestReview,
  latestRun,
  type PermissionRequest,
  type Project,
  permissionRequests,
  permissionSet,
  type RequestedSet,
  type RequestState,
  type Run,
  readiness,
  requestableSets,
  restartElevation,
  restartedSets,
  reworkNeeded,
  type Ticket,
  type TicketPermissionsView,
  unknownRequestedSets,
  unsandboxedMark,
} from "@herdr-board/core";
import { runTabActions } from "@herdr-board/core/run-actions";
import { refusalOf, unsandboxed, waitingRequests } from "../dispatch/elevation.ts";
import { waitsForHandoff } from "../dispatch/handoff.ts";
import { isCapabilityReason, placeTicket, worktreeNodeLacks } from "../dispatch/placement.ts";
import { Topology } from "../nodes/topology.ts";
import type { Store } from "../store/store.ts";
import { effectiveSettings } from "./settings.ts";

/**
 * What needs a ticket's set approved, or `undefined` when nothing does.
 * `covered` are the sets a restart or a hand-off keeps from the run it
 * continues: the person isn't asked for those again.
 */
type Waits =
  | (Pick<InboxElevation, "since" | "subject" | "restart"> & { covered?: readonly string[] })
  | undefined;

/**
 * The project's tickets that wait for nothing but the person's sign-off
 * (§7.12, §11): ones that would be ready, whose rework run would start,
 * whose run ended to ask for more, or whose run a restart would be refused
 * for. A ticket no node can take waits for that first, but a restart goes to
 * its run's node whatever that lacks. With `only`, just that ticket's.
 */
export function openElevations(
  store: Store,
  project: Project,
  now: Date,
  only?: string,
): InboxElevation[] {
  if (requestableSets(store.global).length === 0) return [];
  const tickets = store.tickets(project.slug);
  const asking = tickets.filter(
    (t) => (only === undefined || t.key === only) && waitingRequests(store, project, t).length > 0,
  );
  if (asking.length === 0) return [];
  const runs = store.runs().filter((r) => r.project === project.slug);
  const topology = Topology.fromConfig(store.global);
  const found: InboxElevation[] = [];
  for (const ticket of asking) {
    // A set the config doesn't define is a problem of the ticket's, not a question.
    if (unknownRequestedSets(ticket, store.global).length > 0) continue;
    const own = runs.filter((r) => r.ticket === ticket.key);
    const starts =
      ticket.agent === "never" ? undefined : waitsNow(store, project, ticket, tickets, own, now);
    const waits =
      starts !== undefined && !lacksNode(store, topology, project, ticket, own)
        ? starts
        : restartWaits(store, project, ticket, own, now);
    if (waits === undefined) continue;
    const { covered = [], ...item } = waits;
    const sets = waitingRequests(store, project, ticket)
      .map((r) => r.set)
      .filter((set) => !covered.includes(set));
    found.push({ ticket: ticket.key, sets, ...item });
  }
  return found;
}

/** The sets the ticket's `elevation` item asks for; `undefined` without one. */
export function itemSets(
  store: Store,
  project: Project,
  ticket: Ticket,
  now: Date,
): readonly string[] | undefined {
  return openElevations(store, project, now, ticket.key)[0]?.sets;
}

/**
 * Whether the person's restart of the ticket's latest implementation run,
 * where the views offer one (§7.8), would be refused with `needs_sign_off`:
 * the ticket asks for a set that neither that run's elevation nor the grant
 * covers. `agent: never` keeps the dispatcher off the ticket, not a restart.
 */
function restartWaits(
  store: Store,
  project: Project,
  ticket: Ticket,
  own: readonly Run[],
  now: Date,
): Waits {
  const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
  const run = latestImplementationRun(own);
  if (!run || !runTabActions(run, run, category === "active").includes("restart")) return undefined;
  const grant = store.grants.get(project.slug, ticket.key);
  const covered = restartElevation(run, grant, ticket, store.global, project, now)?.sets;
  if (elevatedRequests(ticket, store.global, project, covered).length === 0) return undefined;
  return { since: ticket.updated, subject: run.id, restart: true, covered: covered ?? [] };
}

/** What a run the engine starts by itself waits for: the dispatcher's next one for the ticket. */
function waitsNow(
  store: Store,
  project: Project,
  ticket: Ticket,
  tickets: readonly Ticket[],
  own: readonly Run[],
  now: Date,
): Waits {
  const entered = store.enteredAt(project.slug, ticket.key) ?? ticket.updated;
  const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
  const latest = latestRun(own);
  if (latest && awaitsElevation(latest, ticket, category, requestableSets(store.global))) {
    return { since: latest.ended_at ?? latest.started_at, subject: latest.id };
  }
  // A hand-off (§7.11) keeps its run's sets; it waits for one asked for since,
  // and one refused for its sets has them signed off, or refused, again.
  if (latest?.limit !== undefined && latest.kind === "implement" && category === "active") {
    const since = latest.ended_at ?? latest.started_at;
    if (latest.handoff_refused !== undefined) return { since, subject: latest.id };
    if (waitsForHandoff(store, project, latest)) {
      const grant = store.grants.get(project.slug, ticket.key);
      const kept = handoffElevation(latest, grant, ticket, store.global, project)?.sets;
      const missing = elevatedRequests(ticket, store.global, project, kept).length > 0;
      return missing ? { since, subject: latest.id, covered: kept ?? [] } : undefined;
    }
  }
  const settings = effectiveSettings(store, project);
  const review = latestReview(store.reviews(project.slug), ticket.key);
  if (own.some((r) => isRunInProgress(r) && r.submitted_at === undefined)) return undefined;
  const rework = reworkNeeded(
    ticket,
    project.workflow,
    own,
    review,
    settings.maxRounds,
    latestDecision(store.decisions(project.slug), ticket.key),
    latestFixRequest(store.fixRequests(project.slug), ticket.key),
  );
  if (rework) {
    return { since: entered, subject: latestImplementationRun(own)?.id ?? ticket.key };
  }
  const ready = readiness(ticket, tickets, own, {
    workflow: project.workflow,
    now,
    maxRounds: settings.maxRounds,
    humanReview: settings.humanReview,
    reviewOf: () => review ?? null,
  });
  return ready.ready
    ? { since: ticket.updated, subject: latestImplementationRun(own)?.id ?? ticket.key }
    : undefined;
}

/** Whether no node of the config has what the ticket's sets and labels require (§7.3). */
function lacksNode(
  store: Store,
  topology: Topology,
  project: Project,
  ticket: Ticket,
  own: readonly Run[],
): boolean {
  const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
  const worktree = category === "active" ? latestImplementationRun(own)?.node : undefined;
  const node = topology.nodes.find((n) => n.name === worktree);
  if (node) return worktreeNodeLacks(store, project, ticket, node) !== undefined;
  const placement = placeTicket(topology, store, project, ticket, undefined);
  return !placement.ok && !placement.unchecked && isCapabilityReason(placement.reason);
}

/** What weakens the sandbox of the project's runs (§7.12); said once the config defines sets. */
function projectMarks(store: Store, project: Project): string[] {
  if (Object.keys(store.global?.permissions ?? {}).length === 0) return [];
  const profiles = unsandboxed(store, project);
  return profiles.length === 0 ? [] : [unsandboxedMark(profiles)];
}

function requestedSet(store: Store, request: PermissionRequest, state: RequestState): RequestedSet {
  const set = permissionSet(store.global, request.set);
  return {
    ...request,
    state,
    description: set?.description ?? "",
    read: [...(set?.read ?? [])],
    write: [...(set?.write ?? [])],
    network: [...(set?.network ?? [])],
    skills: [...(set?.skills ?? [])],
    secrets: [...(set?.secrets ?? [])],
    git_push: set?.git_push === true,
  };
}

/** The sets a ticket asks for, each with where it stands (Details, §3.1). */
export function ticketPermissions(
  store: Store,
  project: Project,
  ticket: Ticket,
): TicketPermissionsView {
  const unknown = new Set(unknownRequestedSets(ticket, store.global));
  const waiting = new Set(waitingRequests(store, project, ticket).map((r) => r.set));
  const granted = new Set(store.grants.get(project.slug, ticket.key)?.sets ?? []);
  const approved = new Set(project.permissions?.approved ?? []);
  const requests = permissionRequests(ticket).map((request) => {
    const state: RequestState = unknown.has(request.set)
      ? "unknown"
      : waiting.has(request.set)
        ? "needs_sign_off"
        : granted.has(request.set) && !approved.has(request.set)
          ? "approved"
          : "pre_approved";
    return requestedSet(store, request, state);
  });
  const asked = new Set(requests.map((r) => r.set));
  return {
    requests,
    available: requestableSets(store.global)
      .filter((name) => !asked.has(name))
      .sort()
      .map((name) => ({
        name,
        description: permissionSet(store.global, name)?.description ?? "",
      })),
    refusal: refusalOf(store, project, [...waiting]) ?? null,
    marks: projectMarks(store, project),
  };
}

/** What the person signs off for a ticket (the `elevation` item). */
export function ticketElevation(
  store: Store,
  project: Project,
  ticket: Ticket,
  now: Date,
): ElevationView {
  const { requests, marks } = ticketPermissions(store, project, ticket);
  const asked = itemSets(store, project, ticket, now) ?? [];
  return {
    sets: requests.filter((r) => asked.includes(r.set)),
    refusal: refusalOf(store, project, asked) ?? null,
    marks,
  };
}

/** The sets the person's restart of a run would grant again (§7.12). */
export function setsOfRestart(store: Store, project: Project, ticket: Ticket, run: Run): string[] {
  if (run.permissions?.elevation === undefined) return [];
  return restartedSets(run, ticketPermissions(store, project, ticket).requests);
}
