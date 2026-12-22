/**
 * How the views show and decide elevations (§3.1, §7.12), shared by the web
 * board, the inbox and ticket mods and the CLI: what a requested set adds,
 * who asked for it, the questions before Approve and Refuse, their requests
 * and answers, and a run's granted sets. Types only from the model, so the
 * mods' bundles stay without zod.
 */
import type { PermissionRequester } from "../model/permissions.ts";
import type { Run } from "../model/run.ts";

/** Where a requested set stands for the ticket's next run. */
export type RequestState = "pre_approved" | "approved" | "needs_sign_off" | "unknown";

/** A set a ticket asks for, with what it adds (`GET /v1/tickets/:key`, `GET /v1/inbox`). */
export interface RequestedSet {
  set: string;
  by: PermissionRequester;
  reason?: string;
  state: RequestState;
  description: string;
  read: string[];
  /** Shared with the node: what a run writes there may run later outside the sandbox. */
  write: string[];
  network: string[];
  skills: string[];
  secrets: string[];
  git_push: boolean;
}

/** Why sets can't be approved, as the engine says it (`elevationRefusal`). */
export interface RefusalView {
  code: string;
  message: string;
  sets: string[];
}

/** What the person signs off, on an `elevation` item. */
export interface ElevationView {
  /** The sets that need sign-off. */
  sets: RequestedSet[];
  /** Why they can't be approved; `null` when they can. */
  refusal: RefusalView | null;
  /** What weakens the sandbox of the project's runs ("runs unsandboxed: …"). */
  marks: string[];
}

/** A ticket's sets on its Details tab and page. */
export interface TicketPermissionsView {
  /** Every set the ticket asks for, in its order. */
  requests: RequestedSet[];
  /** The sets it could ask for besides, by name. */
  available: { name: string; description: string }[];
  refusal: RefusalView | null;
  marks: string[];
}

/** How a requested set's state reads. */
export const REQUEST_STATES: Readonly<Record<RequestState, string>> = Object.freeze({
  pre_approved: "pre-approved",
  approved: "approved for the next run",
  needs_sign_off: "needs your sign-off",
  unknown: "unknown permission set",
});

/** What a set adds, a line per kind; empty for a set that adds nothing. */
export function setAdds(
  set: Pick<RequestedSet, "read" | "write" | "network" | "skills" | "secrets" | "git_push">,
): string[] {
  const lines: string[] = [];
  if (set.network.length > 0) lines.push(`network: ${set.network.join(", ")}`);
  if (set.read.length > 0) lines.push(`reads: ${set.read.join(", ")}`);
  if (set.write.length > 0) lines.push(`writes, shared with the node: ${set.write.join(", ")}`);
  if (set.skills.length > 0) lines.push(`skills: ${set.skills.join(", ")}`);
  if (set.secrets.length > 0) lines.push(`secrets: ${set.secrets.join(", ")}`);
  if (set.git_push) lines.push("pushes to the project's remote");
  return lines;
}

/** Who asked for a set, and why: `asked by run r_1: to install packages`. */
export function askedBy(request: { by: string; reason?: string | undefined }): string {
  const { by, reason } = request;
  const who = by.startsWith("agent:")
    ? `run ${by.slice(6)}`
    : by.startsWith("schedule:")
      ? `schedule ${by.slice(9)}`
      : "you";
  return `asked by ${who}${reason ? `: ${reason}` : ""}`;
}

/** A set as `GET /v1/permissions` lists it (`PermissionSetView`), as far as a view needs it. */
type ListedSet = Omit<RequestedSet, "set" | "by" | "reason" | "state"> & {
  name: string;
  builtin: boolean;
  approved_by: string[];
};

/**
 * The sets a proposed ticket asks for (§9.1), with what each adds and
 * whether its project pre-approves it.
 *
 * @param sets `GET /v1/permissions`; without it the sets show by name and reason only.
 * @param run The planning run that asks.
 */
export function draftSets(
  asked: readonly { set: string; reason: string }[] | undefined,
  sets: readonly ListedSet[] | undefined,
  project: string,
  run: string,
): RequestedSet[] {
  return (asked ?? []).map(({ set, reason }) => {
    const listed = sets?.find((s) => s.name === set && !s.builtin);
    const state: RequestState = listed?.approved_by.includes(project)
      ? "pre_approved"
      : sets !== undefined && listed === undefined
        ? "unknown"
        : "needs_sign_off";
    return {
      set,
      by: `agent:${run}`,
      reason,
      state,
      description: listed?.description ?? "",
      read: listed?.read ?? [],
      write: listed?.write ?? [],
      network: listed?.network ?? [],
      skills: listed?.skills ?? [],
      secrets: listed?.secrets ?? [],
      git_push: listed?.git_push ?? false,
    };
  });
}

/** `a`, `a and b`, `a, b and c`. */
export function setList(sets: readonly string[]): string {
  if (sets.length <= 1) return sets.join("");
  return `${sets.slice(0, -1).join(", ")} and ${sets.at(-1)}`;
}

// ── Settings ──────────────────────────────────────────────────────────────────

/**
 * What confirming a change of `[permissions.<name>]` allows (§12.5): what the
 * set adds, and the projects whose tickets get it without sign-off.
 *
 * @param set The set as edited (a part of it is enough); `undefined` when it is removed.
 * @param approvedBy The projects that pre-approve it (`GET /v1/permissions`).
 */
