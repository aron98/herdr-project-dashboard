/**
 * Permission sets (§7.12) as pure rules: which sets a run is granted, why a
 * ticket waits for its sets, which of a project's profiles run its code
 * without a sandbox, and the rules of a project's pre-approved sets that
 * need the global config too.
 */
import { resolveProfile } from "../agents/profiles.ts";
import type { GlobalConfig, ProjectConfig } from "../model/config.ts";
import { closedClone, closedPathReason } from "../model/permission-paths.ts";
import {
  BUILTIN_PERMISSION_SETS,
  DEFAULT_PERMISSION_SET,
  type PermissionRequestEntry,
  type PermissionSet,
  permissionRequests,
  READONLY_PERMISSION_SET,
  type RunPermissions,
} from "../model/permissions.ts";
import type { RunKind } from "../model/run.ts";
import type { Workflow } from "../model/workflow.ts";
import type { RunElevation } from "./elevation.ts";
import { unappliedKeys } from "./omac-profile.ts";

export * from "./elevation.ts";
export type { HarnessFacts, LookedUp, NodePath, WritablePlace } from "./omac-harness.ts";
export * from "./omac-profile.ts";
export * from "./shared-nodes.ts";
export * from "./views.ts";

/** The profile of implementation runs unless a `dispatch` effect names another (§6.3). */
const IMPLEMENTER = "implementer";
/** The profile of planning runs (§9.1). */
const PLANNER = "planner";
/** The profile of chat runs (§9.3). */
const CHAT = "chat";

/** Whether `name` is a built-in set (`default`, `readonly`). */
export function isBuiltinPermissionSet(name: string): boolean {
  return (BUILTIN_PERMISSION_SETS as readonly string[]).includes(name);
}

/**
 * The sets a ticket may ask for and a project may pre-approve: those the
 * global config defines, the built-in ones aside (§7.12).
 */
export function requestableSets(global: Pick<GlobalConfig, "permissions"> | undefined): string[] {
  return Object.keys(global?.permissions ?? {}).filter((name) => !isBuiltinPermissionSet(name));
}

/** A configured set by name; `undefined` for one the config doesn't define. */
export function permissionSet(
  global: Pick<GlobalConfig, "permissions"> | undefined,
  name: string,
): PermissionSet | undefined {
  const sets = global?.permissions;
  return sets && Object.hasOwn(sets, name) ? sets[name] : undefined;
}

/** The sets a project pre-approves (§12.2). */
export function approvedSets(project: Pick<ProjectConfig, "permissions">): string[] {
  return [...(project.permissions?.approved ?? [])];
}

/**
 * Whether a run with this sandbox is held to its sets (§7.12): only omac
 * holds one, through the sandbox profile the engine writes for the run
 * (`omac-profile.ts`), without which no omac run starts.
 */
export function setsEnforced(sandbox: string | undefined): boolean {
  return sandbox === "omac";
}

/**
 * What a run is granted (§7.12): `readonly` for a review, planning or
 * chat run, whatever the ticket asks for; for an implementation run `default` and each
 * set its ticket asks for that the project pre-approves or the person
 * approved for this run (`elevation`), in the ticket's order. `enforced` is
 * whether a sandbox holds the run to them.
 */
export function grantedPermissions(
  kind: RunKind,
  ticket: { permissions?: readonly PermissionRequestEntry[] | null | undefined } | undefined,
  project: Pick<ProjectConfig, "permissions">,
  enforced: boolean,
  elevation?: RunElevation | undefined,
): RunPermissions {
  if (kind !== "implement") {
    return { sets: [READONLY_PERMISSION_SET], pre_approved: [], enforced };
  }
  const approved = new Set(approvedSets(project));
  const asked = permissionRequests(ticket ?? {}).map((r) => r.set);
  const preApproved = asked.filter((set) => approved.has(set));
  const elevated = asked.filter((set) => !approved.has(set) && elevation?.sets.includes(set));
  return {
    sets: [
      DEFAULT_PERMISSION_SET,
      ...asked.filter((set) => approved.has(set) || elevated.includes(set)),
    ],
    pre_approved: preApproved,
    ...(elevation !== undefined && elevated.length > 0
      ? {
          elevation: {
            ...elevation,
            sets: elevated,
            ...(elevation.asked
              ? { asked: elevation.asked.filter((a) => elevated.includes(a.set)) }
              : {}),
          },
        }
      : {}),
    enforced,
  };
}

