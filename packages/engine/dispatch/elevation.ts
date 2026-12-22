/**
 * The person's sign-off of a ticket's elevation (§7.12): approving and
 * refusing sets, an agent's request for more, and what a run that starts is
 * elevated to. The rules are the core's (`permissions/elevation.ts`); the
 * grants are the store's (`runtime/grants.json`).
 */
import {
  approvedGrant,
  type CodeProfile,
  type ElevationRefusal,
  elevatedRequests,
  elevationRefusal,
  grantElevation,
  isRunInProgress,
  type PermissionRequestEntry,
  type Project,
  permissionRequests,
  permissionWait,
  type Run,
  type RunElevation,
  resolveProfile,
  type Ticket,
  unknownRequestedSets,
  unsandboxedProfiles,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";
import { inTurn, killAgent, RunActionError } from "./actions.ts";
import type { StartRunOptions } from "./start.ts";

/** Why sets weren't approved, refused or asked for; the API turns it into its error. */
export class ElevationError extends Error {
  override readonly name = "ElevationError";
  constructor(
    /** `not_requested`, `needs_sandbox`, `needs_ssh_remote`, `unknown_permission_set`, `already_submitted`, `run_over`. */
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** A run that would start without a set its ticket waits for: nothing was recorded or ended. */
export class SignOffError extends Error {
  override readonly name = "SignOffError";
}

/** Why the ticket's next run waits for its sets (§7.1 rule 5), the approved ones counted in. */
export function signOffWait(store: Store, project: Project, ticket: Ticket): string | undefined {
  const granted = store.grants.get(project.slug, ticket.key)?.sets;
  return permissionWait(ticket, store.global, project, granted);
}

/** The ticket's requests that wait for the person's sign-off. */
export function waitingRequests(store: Store, project: Project, ticket: Ticket) {
  const granted = store.grants.get(project.slug, ticket.key)?.sets;
  return elevatedRequests(ticket, store.global, project, granted);
}

/**
 * The profiles that run the project's code without a sandbox (§7.12), with
 * the run's own (`profile`) when the workflow no longer names it.
 */
export function unsandboxed(store: Store, project: Project, profile?: string): CodeProfile[] {
  const found = unsandboxedProfiles(project, store.global);
  if (
    profile !== undefined &&
    !found.some((p) => p.profile === profile) &&
    resolveProfile(profile, store.global, project)?.sandbox === "none"
  ) {
    found.push({ profile, role: "implementation" });
  }
  return found;
}

/** Why `sets` can't be granted to a run of the project now (§7.12). */
export function refusalOf(
  store: Store,
  project: Project,
  sets: readonly string[],
  profile?: string,
): ElevationRefusal | undefined {
  return elevationRefusal(sets, store.global, project, unsandboxed(store, project, profile));
}

/**
 * Drops the project's grants that can't hold any more, since it now runs
 * unsandboxed or its remote isn't SSH (§7.12): the `elevation` items come
 * back. The dispatcher asks before it plans.
 */
export async function dropRefusedGrants(store: Store, project: Project): Promise<void> {
  for (const { project: slug, ticket, grant } of store.grants.all()) {
    if (slug !== project.slug || refusalOf(store, project, grant.sets) === undefined) continue;
    await store.grants.set(slug, ticket, undefined);
  }
}

/** What a run about to start is elevated to, and how to give an unused grant back. */
export interface TakenElevation {
  elevation: RunElevation | undefined;
  /** Puts the grant back when the run didn't start after all. */
  giveBack: () => void;
}

/**
 * Takes the ticket's grant for a run that starts now (§7.12): from here on
 * the next run asks again. A restart by the person and a hand-off bring their
 * own elevation (`continued`), which the grant is part of. Throws a {@link SignOffError}
 * when the ticket still waits for a set, or when the elevated sets can't be
 * granted any more; the grant then lapses.
 *
 * It doesn't wait for anything, so it can run inside a change of the ticket.
 */
export function takeElevation(
  store: Store,
  project: Project,
  ticket: Ticket,
  profile: string,
  continued?: RunElevation,
): TakenElevation {
  const grant = store.grants.get(project.slug, ticket.key);
  const elevation = continued ?? (grant && grantElevation(grant));
  const wait = permissionWait(ticket, store.global, project, elevation?.sets);
  if (wait !== undefined) throw new SignOffError(wait);
  // Only sets that still need sign-off are elevated: one pre-approved since isn't.
  const sets = elevatedRequests(ticket, store.global, project).map((r) => r.set);
  const refusal = refusalOf(store, project, sets, profile);
  if (refusal !== undefined) {
    void store.grants.set(project.slug, ticket.key, undefined);
    throw new SignOffError(refusal.message);
  }
  void store.grants.set(project.slug, ticket.key, undefined);
  return {
    elevation: sets.length > 0 ? elevation : undefined,
    giveBack: () => {
      if (grant && store.grants.get(project.slug, ticket.key) === undefined) {
        void store.grants.set(project.slug, ticket.key, grant);
      }
    },
  };
}

// ── The person's sign-off ─────────────────────────────────────────────────────

/** The sets an approval or a refusal is about: those named, else all that need sign-off. */
function chosenSets(
  store: Store,
  project: Project,
  ticket: Ticket,
  named: readonly string[] | undefined,
): string[] {
  if (named === undefined) {
    const sets = waitingRequests(store, project, ticket).map((r) => r.set);
    if (sets.length === 0) {
      throw new ElevationError(
        "not_requested",
        `${ticket.key} asks for no permission set that needs sign-off`,
        { ticket: ticket.key, sets: [] },
      );
    }
    return sets;
  }
  const asks = new Set(permissionRequests(ticket).map((r) => r.set));
  const missing = named.filter((set) => !asks.has(set));
  if (missing.length > 0) {
    throw new ElevationError(
      "not_requested",
      `${ticket.key} doesn't ask for ${missing.join(", ")}`,
      { ticket: ticket.key, sets: missing },
    );
  }
  return [...new Set(named)];
}

/**
 * Approves sets for the ticket's next implementation run only (§7.12). A
 * named set the project pre-approves needs no grant. Returns the sets the
 * grant now holds.
 */
export async function approveSets(
  store: Store,
  project: Project,
  ticket: Ticket,
  named: readonly string[] | undefined,
  now: Date,
): Promise<string[]> {
  const sets = chosenSets(store, project, ticket, named);
  const unknown = unknownRequestedSets(ticket, store.global).filter((set) => sets.includes(set));
  if (unknown.length > 0) throw unknownSets(unknown);
  const elevated = new Set(elevatedRequests(ticket, store.global, project).map((r) => r.set));
  const granting = sets.filter((set) => elevated.has(set));
  const refusal = refusalOf(store, project, granting);
  if (refusal !== undefined) {
    throw new ElevationError(refusal.code, `${ticket.key} ${refusal.message}`, {
      ticket: ticket.key,
      sets: refusal.sets,
    });
  }
  const current = store.grants.get(project.slug, ticket.key);
  if (granting.length === 0) return current?.sets ?? [];
  const grant = approvedGrant(current, ticket, granting, now);
  await store.grants.set(project.slug, ticket.key, grant);
  return grant.sets;
}

/**
 * Refuses sets (§7.12): they go from the ticket's `permissions`, as the
 * person's change. A grant of its other sets stays.
 */
export async function refuseSets(
  store: Store,
  project: Project,
  ticket: Ticket,
  named: readonly string[] | undefined,
  now: Date,
): Promise<{ ticket: Ticket; sets: string[] }> {
  const sets = chosenSets(store, project, ticket, named);
  const changed = await store.updateTicket(
    project.slug,
    ticket.key,
    (current) => {
      const { permissions, ...rest } = current;
      const left = (permissions ?? []).filter((entry) => !sets.includes(setOf(entry)));
      return {
        ...rest,
        ...(left.length > 0 ? { permissions: left } : {}),
        updated: now.toISOString(),
      };
    },
    "human",
  );
  return { ticket: changed, sets };
}

function setOf(entry: PermissionRequestEntry): string {
  return typeof entry === "string" ? entry : entry.set;
}

function unknownSets(sets: readonly string[]): ElevationError {
  return new ElevationError(
    "unknown_permission_set",
    `unknown permission set${sets.length === 1 ? "" : "s"}: ${sets.join(", ")}`,
    { sets: [...sets] },
  );
}

// ── An agent asks for more ────────────────────────────────────────────────────

export interface RequestResult {
  run: Run;
  /** Whether the run has every set it asked for, and goes on. */
  granted: boolean;
  /** The sets it lacks, now asked for on its ticket. */
  requested: string[];
}

/**
 * A run asks for sets for its own ticket (§7.12). With every set granted to
 * it already, it goes on. Otherwise the sets it lacks are added to the
 * ticket's requests and the run ends as `stopped` with
 * `elevation_requested`; its agent is killed. The dispatcher continues it
 * once the ticket's sets allow a run.
 *
 * The run is recorded as over before its agent is killed, so the tracker
 * doesn't take the kill for a failure. An agent that can't be killed now is
 * killed before the next run starts in its worktree.
 */
export function requestSets(
  options: Pick<StartRunOptions, "store" | "runtime" | "now">,
  run: Run,
  sets: readonly string[],
  reason: string,
): Promise<RequestResult> {
  return inTurn(options.store, run, async (current) => {
    const { store, runtime, now } = options;
    const project = store.project(current.project);
    const key = current.ticket;
    if (!project || key === null) throw new Error(`run ${current.id} has no ticket`);
    if (current.submitted_at !== undefined) {
      throw new ElevationError("already_submitted", `run ${current.id} has already submitted`, {
        run: current.id,
      });
    }
    if (!isRunInProgress(current)) {
      throw new ElevationError("run_over", `run ${current.id} is ${current.state}`, {
        run: current.id,
        state: current.state,
      });
    }
    const unknown = unknownRequestedSets({ permissions: [...sets] }, store.global);
    if (unknown.length > 0) throw unknownSets(unknown);
    const has = new Set(current.permissions?.sets ?? []);
    const lacks = [...new Set(sets)].filter((set) => !has.has(set));
    if (lacks.length === 0) return { run: current, granted: true, requested: [] };
    if (current.terminal === null) {
      throw new RunActionError(
        "run_starting",
        `run ${current.id} is starting; try again in a moment`,
        { run: current.id },
      );
    }
    await store.updateTicket(
      project.slug,
      key,
      (ticket) => {
        const asks = new Set(permissionRequests(ticket).map((r) => r.set));
        const added = lacks
          .filter((set) => !asks.has(set))
          .map((set) => ({ set, by: `agent:${current.id}`, reason }));
        if (added.length === 0) return ticket;
        return {
          ...ticket,
          permissions: [...(ticket.permissions ?? []), ...added],
          updated: now().toISOString(),
        };
      },
      `agent:${current.id}`,
    );
    const ended = await store.updateRun(current.id, (latest) =>
      isRunInProgress(latest)
        ? {
            ...latest,
            state: "stopped",
            ended_at: now().toISOString(),
            elevation_requested: { sets: lacks, reason },
          }
        : undefined,
    );
    await killAgent(runtime, ended).catch(() => {});
    return { run: ended, granted: false, requested: lacks };
  });
}
