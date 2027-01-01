/**
 * Elevations (§7.12) as pure rules: which of a ticket's sets need the
 * person's sign-off, what an approval grants and when it lapses, what a run
 * that starts is elevated to, and when a run that ended to ask for more goes
 * on.
 */
import { agentsGoOn } from "../dispatch/going-on.ts";
import type { GlobalConfig, ProjectConfig } from "../model/config.ts";
import type { Grant } from "../model/grants.ts";
import {
  type PermissionRequest,
  type PermissionRequestEntry,
  permissionRequests,
  type RunPermissions,
} from "../model/permissions.ts";
import type { Run } from "../model/run.ts";
import type { StateCategory } from "../model/workflow.ts";
import {
  approvedSets,
  type CodeProfile,
  isSshRepo,
  permissionSet,
  requestableSets,
} from "./index.ts";

type Asking = { permissions?: readonly PermissionRequestEntry[] | null | undefined };
type Sets = Pick<GlobalConfig, "permissions"> | undefined;
type Approving = Pick<ProjectConfig, "permissions">;

/** An elevation as a run records it (§5.3). */
export type RunElevation = NonNullable<RunPermissions["elevation"]>;

/**
 * The ticket's requests that need the person's sign-off: sets the config
 * defines that the project doesn't pre-approve and that aren't `granted`
 * for its next run.
 */
export function elevatedRequests(
  ticket: Asking,
  global: Sets,
  project: Approving,
  granted: readonly string[] = [],
): PermissionRequest[] {
  const defined = new Set(requestableSets(global));
  const allowed = new Set([...approvedSets(project), ...granted]);
  return permissionRequests(ticket).filter((r) => defined.has(r.set) && !allowed.has(r.set));
}

// ── Grants ────────────────────────────────────────────────────────────────────

/**
 * The grant after the person approved `sets` for the ticket's next run,
 * added to what they had approved before.
 */
export function approvedGrant(
  current: Grant | undefined,
  ticket: Asking,
  sets: readonly string[],
  now: Date,
): Grant {
  const requests = permissionRequests(ticket);
  const granted = new Set([...(current?.sets ?? []), ...sets]);
  const asked = requests.filter((r) => granted.has(r.set));
  return {
    sets: asked.map((r) => r.set),
    requested: requests.map((r) => r.set),
    approved_at: now.toISOString(),
    asked,
  };
}

/**
 * What is left of a grant now (§7.12): `undefined` once it lapsed, because
 * the ticket asks for a set it didn't when the person approved, or is `done`
 * or `cancelled`. A set the ticket no longer asks for goes from it, and the
 * grant holds for the rest. The same object when nothing changed.
 */
export function settledGrant(
  grant: Grant,
  ticket: Asking,
  category: StateCategory | undefined,
): Grant | undefined {
  if (category === "done" || category === "cancelled") return undefined;
  const asks = permissionRequests(ticket).map((r) => r.set);
  if (asks.some((set) => !grant.requested.includes(set))) return undefined;
  if (asks.length === grant.requested.length) return grant;
  const sets = grant.sets.filter((set) => asks.includes(set));
  if (sets.length === 0) return undefined;
  return {
    ...grant,
    sets,
    requested: grant.requested.filter((set) => asks.includes(set)),
    asked: grant.asked.filter((a) => asks.includes(a.set)),
  };
}

/** A grant as the run it is for records it (§5.3). */
export function grantElevation(grant: Grant): RunElevation {
  return {
    sets: [...grant.sets],
    approved_at: grant.approved_at,
    how: "elevation",
    asked: grant.asked.map((a) => ({ ...a })),
  };
}

/**
 * What the person's restart of `run` elevates the new run to (§7.8, §7.12):
 * the run's own elevated sets and any approved since (`grant`), as far as
 * the ticket still asks for them. The restart is the sign-off. `undefined`
 * without any.
 */
