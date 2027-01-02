/**
 * The settings editors of the views (§12.5), without a view: edits kept
 * against the values they started from, the merge patch they make, the
 * conflicts with a change made elsewhere, and the engine's problems by
 * field. The web board's settings pages and the mods share them.
 *
 * An edit is kept per *unit*: a setting's dotted path, except that a
 * profile (`agents.<name>`), and in `config.toml` a node (`nodes.<name>`),
 * is one unit, since a write replaces it as a whole (§12.2, §13.3). A
 * permission set (`permissions.<name>` of `config.toml`) is one unit too,
 * as it is confirmed as one (§12.5); its patch clears each field taken out. An
 * account (`accounts.<name>`) and a tier's entry for a provider
 * (`tiers.<tier>.<provider>`, §7.11) are units too, so one is added and
 * removed as one; a write merges them, so their patch names each part removed.
 * `[pool]` and `[github]` are one each too, so they go with the last setting in them.
 *
 * It imports nothing at run time, so the web board's bundle takes it
 * without the schemas (`@herdr-board/core/settings-editor`).
 */
import type { SettingsFile } from "./index.ts";

/** Whether a value is a table (a plain object), as settings hold them. */
export function isSettingsTable(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isTable = isSettingsTable;

/** One unit's edit: the value it started from and the value now; `undefined` removes it. */
export interface SettingEdit {
  base: unknown;
  value: unknown;
}

/** The edits of one file, by unit. */
export type SettingEdits = Readonly<Record<string, SettingEdit>>;

/** The unit a setting's dotted path is edited as. */
export function editUnit(file: SettingsFile, path: string): string {
  const parts = path.split(".");
  const named = file === "global" ? ["agents", "nodes", "permissions"] : ["agents"];
  if (parts.length >= 2 && named.includes(parts[0] as string)) {
    return `${parts[0]}.${parts[1]}`;
  }
  if (file === "global" && parts[0] === "accounts" && parts.length >= 2) {
    return parts.slice(0, 2).join(".");
  }
  if (file === "global" && WHOLE.includes(parts[0] as string)) return parts[0] as string;
  if (file === "global" && parts[0] === "tiers" && parts.length >= 3) {
    return parts.slice(0, 3).join(".");
  }
  return path;
}

/** The tables of `config.toml` that are one unit each. */
const WHOLE = ["pool", "github"];

/** Whether a write merges a unit's table rather than replacing it (§13.3). */
function isMerged(unit: string): boolean {
  return WHOLE.includes(unit) || unit.startsWith("accounts.") || unit.startsWith("tiers.");
}

/** The merge patch (RFC 7396) that turns `from` into `to`: `null` for each part removed. */
function mergePatchOf(from: unknown, to: unknown): unknown {
  if (to === undefined) return null;
  if (!isTable(from) || !isTable(to)) return to;
  const patch: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (!sameSetting(from[key], to[key])) patch[key] = mergePatchOf(from[key], to[key]);
  }
  return patch;
}

/** The value at a dotted path; `undefined` when it isn't set. */
export function valueAt(settings: unknown, path: string): unknown {
  let here: unknown = settings;
  for (const part of path.split(".")) {
    if (!isTable(here) || !Object.hasOwn(here, part)) return undefined;
    here = here[part];
  }
  return here;
}

