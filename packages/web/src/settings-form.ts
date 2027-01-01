/**
 * The settings editors' content (§3.4, §12.5), pure so it is tested without
 * a browser: the forms' fields from `GET /v1/settings/schema` (so a setting
 * the engine gains shows up), where a value comes from, what a refused
 * write means for the page, and the notices' words.
 */
import type {
  FieldProblem,
  RestartPending,
  SettingChange,
  SettingInfo,
  SettingSource,
  SettingsFile,
} from "@herdr-board/core";
import { approvedConfirmation, setConfirmation } from "@herdr-board/core/run-actions";
import { ApiFailure } from "./api.ts";

/** What `GET /v1/settings` and `GET /v1/projects/:slug` answer (§13.3). */
export interface SettingsAnswer {
  file: string;
  version: string | null;
  settings: Record<string, unknown>;
  effective: Record<string, unknown>;
  sources: Record<string, SettingSource>;
  /** The line each setting and table is written on in the file, by its dotted path. */
  lines: Record<string, number>;
  restart_pending: RestartPending[];
  /** What weakens the sandbox of the project's runs (§7.12); on a project's settings only. */
  marks?: string[];
}

/** What a write, or a dry run, answers besides. */
export interface SettingsWriteAnswer extends SettingsAnswer {
  changes: SettingChange[];
  checking: string[];
  warnings: FieldProblem[];
  diff?: string;
}

/** A section of a settings form and its settings. */
export interface FieldGroup {
  id: string;
  title: string;
  fields: SettingInfo[];
}

const GLOBAL_TITLES: Record<string, string> = {
  "": "Engine",
  chat: "Project chat",
  review: "Review",
  inbox: "Inbox weights",
};

const PROJECT_TITLES: Record<string, string> = {
  "": "Project",
  review: "Review",
  integrate: "Integrate",
  cleanup: "Cleanup",
  placement: "Placement",
  sync: "Issue sync",
  permissions: "Permissions",
};

/** Whether a schema entry is a setting of `file`. */
function inFile(info: SettingInfo, file: SettingsFile): boolean {
  return info.file === file || info.file === "both";
}

/**
 * The plain settings of a file, by section: everything but the profiles,
 * the nodes and the account pool, which have sections of their own. Sections keep the schema's
 * order.
 */
export function fieldGroups(schema: readonly SettingInfo[], file: SettingsFile): FieldGroup[] {
  const titles = file === "global" ? GLOBAL_TITLES : PROJECT_TITLES;
  const groups = new Map<string, FieldGroup>();
  for (const info of schema) {
    if (!inFile(info, file) || info.setting.includes("<name>")) continue;
    // The pool's order stands with the accounts (§3.1, Accounts).
    if (info.setting.startsWith("pool.")) continue;
    const dot = info.setting.indexOf(".");
    const id = dot === -1 ? "" : info.setting.slice(0, dot);
    let group = groups.get(id);
    if (!group) {
      group = { id: id || "main", title: titles[id] ?? `[${id}]`, fields: [] };
      groups.set(id, group);
    }
    group.fields.push(info);
  }
  return [...groups.values()];
}

/** The settings of each profile (`agents.<name>.…`) a file can set. */
export function profileFields(schema: readonly SettingInfo[], file: SettingsFile): SettingInfo[] {
  return schema.filter(
    (info) => inFile(info, file) && /^agents\.<name>\.[^.]+$/.test(info.setting),
  );
}

/** The settings of each node (`nodes.<name>.…`) a file can set. */
export function nodeFields(schema: readonly SettingInfo[], file: SettingsFile): SettingInfo[] {
  return schema.filter((info) => inFile(info, file) && /^nodes\.<name>\.[^.]+$/.test(info.setting));
}

/** The settings of each account (`accounts.<name>.…`, §7.11). */
export function accountFields(schema: readonly SettingInfo[]): SettingInfo[] {
  return schema.filter((info) => /^accounts\.<name>\.[^.]+$/.test(info.setting));
}

/** The settings of each tier's entry for a provider (`tiers.<tier>.<name>.…`, §7.11). */
export function tierFields(schema: readonly SettingInfo[], tier: string): SettingInfo[] {
  return schema.filter((info) => info.setting.startsWith(`tiers.${tier}.<name>.`));
}

/** The settings of each permission set (`permissions.<name>.…`, `config.toml` only). */
export function permissionFields(schema: readonly SettingInfo[]): SettingInfo[] {
  return schema.filter((info) => /^permissions\.<name>\.[^.]+$/.test(info.setting));
}

/** A schema entry's path for one node, profile, account, provider or permission set. */
export function pathFor(info: SettingInfo, name: string): string {
  return info.setting.replace("<name>", name);
}