/** The reason a ticket waits for a set the config doesn't define (§5.2). */
export const UNKNOWN_PERMISSION_SET = "unknown permission set";

/**
 * Why a ticket's implementation run can't start for the sets it asks for
 * (§7.1 rule 5), or `undefined` when every set is pre-approved by the
 * project or `granted` for its next run: a set the config doesn't define
 * (`unknown permission set: <name>`), else the sets that need the person's
 * sign-off.
 */
export function permissionWait(
  ticket: { permissions?: readonly PermissionRequestEntry[] | null | undefined },
  global: Pick<GlobalConfig, "permissions"> | undefined,
  project: Pick<ProjectConfig, "permissions">,
  granted: readonly string[] = [],
): string | undefined {
  const requests = permissionRequests(ticket);
  if (requests.length === 0) return undefined;
  const defined = new Set(requestableSets(global));
  const unknown = requests.filter((r) => !defined.has(r.set)).map((r) => r.set);
  if (unknown.length > 0) return `${UNKNOWN_PERMISSION_SET}: ${unknown.join(", ")}`;
  const approved = new Set([...approvedSets(project), ...granted]);
  const elevated = requests.filter((r) => !approved.has(r.set)).map((r) => r.set);
  if (elevated.length === 0) return undefined;
  const sets = elevated.length === 1 ? `set ${elevated[0]}` : `sets ${elevated.join(", ")}`;
  return `permission ${sets} ${elevated.length === 1 ? "needs" : "need"} the person's sign-off`;
}

/** A project's sets its ticket asks for that the config doesn't define. */
export function unknownRequestedSets(
  ticket: { permissions?: readonly PermissionRequestEntry[] | null | undefined },
  global: Pick<GlobalConfig, "permissions"> | undefined,
): string[] {
  const defined = new Set(requestableSets(global));
  return permissionRequests(ticket)
    .map((r) => r.set)
    .filter((set) => !defined.has(set));
}

// ── Sandboxes (§7.12) ─────────────────────────────────────────────────────────

/** A profile that runs a project's code, and in which role. */
export interface CodeProfile {
  profile: string;
  role: "implementation" | "review" | "planning" | "chat";
}

/**
 * The profiles that run code from a project's clone (§7.12): `implementer`,
 * the profile of each `dispatch` and `review` effect of its workflow, and
 * `planner` and `chat`, each once with its first role.
 */
export function codeProfiles(workflow: Pick<Workflow, "states">): CodeProfile[] {
  const found: CodeProfile[] = [{ profile: IMPLEMENTER, role: "implementation" }];
  const add = (profile: string, role: CodeProfile["role"]) => {
    if (!found.some((p) => p.profile === profile)) found.push({ profile, role });
  };
  for (const state of workflow.states) {
    for (const effect of state.on_enter ?? []) {
      if (effect.effect === "dispatch") add(effect.profile, "implementation");
      if (effect.effect === "review") add(effect.profile, "review");
    }
  }
  add(PLANNER, "planning");
  add(CHAT, "chat");
  return found;
}

/**
 * The profiles that run a project's code with an effective `sandbox` of
 * `"none"` (§7.12): when there are any, the project **runs unsandboxed**.
 * A profile no layer defines is left out (the workflow's own check reports it).
 */