/** `table` with `value` at `path` (a copy; `undefined` removes it). */
export function withValueAt(table: unknown, path: string, value: unknown): unknown {
  const [first, ...rest] = path.split(".") as [string, ...string[]];
  const copy: Record<string, unknown> = isTable(table) ? { ...table } : {};
  const next = rest.length === 0 ? value : withValueAt(copy[first], rest.join("."), value);
  if (next === undefined || (rest.length > 0 && isTable(next) && Object.keys(next).length === 0)) {
    delete copy[first];
  } else {
    Object.defineProperty(copy, first, {
      value: next,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** The value a setting shows: the edit's, or the file's when it isn't edited. */
export function editedValue(
  file: SettingsFile,
  settings: unknown,
  edits: SettingEdits,
  path: string,
): unknown {
  const unit = editUnit(file, path);
  const edit = Object.hasOwn(edits, unit) ? edits[unit] : undefined;
  if (edit === undefined) return valueAt(settings, path);
  if (unit === path) return edit.value;
  return valueAt(edit.value, path.slice(unit.length + 1));
}

/**
 * `edits` with the setting at `path` set to `value` (`undefined` removes
 * it). An edit that brings a unit back to where it started is dropped.
 * `start` is the unit's value an edit of a part starts from when the file
 * doesn't set it, such as the built-in profile a global one overrides.
 *
 * In such a copy, a part removed takes `start`'s value again: a view shows
 * an empty field of a unit the file doesn't set as the value it inherits,
 * so clearing it goes back to that value rather than leaving it out of the
 * copy. A copy back at `start` is dropped: saving it would write a table
 * identical to the one it inherits, which would then stop later changes of
 * that table reaching this file, without notice.
 */
export function setEdit(
  file: SettingsFile,
  settings: unknown,
  edits: SettingEdits,
  path: string,
  value: unknown,
  start?: unknown,
): SettingEdits {
  const unit = editUnit(file, path);
  const existing = Object.hasOwn(edits, unit) ? edits[unit] : undefined;
  const base = existing ? existing.base : valueAt(settings, unit);
  const inherited = base === undefined && unit !== path && start !== undefined;
  let next: unknown;
  if (unit === path) next = value;
  else {
    const part = path.slice(unit.length + 1);
    const from = existing ? existing.value : (base ?? structuredClone(start));
    const wanted = value === undefined && inherited ? structuredClone(valueAt(start, part)) : value;
    next = withValueAt(from ?? {}, part, wanted);
  }
  // A tier's entry with nothing left in it is no entry: its model is required.
  // `[pool]` or `[github]` with nothing left in it goes too.
  const goesEmpty = WHOLE.includes(unit) || unit.startsWith("tiers.");
  if (goesEmpty && isTable(next) && Object.keys(next).length === 0) next = undefined;
  const result = { ...edits };
  if (sameSetting(base, next) || (inherited && sameSetting(start, next))) delete result[unit];
  else result[unit] = { base, value: next };
  return result;
}

/** The units whose value differs from where they started. */
export function editedUnits(edits: SettingEdits): string[] {
  return Object.keys(edits).filter((unit) => !sameSetting(edits[unit]?.base, edits[unit]?.value));
}

/** The JSON merge patch (RFC 7396) of the edits, as `PATCH /v1/settings` takes it (§13.3). */
export function editsPatch(edits: SettingEdits): Record<string, unknown> {
  let patch: Record<string, unknown> = {};
  for (const unit of editedUnits(edits)) {
    const { base, value: edited } = edits[unit] as SettingEdit;
    let value = edited;
    if (/^permissions\.[^.]+$/.test(unit) && isTable(base) && isTable(edited)) {
      // A set merges field by field: a field taken out is null.
      const cleared = Object.keys(base).filter((key) => edited[key] === undefined);
      value = { ...edited, ...Object.fromEntries(cleared.map((key) => [key, null])) };
    }
    const part = isMerged(unit) ? mergePatchOf(base, value) : value === undefined ? null : value;
    patch = withValueAt(patch, unit, part) as Record<string, unknown>;
  }
  return patch;
}

/** A setting being edited that changed underneath (§12.5). */
export interface SettingConflict {
  setting: string;
  /** What the file says now. */
  theirs: unknown;
  /** What the edit says. */
  mine: unknown;
}

/** The edits whose unit the file changed since they started (`settings` being the file's now). */
export function settingConflicts(edits: SettingEdits, settings: unknown): SettingConflict[] {
  return editedUnits(edits)
    .filter((unit) => !sameSetting(edits[unit]?.base, valueAt(settings, unit)))
    .map((unit) => ({ setting: unit, theirs: valueAt(settings, unit), mine: edits[unit]?.value }));
}

/** Keep mine: the conflicting edits start again from what the file says now. */
export function keepMine(edits: SettingEdits, settings: unknown): SettingEdits {
  const result = { ...edits };
  for (const { setting } of settingConflicts(edits, settings)) {
    const edit = result[setting] as SettingEdit;
    result[setting] = { base: valueAt(settings, setting), value: edit.value };
  }
  return result;
}

/** Take theirs: the conflicting edits are dropped. */
export function takeTheirs(edits: SettingEdits, settings: unknown): SettingEdits {
  const result = { ...edits };
  for (const { setting } of settingConflicts(edits, settings)) delete result[setting];
  return result;
}

/** A problem the engine names a setting with (`details.problems` of a 400, §13.3). */
export interface FieldProblem {
  field?: string;
  message: string;
}

/** The problems of a setting: those naming it, or a part of it. */
export function problemsOf(problems: readonly FieldProblem[], path: string): string[] {
  return problems
    .filter((p) => p.field === path || (p.field?.startsWith(`${path}.`) ?? false))
    .map((p) =>
      p.field === path || p.field === undefined
        ? p.message
        : `${p.field.slice(path.length + 1)}: ${p.message}`,
    );
}

/**
 * What a form's text means for a setting of `type` (a schema entry's,
 * §13.3): `undefined` for an empty field (the setting isn't set), numbers
 * for numbers, a list for one item per line, a table for an `env`'s
 * `NAME=value` lines. Text that isn't of the type is
 * sent as it is, so the engine's own reason is what the view shows.
 */
export function inputValue(type: string, text: string): unknown {
  if (type.endsWith("[]")) {
    const items = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    return items.length === 0 ? undefined : items;
  }
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (type === "env") return envTable(trimmed) ?? trimmed;
  if (type === "integer" || type === "number") {
    return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : trimmed;
  }
  if (type === "boolean") return trimmed === "true" ? true : trimmed === "false" ? false : trimmed;
  return text;
}

/** The variables of `NAME=value` lines; `undefined` when a line isn't one. */
function envTable(text: string): Record<string, string> | undefined {
  const entries: [string, string][] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const at = line.indexOf("=");
    if (at < 1) return undefined;
    entries.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  return Object.fromEntries(entries);
}

/** A setting's value as a form's text: the inverse of {@link inputValue}. */
export function inputText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.map((item) => String(item)).join("\n");
  if (isTable(value) && Object.values(value).every((v) => typeof v === "string")) {
    return Object.entries(value)
      .map(([name, v]) => `${name}=${v}`)
      .join("\n");
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** A setting's value in words, for diffs and conflicts. */
export function settingText(value: unknown): string {
  if (value === undefined || value === null) return "not set";
  if (typeof value === "string") return value === "" ? '""' : value;
  if (Array.isArray(value)) return value.length === 0 ? "[]" : value.map(settingText).join(", ");
  if (isTable(value)) {
    return Object.entries(value)
      .map(([key, v]) => `${key} = ${isTable(v) ? `{ ${settingText(v)} }` : settingText(v)}`)
      .join("; ");
  }
  return String(value);
}

/** How a change takes effect (`takes_effect`, §12.5), in words. */
export const TAKES_EFFECT_TEXT: Readonly<Record<string, string>> = {
  now: "Takes effect at once.",
  new_runs: "For runs that start after the change; runs under way keep what they started with.",
  node_check: "The node is checked at once; no run starts on it until the check has answered.",
  restart: "At the next start of the engine.",
  never: "Can't change.",
};

/** Whether two settings' values are the same (tables compared key by key). */
export function sameSetting(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isTable(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => [k, canonical(value[k])]),
  );
}