export function restartElevation(
  run: Pick<Run, "permissions">,
  grant: Grant | undefined,
  ticket: Asking,
  global: Sets,
  project: Approving,
  now: Date,
): RunElevation | undefined {
  const sets = new Set([...(run.permissions?.elevation?.sets ?? []), ...(grant?.sets ?? [])]);
  const asked = elevatedRequests(ticket, global, project).filter((r) => sets.has(r.set));
  if (asked.length === 0) return undefined;
  return {
    sets: asked.map((r) => r.set),
    approved_at: now.toISOString(),
    how: "restart",
    asked: asked.map((a) => ({ ...a })),
  };
}

/**
 * What a hand-off after a usage limit elevates the new run to (§7.11, §7.12):
 * it continues `run`, so it keeps that run's elevated sets, and any approved
 * since (`grant`), as far as the ticket still asks for them. `undefined`
 * without any.
 */
export function handoffElevation(
  run: Pick<Run, "permissions">,
  grant: Grant | undefined,
  ticket: Asking,
  global: Sets,
  project: Approving,
): RunElevation | undefined {
  const own = run.permissions?.elevation;
  const signed = grant ? grantElevation(grant) : own;
  if (signed === undefined) return undefined;
  const sets = new Set([...(own?.sets ?? []), ...signed.sets]);
  const asked = elevatedRequests(ticket, global, project).filter((r) => sets.has(r.set));
  if (asked.length === 0) return undefined;
  return { ...signed, sets: asked.map((r) => r.set), asked: asked.map((a) => ({ ...a })) };
}

// ── Refused elevations ────────────────────────────────────────────────────────

/** Why sets can't be approved for a project (§7.12): the API's code, and the reason the views show. */
export interface ElevationRefusal {
  code: "needs_sandbox" | "needs_ssh_remote";
  message: string;
  /** The sets it is about. */
  sets: string[];
}

/**
 * Why `sets` can't be granted (§7.12), or `undefined`: a profile that runs
 * the project's code has no sandbox (`unsandboxed`), or a set has `git_push`
 * while the project's `repo` is HTTPS.
 */
export function elevationRefusal(
  sets: readonly string[],
  global: Sets,
  project: Pick<ProjectConfig, "repo">,
  unsandboxed: readonly CodeProfile[],
): ElevationRefusal | undefined {
  if (sets.length === 0) return undefined;
  if (unsandboxed.length > 0) {
    return {
      code: "needs_sandbox",
      message: `needs sandboxed profiles: ${unsandboxed
        .map((p) => `${p.profile} (${p.role})`)
        .join(", ")} ${unsandboxed.length === 1 ? "runs" : "run"} without one`,
      sets: [...sets],
    };
  }
  const push = sets.filter((name) => permissionSet(global, name)?.git_push === true);
  if (push.length > 0 && !isSshRepo(project.repo)) {
    return {
      code: "needs_ssh_remote",
      message: "needs an SSH remote: the project's repo is HTTPS",
      sets: push,
    };
  }
  return undefined;
}

// ── A run that ended to ask for more ──────────────────────────────────────────

/**
 * Whether a ticket's latest run ended to ask for sets the ticket still asks
 * for (§7.12), in a state where its work goes on: the `elevation` item, or
 * the run that continues it, then stands for it instead of an
 * `agent_stopped` item. Once every set it asked for is refused, or agents
 * may no longer take the ticket, the stopped run is the person's.
 *
 * @param defined The sets the config defines; one it doesn't can't be approved.
 */
export function awaitsElevation(
  run: Pick<Run, "kind" | "state" | "elevation_requested">,
  ticket: Asking & Parameters<typeof agentsGoOn>[0],
  category: StateCategory | undefined,
  defined: readonly string[],
): boolean {
  if (run.kind !== "implement" || run.state !== "stopped") return false;
  if (run.elevation_requested === undefined) return false;
  if (!agentsGoOn(ticket, category, run)) return false;
  const asks = permissionRequests(ticket).map((r) => r.set);
  if (asks.some((set) => !defined.includes(set))) return false;
  return run.elevation_requested.sets.some((set) => asks.includes(set));
}
