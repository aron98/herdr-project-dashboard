/**
 * Helpers of the settings writes (§12.5, §13.3): the file's version, the
 * merge patch with profiles and nodes replaced as a whole, a unified diff
 * for `dry_run`, and the checks shared by `config.toml` and `project.toml`.
 */
import { createHash } from "node:crypto";
import {
  elevatedChanges,
  type GlobalConfig,
  isTable,
  notEditable,
  type ProjectConfig,
  SELF_NODE,
  type SettingsFile,
} from "@herdr-board/core";
import { ApiError, badRequest } from "../api/errors.ts";
import type { StoreProblem } from "../store/load.ts";
import { StoreConflictError, StoreValidationError, type WriteProblem } from "../store/store.ts";

/**
 * JSON merge patch (RFC 7396): objects merge field by field, `null` removes
 * a field, anything else replaces it.
 */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isTable(patch)) return patch;
  const result: Record<string, unknown> = isTable(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else {
      // An own property, even for `__proto__`, so a body can't change a prototype.
      Object.defineProperty(result, key, {
        value: mergePatch(result[key], value),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return result;
}

/** A file's version (§12.5): a hash of its bytes; `null` when there is no file. */
export function settingsVersion(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The body of `PATCH /v1/settings` and `PATCH /v1/projects/:slug` (§13.3). */
export interface SettingsWriteRequest {
  patch: Record<string, unknown>;
  /** The version the edit is based on; `undefined` when not given (projects only). */
  version: string | null | undefined;
  /** The elevated settings the person confirmed, by dotted path. */
  confirm: string[];
  dryRun: boolean;
}

/**
 * Reads a settings write's body. `bare` allows a body that is only a merge
 * patch, without `patch` (the CLI's, for projects), taken with no version.
 */
export function readSettingsRequest(
  body: Record<string, unknown>,
  bare: boolean,
): SettingsWriteRequest {
  if (!("patch" in body)) {
    if (bare) return { patch: body, version: undefined, confirm: [], dryRun: false };
    throw badRequest("invalid_request", "the body needs a patch and the version it is based on", {
      problems: [{ field: "patch", message: "required: a JSON merge patch of the settings" }],
    });
  }
  const problems: { field: string; message: string }[] = [];
  const { patch, version, confirm, dry_run: dryRun } = body;
  if (!isTable(patch)) problems.push({ field: "patch", message: "must be an object" });
  if (version !== undefined && version !== null && typeof version !== "string") {
    problems.push({ field: "version", message: "must be a version string or null" });
  }
  if (!bare && version === undefined) {
    problems.push({ field: "version", message: "required: the version the edit is based on" });
  }
  if (
    confirm !== undefined &&
    !(Array.isArray(confirm) && confirm.every((c) => typeof c === "string"))
  ) {
    problems.push({ field: "confirm", message: "must be a list of settings" });
  }
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    problems.push({ field: "dry_run", message: "must be true or false" });
  }
  const unknown = Object.keys(body).filter(
    (k) => !["patch", "version", "confirm", "dry_run"].includes(k),
  );
  for (const key of unknown) problems.push({ field: key, message: "unknown field" });
  if (problems.length > 0) {
    throw badRequest("invalid_request", "the request is invalid", { problems });
  }
  return {
    patch: patch as Record<string, unknown>,
    version: version as string | null | undefined,
    confirm: (confirm as string[] | undefined) ?? [],
    dryRun: dryRun === true,
  };
}

/**
 * The settings after a merge patch (RFC 7396), in which a profile
 * (`agents.<name>`), and in `config.toml` a node (`nodes.<name>`), given as
 * an object replaces that table as a whole (§12.2, §13.3).
 */
export function applySettingsPatch(
  file: SettingsFile,
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next = mergePatch(current, patch) as Record<string, unknown>;
  const whole = file === "global" ? ["agents", "nodes"] : ["agents"];
  for (const section of whole) {
    const given = patch[section];
    if (!isTable(given)) continue;
    const table = next[section];
    if (!isTable(table)) continue;
    for (const [name, value] of Object.entries(given)) {
      if (isTable(value)) {
        Object.defineProperty(table, name, {
          value: mergePatch({}, value),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }
  return next;
}

/** What {@link validSettings} needs of a schema: zod's `safeParse`. */
interface SettingsSchema<T> {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
}

/** Throws a 400 `invalid_settings` with the problems of `value` against `schema`. */
export function validSettings<T>(schema: SettingsSchema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new StoreValidationError(
    "invalid_settings",
    "the settings are invalid",
    parsed.error.issues.map((issue) => ({
      ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
      message: issue.message,
    })),
  );
}

/** Refuses a change to a setting that stays in files (§12.5): 400 `not_editable`. */
export function checkEditable(
  file: SettingsFile,
  current: Record<string, unknown>,
  next: Record<string, unknown>,
): void {
  for (const setting of notEditable(file)) {
    if (JSON.stringify(current[setting]) === JSON.stringify(next[setting])) continue;
    throw new ApiError(
      400,
      "not_editable",
      `${setting} stays in the file: change it there by hand (spec §12.5)`,
      { setting },
    );
  }
}

/**
 * Refuses a change to an elevated setting that `confirm` doesn't name
 * (§12.5): 409 `confirmation_required` with the settings to confirm.
 */
export function checkConfirmed(
  file: SettingsFile,
  current: Pick<GlobalConfig, "agents" | "allow_public_bind"> & Pick<ProjectConfig, "sync">,
  next: Pick<GlobalConfig, "agents" | "allow_public_bind"> & Pick<ProjectConfig, "sync">,
  confirm: readonly string[],
  lower?: GlobalConfig["agents"],
): void {
  const missing = elevatedChanges(file, current, next, lower).filter((s) => !confirm.includes(s));
  if (missing.length === 0) return;
  throw new StoreConflictError(
    "confirmation_required",
    `confirm the change of ${missing.join(", ")}: send them in confirm`,
    { settings: missing },
  );
}

/** A unified diff of two texts, three lines of context, for `dry_run` (§13.3). */
export function unifiedDiff(before: string, after: string, name: string): string {
  if (before === after) return "";
  const a = splitLines(before);
  const b = splitLines(after);
  // Longest common subsequence, from the end.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const row = lcs[i] as number[];
      row[j] =
        a[i] === b[j]
          ? ((lcs[i + 1] as number[])[j + 1] as number) + 1
          : Math.max((lcs[i + 1] as number[])[j] as number, row[j + 1] as number);
    }
  }
  type Op = { kind: " " | "-" | "+"; line: string; ai: number; bi: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ kind: " ", line: a[i] as string, ai: i++, bi: j++ });
    } else if (
      i < a.length &&
      (j >= b.length ||
        ((lcs[i + 1] as number[])[j] as number) >= ((lcs[i] as number[])[j + 1] as number))
    ) {
      ops.push({ kind: "-", line: a[i] as string, ai: i++, bi: j });
    } else {
      ops.push({ kind: "+", line: b[j] as string, ai: i, bi: j++ });
    }
  }
  const context = 3;
  const lines = [`--- a/${name}`, `+++ b/${name}`];
  let k = 0;
  while (k < ops.length) {
    if ((ops[k] as Op).kind === " ") {
      k++;
      continue;
    }
    let start = Math.max(0, k - context);
    let end = k;
    // Extend the hunk while changes are within twice the context of each other.
    for (;;) {
      while (end < ops.length && (ops[end] as Op).kind !== " ") end++;
      let next = end;
      while (next < ops.length && (ops[next] as Op).kind === " ") next++;
      if (next < ops.length && next - end <= 2 * context) end = next;
      else break;
    }
    const stop = Math.min(ops.length, end + context);
    if (start < 0) start = 0;
    const hunk = ops.slice(start, stop);
    const first = hunk[0] as Op;
    const aCount = hunk.filter((o) => o.kind !== "+").length;
    const bCount = hunk.filter((o) => o.kind !== "-").length;
    lines.push(
      `@@ -${aCount === 0 ? first.ai : first.ai + 1},${aCount} +${bCount === 0 ? first.bi : first.bi + 1},${bCount} @@`,
    );
    for (const o of hunk) lines.push(`${o.kind}${o.line}`);
    k = stop;
  }
  return `${lines.join("\n")}\n`;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Warnings, not errors, for the nodes a project patch names in
 * `default_node` or `[nodes.<name>]` that `config.toml` doesn't declare:
 * the write stands (load accepts it too), but no run can be placed there
 * until the node is declared.
 */
export function undeclaredNodeWarnings(
  global: GlobalConfig | undefined,
  patch: Record<string, unknown>,
  next: ProjectConfig,
): WriteProblem[] {
  const declared = new Set([SELF_NODE, ...Object.keys(global?.nodes ?? {})]);
  const warn = (field: string, node: string): WriteProblem => ({
    field,
    message: `node ${node} isn't declared in config.toml; no run is placed on it until [nodes.${node}] is added there`,
  });
  const warnings: WriteProblem[] = [];
  if (typeof patch.default_node === "string" && !declared.has(patch.default_node)) {
    warnings.push(warn("default_node", patch.default_node));
  }
  if (isTable(patch.nodes)) {
    for (const node of Object.keys(patch.nodes)) {
      if (next.nodes && Object.hasOwn(next.nodes, node) && !declared.has(node)) {
        warnings.push(warn(`nodes.${node}`, node));
      }
    }
  }
  return warnings;
}

/** The warning a write answers with when it wrote `file` afresh (§12.5). */
export function rewrittenWarning(file: string): WriteProblem {
  return {
    message: `${file} was written afresh: the change couldn't be placed in the file as it was written, so its comments and layout are gone (the earlier text is in the data folder's history)`,
  };
}

/**
 * The entries of the projects' `[nodes.<name>]` for a node `config.toml`
 * doesn't declare (§12.5): removed from it by hand, or never added. They
 * are unused, and `/v1/health` lists them among the project's problems
 * until they are removed or the node is declared again.
 */
export function unusedNodeProblems(
  global: GlobalConfig | undefined,
  projects: readonly { slug: string; nodes?: Record<string, unknown> | undefined }[],
  path: (slug: string) => string,
): StoreProblem[] {
  const declared = new Set([SELF_NODE, ...Object.keys(global?.nodes ?? {})]);
  const problems: StoreProblem[] = [];
  for (const project of projects) {
    for (const node of Object.keys(project.nodes ?? {})) {
      if (declared.has(node)) continue;
      problems.push({
        path: path(project.slug),
        field: `nodes.${node}`,
        message: `node ${node} isn't in config.toml, so this entry is unused; remove it from the project's settings, or add [nodes.${node}] to config.toml again`,
      });
    }
  }
  return problems;
}

/** The problems in `after` that aren't in `before`: what a change introduces. */
export function newProblems(
  before: readonly WriteProblem[],
  after: readonly WriteProblem[],
): WriteProblem[] {
  const key = (p: WriteProblem) => `${p.field ?? ""}\u0000${p.message}`;
  const seen = new Set(before.map(key));
  return after.filter((p) => !seen.has(key(p)));
}