export function unsandboxedProfiles(
  project: Pick<ProjectConfig, "agents"> & { workflow: Pick<Workflow, "states"> },
  global: Pick<GlobalConfig, "agents"> | undefined,
): CodeProfile[] {
  return codeProfiles(project.workflow).filter((p) => {
    const profile = resolveProfile(p.profile, global, project);
    return profile !== undefined && profile.sandbox === "none";
  });
}

function isSandboxed(
  name: string,
  global: Pick<GlobalConfig, "agents"> | undefined,
  project: Pick<ProjectConfig, "agents">,
): boolean {
  return resolveProfile(name, global, project)?.sandbox === "omac";
}

/** "implementer (implementation), reviewer (review)". */
export function profileRoles(profiles: readonly CodeProfile[]): string {
  return profiles.map((p) => `${p.profile} (${p.role})`).join(", ");
}

/** Whether a project's `repo` is an SSH address (`user@host:path` or `ssh://…`), for `git_push`. */
export function isSshRepo(repo: string): boolean {
  if (/^ssh:\/\//i.test(repo)) return true;
  return /^[^@\s/:]+@[^\s/:]+:/.test(repo);
}

// ── Validation (§12.1, §12.2) ─────────────────────────────────────────────────

/** One problem, by the setting of the project it is in. */
export interface PermissionProblem {
  field?: string;
  message: string;
}

export interface PermissionValidation {
  /** Refused: the project's settings can't be used with this global config. */
  errors: PermissionProblem[];
  /** Said, nothing refused: the project runs unsandboxed, or omac can't apply a set. */
  warnings: PermissionProblem[];
}

/**
 * The rules of a project's sets that need the global config (§7.12, §12.2):
 * each pre-approved set is defined; a set with `git_push`, `skills` or
 * `secrets` isn't pre-approved while the project runs unsandboxed, nor a
 * `git_push` set for an HTTPS `repo`; no set's `read` or `write` opens the
 * project's clones. A project that runs unsandboxed gets a warning naming
 * each unsandboxed profile and its role, once the config defines any set.
 */
export function projectPermissionProblems(
  slug: string,
  project: Pick<ProjectConfig, "agents" | "permissions" | "repo" | "nodes"> & {
    workflow: Pick<Workflow, "states">;
  },
  global: Pick<GlobalConfig, "agents" | "permissions"> | undefined,
): PermissionValidation {
  const errors: PermissionProblem[] = [];
  const warnings: PermissionProblem[] = [];
  const unsandboxed = unsandboxedProfiles(project, global);
  const defined = new Set(requestableSets(global));
  for (const [i, name] of approvedSets(project).entries()) {
    const field = `permissions.approved.${i}`;
    if (isBuiltinPermissionSet(name)) {
      errors.push({
        field,
        message: `${name} is built in: every run gets it, so it isn't pre-approved`,
      });
      continue;
    }
    const set = permissionSet(global, name);
    if (!set || !defined.has(name)) {
      errors.push({
        field,
        message: `unknown permission set ${name}: config.toml has no [permissions.${name}]`,
      });
      continue;
    }
    if (set.git_push === true && !isSshRepo(project.repo)) {
      errors.push({
        field,
        message: `${name} has git_push, which needs an SSH remote: the project's repo is HTTPS`,
      });
    }
    const keys = (["git_push", "skills", "secrets"] as const).filter((k) =>
      k === "git_push" ? set.git_push === true : (set[k]?.length ?? 0) > 0,
    );
    if (unsandboxed.length > 0 && keys.length > 0) {
      errors.push({
        field,
        message: `${name} has ${keys.join(", ")}, which mean nothing without a sandbox: project ${slug} runs unsandboxed (${profileRoles(unsandboxed)} without one)`,
      });
    }
  }
  for (const [node, entry] of Object.entries(project.nodes ?? {})) {
    for (const [name, set] of Object.entries(global?.permissions ?? {})) {
      for (const kind of ["read", "write"] as const) {
        for (const path of set[kind] ?? []) {
          const reason = closedPathReason(path, closedClone(entry.clone, slug, kind));
          if (reason) {
            errors.push({
              field: `nodes.${node}.clone`,
              message: `[permissions.${name}] ${kind}: ${reason}`,
            });
          }
        }
      }
    }
  }
  // A set omac can't apply stops each run granted it (`omac-profile.ts`).
  if (codeProfiles(project.workflow).some((p) => isSandboxed(p.profile, global, project))) {
    for (const name of [DEFAULT_PERMISSION_SET, ...approvedSets(project)]) {
      const set = permissionSet(global, name);
      for (const problem of set ? unappliedKeys(name, set) : []) {
        warnings.push({
          message: `project ${slug}: a run granted this set can't start under omac: ${problem}`,
        });
      }
    }
  }
  if (unsandboxed.length > 0 && Object.keys(global?.permissions ?? {}).length > 0) {
    warnings.push({ message: unsandboxedMessage(slug, unsandboxed) });
  }
  return { errors, warnings };
}

/** The mark of a project that runs unsandboxed (§7.12), naming each profile and role. */
export function unsandboxedMessage(slug: string, profiles: readonly CodeProfile[]): string {
  return `project ${slug} ${unsandboxedMark(profiles)}`;
}

/** The same mark on something that is the project's already (a ticket, an inbox item). */
export function unsandboxedMark(profiles: readonly CodeProfile[]): string {
  return `runs unsandboxed: ${profiles
    .map((p) => `${p.profile} (${p.role}) runs this project's code without a sandbox`)
    .join("; ")}`;
}

// ── What a set adds (§13.3 `GET /v1/permissions`) ─────────────────────────────

/** A set as `GET /v1/permissions` and `board permissions` show it. */
export interface PermissionSetView {
  name: string;
  builtin: boolean;
  description: string;
  read: string[];
  /** Shared with the node: what a run writes there may run later outside the sandbox. */
  write: string[];
  network: string[];
  skills: string[];
  secrets: string[];
  git_push: boolean;
  requires: string[];
  /** The projects whose `[permissions] approved` lists it. */
  approved_by: string[];
}

const DEFAULT_DESCRIPTION =
  "What every implementation run gets: its worktree, the model provider and the board";
const READONLY_DESCRIPTION =
  "What every review, planning and chat run gets: the built-in default, with the worktree read-only";

/**
 * Every set, `default` and `readonly` first, each with what it adds and the
 * projects that pre-approve it (§7.12, §13.3). `default` shows the person's
 * additions (`[permissions.default]`); `readonly` is always the built-in one.
 */
export function permissionSetViews(
  global: Pick<GlobalConfig, "permissions"> | undefined,
  projects: readonly ({ slug: string } & Pick<ProjectConfig, "permissions">)[],
): PermissionSetView[] {
  const view = (name: string, set: PermissionSet, description: string): PermissionSetView => ({
    name,
    builtin: isBuiltinPermissionSet(name),
    description: set.description ?? description,
    read: [...(set.read ?? [])],
    write: [...(set.write ?? [])],
    network: [...(set.network ?? [])],
    skills: [...(set.skills ?? [])],
    secrets: [...(set.secrets ?? [])],
    git_push: set.git_push === true,
    requires: [...(set.requires ?? [])],
    approved_by: projects.filter((p) => approvedSets(p).includes(name)).map((p) => p.slug),
  });
  return [
    view(
      DEFAULT_PERMISSION_SET,
      permissionSet(global, DEFAULT_PERMISSION_SET) ?? {},
      DEFAULT_DESCRIPTION,
    ),
    view(READONLY_PERMISSION_SET, {}, READONLY_DESCRIPTION),
    ...requestableSets(global)
      .sort()
      .map((name) => view(name, permissionSet(global, name) as PermissionSet, "")),
  ];
}