export function setConfirmation(name: string, set: unknown, approvedBy: readonly string[]): string {
  if (typeof set !== "object" || set === null) {
    return `The permission set ${name} is removed: no ticket can ask for it any more.`;
  }
  const table = set as Record<string, unknown>;
  const list = (key: string) => {
    const value = table[key];
    return Array.isArray(value) ? value.map(String) : [];
  };
  const adds = setAdds({
    read: list("read"),
    write: list("write"),
    network: list("network"),
    skills: list("skills"),
    secrets: list("secrets"),
    git_push: table.git_push === true,
  });
  const what = `The permission set ${name} adds ${adds.length === 0 ? "nothing" : adds.join("; ")}.`;
  if (name === "default") return `${what} Every implementation run gets it.`;
  if (approvedBy.length === 0) return `${what} No project pre-approves it.`;
  return `${what} Pre-approved by: ${setList(approvedBy)}, whose tickets get it without sign-off.`;
}

/** What confirming a project's `[permissions] approved` allows (§12.5). */
export function approvedConfirmation(approved: unknown): string {
  const sets = Array.isArray(approved) ? approved.map(String) : [];
  return sets.length === 0
    ? "This project pre-approves no permission set: each one its tickets ask for needs your sign-off."
    : `This project's tickets get ${setList(sets)} without sign-off, whoever asks, agents included.`;
}

// ── Approve and Refuse ────────────────────────────────────────────────────────

export type ElevationAction = "approve" | "refuse";

export const ELEVATION_ACTION_LABELS: Readonly<Record<ElevationAction, string>> = Object.freeze({
  approve: "Approve",
  refuse: "Refuse",
});

/** The endpoint of the person's sign-off (§13.3). */
export function elevationPath(key: string, action: ElevationAction): string {
  return `/v1/tickets/${encodeURIComponent(key)}/permissions/${action}`;
}

/** The actions an elevation offers: only Refuse when it can't be approved (§7.12). */
export function elevationActions(view: Pick<ElevationView, "refusal">): ElevationAction[] {
  return view.refusal === null ? ["approve", "refuse"] : ["refuse"];
}

/**
 * The sets an action is about, sent by name so a set asked for since the
 * view loaded is never approved unseen. Refuse of an elevation that can't be
 * approved is about the sets that keep it so.
 */
export function elevationSets(
  view: Pick<ElevationView, "sets" | "refusal">,
  action: ElevationAction,
): string[] {
  const sets = view.sets.map((s) => s.set);
  const refusal = view.refusal;
  if (action === "approve" || refusal === null) return sets;
  return sets.filter((set) => refusal.sets.includes(set));
}

/** The question before Approve or Refuse; the first answer changes nothing. */
export function elevationQuestion(
  action: ElevationAction,
  key: string,
  sets: readonly string[],
): { text: string; keep: string; act: string } {
  const names = setList(sets);
  if (action === "approve") {
    return {
      text: `Approve ${names} for ${key}? Its next run gets ${sets.length === 1 ? "it" : "them"}; the run after that asks again.`,
      keep: "Not now",
      act: "Approve",
    };
  }
  return {
    text: `Refuse ${names} for ${key}? ${sets.length === 1 ? "It is" : "They are"} removed from the ticket, which then runs without.`,
    keep: "Not now",
    act: "Refuse",
  };
}

/** The line after the person approved or refused. */
export function elevationDone(
  action: ElevationAction,
  key: string,
  sets: readonly string[],
): { text: string; error: boolean } {
  return {
    text:
      action === "approve"
        ? `Approved ${setList(sets)} for ${key}'s next run.`
        : `Refused ${setList(sets)} for ${key}.`,
    error: false,
  };
}

/** The line when the engine refused an approval or a refusal. */
export function elevationFailed(
  action: ElevationAction,
  key: string,
  error: unknown,
): { text: string; error: boolean } {
  const e = (error ?? {}) as { code?: unknown; message?: unknown };
  const message = typeof e.message === "string" ? e.message.trim() : String(error);
  const code = typeof e.code === "string" && e.code !== "" ? ` (${e.code})` : "";
  return { text: `Couldn't ${action} ${key}'s permissions: ${message}${code}`, error: true };
}

// ── Runs ──────────────────────────────────────────────────────────────────────

/** The sets a restart of `run` grants again: its elevated ones the ticket still asks for. */
export function restartedSets(
  run: Pick<Run, "permissions">,
  requests: readonly Pick<RequestedSet, "set" | "state">[],
): string[] {
  const elevated = run.permissions?.elevation?.sets ?? [];
  return requests
    .filter((r) => r.state !== "pre_approved" && r.state !== "unknown" && elevated.includes(r.set))
    .map((r) => r.set);
}

/**
 * A run's sets on the Runs tab: `default, registries (pre-approved), mail
 * (approved by you) · unenforced`, and what it ended to ask for. Empty for a
 * run from before sets were recorded.
 */
export function runSetsText(run: Pick<Run, "permissions" | "elevation_requested">): string {
  const p = run.permissions;
  if (p === undefined) return "";
  const elevation = p.elevation;
  const how = elevation?.how === "restart" ? "approved by your restart" : "approved by you";
  const sets = p.sets.map((set) => {
    if (elevation?.sets.includes(set)) return `${set} (${how})`;
    return p.pre_approved.includes(set) ? `${set} (pre-approved)` : set;
  });
  const asked = run.elevation_requested;
  return [
    `sets: ${sets.join(", ")}`,
    ...(p.enforced ? [] : ["unenforced"]),
    ...(asked ? [`ended to ask for ${setList(asked.sets)}: ${asked.reason}`] : []),
  ].join(" · ");
}