/** The last part of a dotted path, as the form labels a setting. */
export function fieldLabel(path: string): string {
  return path.slice(path.lastIndexOf(".") + 1);
}

/** Where a value comes from, in words (§12.5). */
export function sourceText(source: SettingSource | undefined): string {
  if (source === "project") return "project.toml";
  if (source === "global") return "config.toml";
  return "built-in";
}

/**
 * Where a setting's effective value comes from: the source of its own path,
 * or of the profile it is part of (a profile replaces the one below it as a
 * whole, so its parts have no sources of their own).
 */
export function sourceOf(
  sources: Readonly<Record<string, SettingSource>>,
  path: string,
): SettingSource | undefined {
  if (Object.hasOwn(sources, path)) return sources[path];
  const parts = path.split(".");
  if (parts[0] === "agents" && parts.length > 2) return sources[`agents.${parts[1]}`];
  // A table that is one setting (an account's `env`): its parts have the sources.
  const part = Object.keys(sources).find((p) => p.startsWith(`${path}.`));
  return part === undefined ? undefined : sources[part];
}

/** What a refused write means for the page (§13.3). */
export type WriteRefusal =
  | { kind: "problems"; message: string; problems: FieldProblem[] }
  | { kind: "conflict"; version: string | null; settings: Record<string, unknown> }
  | { kind: "confirm"; settings: string[] }
  | { kind: "message"; message: string };

export function writeRefusal(error: unknown): WriteRefusal {
  if (!(error instanceof ApiFailure)) {
    return { kind: "message", message: error instanceof Error ? error.message : String(error) };
  }
  const details = error.details ?? {};
  if (error.code === "settings_conflict" && typeof details.settings === "object") {
    return {
      kind: "conflict",
      version: typeof details.version === "string" ? details.version : null,
      settings: (details.settings ?? {}) as Record<string, unknown>,
    };
  }
  if (error.code === "confirmation_required" && Array.isArray(details.settings)) {
    return { kind: "confirm", settings: details.settings.map(String) };
  }
  if (Array.isArray(details.problems) && details.problems.length > 0) {
    return {
      kind: "problems",
      message: error.message,
      problems: (details.problems as FieldProblem[]).map((p) => ({
        ...(typeof p.field === "string" ? { field: p.field } : {}),
        message: String(p.message),
      })),
    };
  }
  if (error.code === "not_editable" && typeof details.setting === "string") {
    return {
      kind: "problems",
      message: error.message,
      problems: [{ field: details.setting, message: error.message }],
    };
  }
  if (error.code === "node_in_use" && typeof details.node === "string") {
    return {
      kind: "problems",
      message: error.message,
      problems: [{ field: `nodes.${details.node}`, message: nodeInUse(details) }],
    };
  }
  if (error.code === "invalid_file") {
    return {
      kind: "message",
      message: `${error.message} Fix the file by hand first; the board reads it again by itself.`,
    };
  }
  return { kind: "message", message: error.message };
}

function nodeInUse(details: Record<string, unknown>): string {
  const runs = Array.isArray(details.runs) ? details.runs.length : 0;
  const projects = Array.isArray(details.projects) ? details.projects.map(String) : [];
  const reasons = [
    runs > 0 ? `${runs} unfinished run${runs === 1 ? "" : "s"}` : null,
    projects.length > 0
      ? `used in the settings of ${projects.join(", ")} (change those projects first)`
      : null,
  ].filter((r) => r !== null);
  return `Can't be removed: ${reasons.join("; ") || "in use"}.`;
}

/**
 * What an elevated setting allows, as its confirmation says (§12.5).
 *
 * @param value The setting's value as edited.
 * @param approvedBy The projects that pre-approve a permission set.
 */
export function confirmationText(
  setting: string,
  value?: unknown,
  approvedBy: readonly string[] = [],
): string {
  if (setting === "permissions.approved") return approvedConfirmation(value);
  if (setting.startsWith("permissions.")) {
    return setConfirmation(setting.slice("permissions.".length), value, approvedBy);
  }
  if (setting === "allow_public_bind") {
    return "allow_public_bind: a public bind exposes the engine beyond the private network.";
  }
  const profile = /^agents\.([^.]+)\.sandbox$/.exec(setting)?.[1];
  if (profile !== undefined) {
    return `The sandbox of profile ${profile} changes: a profile without a sandbox runs its agents with the node user's full access.`;
  }
  return `${setting} is an elevated setting.`;
}

/** The notice of a setting written but not yet in use (§12.5). */
export function restartText(pending: RestartPending): string {
  return `Restart the engine to use the new ${pending.setting}.`;
}

/** How to restart the engine, as the notice says (§4.5). */
export const RESTART_HOW =
  "On its node, end the board-engine terminal and run board engine start, or restart the startup entry board engine install wrote. The views don't restart the engine.";
