/**
 * Editing settings from the views (§12.5): every setting of `config.toml`
 * and `project.toml` with its type, default and how a change takes effect;
 * the effective values and where each comes from; what a change changes;
 * and which changes need confirmation.
 */
export * from "./edit.ts";
export * from "./layout.ts";

import { BUILTIN_AGENT_PROFILES } from "../agents/profiles.ts";
import { isTable } from "../files/toml-edit.ts";
import {
  ACCOUNT_KINDS,
  CLEANUP_TERMINALS,
  CONFIG_DEFAULTS,
  DEFAULT_ACCOUNT_LIMITS,
  DEFAULT_INBOX_WEIGHTS,
  type GlobalConfig,
  HARNESSES,
  HUMAN_REVIEW_POLICIES,
  INBOX_KINDS,
  INTEGRATE_MODES,
  MERGE_METHODS,
  MODEL_FAMILY_POLICIES,
  NODE_ROLES,
  type ProjectConfig,
  SANDBOXES,
  SELF_NODE,
  SYNC_DEFAULTS,
  SYNC_DIRECTIONS,
  SYNC_FORGES,
  SYNC_STATUS_MODES,
  TASK_DELIVERIES,
  TIERS,
} from "../model/index.ts";
import { SETTING_TEXTS } from "./texts.ts";

/** Which file a setting lives in. */
export type SettingsFile = "global" | "project";

/** How a change of a setting takes effect (§12.5). */
export type TakesEffect = "now" | "new_runs" | "node_check" | "restart" | "never";

/** One entry of `GET /v1/settings/schema` (§13.3). */
export interface SettingInfo {
  /** Its dotted path; `<name>` stands for a node, profile, account or (in `tiers`) provider. */
  setting: string;
  /** Its plain name, as the views show it (`texts.ts`); an engine from before the names has none. */
  name?: string;
  /** What it does and when to change it, as the views show it. */
  help?: string;
  file: SettingsFile | "both";
  type: string;
  values?: readonly string[];
  default: unknown;
  takes_effect: TakesEffect;
  editable: boolean;
  /** Why it stays in files (§12.5). */
  why_not?: string;
  elevated: boolean;
}

const WHY_PATHS =
  "a path the engine's data or the tickets' worktrees are under; changing it would leave them behind (board engine move moves a whole setup)";
const WHY_ADDRESS =
  "the address and certificate the views reach the engine with: a wrong value would lock the views out; it needs a restart, and the key file holds a secret";
const WHY_KEY =
  "the slug is the project's folder name and the key prefix begins every ticket's key and file name; changing either would orphan the tickets";

function entry(
  setting: string,
  file: SettingInfo["file"],
  type: string,
  defaultValue: unknown,
  takesEffect: TakesEffect,
  extra: Partial<Pick<SettingInfo, "values" | "why_not" | "elevated">> = {},
): SettingInfo {
  return {
    setting,
    ...SETTING_TEXTS[setting],
    file,
    type,
    ...(extra.values ? { values: extra.values } : {}),
    default: defaultValue,
    takes_effect: takesEffect,
    editable: extra.why_not === undefined,
    ...(extra.why_not !== undefined ? { why_not: extra.why_not } : {}),
    elevated: extra.elevated ?? false,
  };
}

/** Every setting of §12.1 and §12.2. */
export const SETTINGS: readonly SettingInfo[] = [
  entry("data_dir", "global", "path", CONFIG_DEFAULTS.data_dir, "restart", { why_not: WHY_PATHS }),
  entry("bind", "global", "string", CONFIG_DEFAULTS.bind, "restart", { why_not: WHY_ADDRESS }),
  entry("allow_public_bind", "global", "boolean", false, "restart", { elevated: true }),
  entry("tls_cert", "global", "path", "", "restart", { why_not: WHY_ADDRESS }),
  entry("tls_key", "global", "path", "", "restart", { why_not: WHY_ADDRESS }),
  entry("public_url", "global", "url", null, "new_runs"),
  entry("web_url", "global", "url", null, "restart", { why_not: WHY_ADDRESS }),
  entry("default_node", "both", "node", CONFIG_DEFAULTS.default_node, "now"),
  entry("max_agents", "both", "integer", CONFIG_DEFAULTS.max_agents, "now"),
  entry("max_reviewers", "both", "integer", CONFIG_DEFAULTS.max_reviewers, "now"),
  entry("chat.idle_timeout", "global", "duration", CONFIG_DEFAULTS.chat.idle_timeout, "now"),
  entry("chat.keep", "global", "duration", CONFIG_DEFAULTS.chat.keep, "now"),
  entry("commit_interval", "global", "duration", CONFIG_DEFAULTS.commit_interval, "now"),
  entry("worktree_root", "global", "path", CONFIG_DEFAULTS.worktree_root, "restart", {
    why_not: WHY_PATHS,
  }),
  entry("stop_grace", "both", "duration", CONFIG_DEFAULTS.stop_grace, "now"),
  entry("due_warning", "both", "duration", CONFIG_DEFAULTS.due_warning, "now"),
  entry("max_discovered_per_run", "both", "integer", CONFIG_DEFAULTS.max_discovered_per_run, "now"),
  entry("review.human", "both", "enum", CONFIG_DEFAULTS.review.human, "now", {
    values: HUMAN_REVIEW_POLICIES,
  }),
  entry("review.max_rounds", "both", "integer", CONFIG_DEFAULTS.review.max_rounds, "now"),
  entry("review.model_family", "both", "enum", "any", "now", { values: MODEL_FAMILY_POLICIES }),
  entry("agents.<name>", "both", "profile", null, "new_runs"),
  entry("agents.<name>.argv", "both", "string[]", null, "new_runs"),
  entry("agents.<name>.task", "both", "enum", null, "new_runs", { values: TASK_DELIVERIES }),
  entry("agents.<name>.sandbox", "both", "enum", "none", "new_runs", {
    values: SANDBOXES,
    elevated: true,
  }),
  entry("agents.<name>.prompt", "both", "prompt", null, "new_runs"),
  entry("agents.<name>.requires", "both", "string[]", [], "new_runs"),
  entry("agents.<name>.model", "both", "string", null, "new_runs"),
  entry("agents.<name>.effort", "both", "string", null, "new_runs"),
  entry("nodes.<name>", "global", "node", null, "node_check"),
  entry("nodes.<name>.roles", "global", "enum[]", null, "node_check", { values: NODE_ROLES }),
  entry("nodes.<name>.runtime", "global", "string", null, "node_check"),
  entry("nodes.<name>.max_agents", "global", "integer", null, "now"),
  entry("nodes.<name>.capabilities", "global", "string[]", [], "now"),
  entry("nodes.<name>.engine_url", "global", "url", null, "new_runs"),
  entry("nodes.<name>.git_author", "global", "string", null, "new_runs"),
  // The account pool and the tiers (§7.11).
  entry("accounts.<name>", "global", "account", null, "new_runs"),
  entry("accounts.<name>.provider", "global", "string", null, "new_runs"),
  entry("accounts.<name>.kind", "global", "enum", null, "new_runs", { values: ACCOUNT_KINDS }),
  entry("accounts.<name>.harness", "global", "enum", null, "new_runs", { values: HARNESSES }),
  entry("accounts.<name>.family", "global", "string", null, "new_runs"),
  entry("accounts.<name>.models", "global", "string[]", null, "new_runs"),
  entry("accounts.<name>.limits", "global", "string[]", DEFAULT_ACCOUNT_LIMITS, "new_runs"),
  entry("accounts.<name>.use_extra_usage", "global", "boolean", false, "new_runs"),
  entry("accounts.<name>.env", "global", "env", null, "new_runs"),
  entry("pool.order", "global", "string[]", null, "new_runs"),
  ...TIERS.flatMap((tier) => [
    entry(`tiers.${tier}.<name>.model`, "global", "string", null, "new_runs"),
    entry(`tiers.${tier}.<name>.effort`, "global", "string", null, "new_runs"),
  ]),
  // The board's GitHub App (§8.6).
  entry("github.app_id", "global", "integer", null, "now"),
  entry("github.private_key_file", "global", "path", null, "now"),
  entry("github.person_token_file", "global", "path", null, "now"),
  entry("github.poll_interval", "global", "duration", CONFIG_DEFAULTS.github.poll_interval, "now"),
  ...INBOX_KINDS.map((kind) =>
    entry(`inbox.weights.${kind}`, "global", "number", DEFAULT_INBOX_WEIGHTS[kind], "now"),
  ),
  entry("slug", "project", "id", null, "never", { why_not: WHY_KEY }),
  entry("name", "project", "string", null, "now"),
  entry("key_prefix", "project", "string", null, "never", { why_not: WHY_KEY }),
  entry("repo", "project", "string", null, "new_runs"),
  entry("base_branch", "project", "string", null, "new_runs"),
  entry("keep_worktrees", "project", "duration", CONFIG_DEFAULTS.keep_worktrees, "now"),
  entry("nodes.<name>.clone", "project", "path", null, "new_runs"),
  entry("integrate.mode", "project", "enum", CONFIG_DEFAULTS.integrate.mode, "now", {
    values: INTEGRATE_MODES,
  }),
  entry(
    "integrate.merge_method",
    "project",
    "enum",
    CONFIG_DEFAULTS.integrate.merge_method,
    "now",
    { values: MERGE_METHODS },
  ),
  entry(
    "integrate.max_fix_runs",
    "project",
    "integer",
    CONFIG_DEFAULTS.integrate.max_fix_runs,
    "now",
  ),
  entry("integrate.push_base", "project", "boolean", CONFIG_DEFAULTS.integrate.push_base, "now"),
  entry("cleanup.terminals", "project", "enum", CONFIG_DEFAULTS.cleanup.terminals, "now", {
    values: CLEANUP_TERMINALS,
  }),
  entry("placement.requires", "project", "string[]", [], "now"),
  // The issue sync (§14): "now" is the project's next sync. Adding [sync]
  // links the project; it, and a login added to people, are elevated.
  entry("sync.forge", "project", "enum", SYNC_DEFAULTS.forge, "now", { values: SYNC_FORGES }),
  entry("sync.repo", "project", "string", null, "now", { elevated: true }),
  entry("sync.direction", "project", "enum", SYNC_DEFAULTS.direction, "now", {
    values: SYNC_DIRECTIONS,
  }),
  entry("sync.status", "project", "enum", SYNC_DEFAULTS.status, "now", {
    values: SYNC_STATUS_MODES,
  }),
  entry("sync.project", "project", "url", null, "now"),
  entry("sync.people", "project", "string[]", [], "now", { elevated: true }),
  entry("sync.comments", "project", "boolean", SYNC_DEFAULTS.comments, "now"),
  entry("sync.export_closed", "project", "boolean", SYNC_DEFAULTS.export_closed, "now"),
  entry("permissions.<name>", "global", "permission_set", null, "new_runs", { elevated: true }),
  entry("permissions.<name>.description", "global", "string", null, "new_runs", { elevated: true }),
  entry("permissions.<name>.read", "global", "string[]", [], "new_runs", { elevated: true }),
  entry("permissions.<name>.write", "global", "string[]", [], "new_runs", { elevated: true }),
  entry("permissions.<name>.network", "global", "string[]", [], "new_runs", { elevated: true }),
  entry("permissions.<name>.skills", "global", "string[]", [], "new_runs", { elevated: true }),
  entry("permissions.<name>.secrets", "global", "string[]", [], "new_runs", { elevated: true }),
  entry("permissions.<name>.git_push", "global", "boolean", false, "new_runs", { elevated: true }),
  entry("permissions.<name>.requires", "global", "string[]", [], "new_runs", { elevated: true }),
  entry("permissions.approved", "project", "string[]", [], "new_runs", { elevated: true }),
];

/** The schema entry of a dotted path in a file, `<name>` matching any name. */
export function settingInfo(file: SettingsFile, path: string): SettingInfo | undefined {
  const parts = path.split(".");
  // A variable of an account's `env` is part of that setting.
  if (parts[0] === "accounts" && parts[2] === "env") parts.length = 3;
  return SETTINGS.find((info) => {
    if (info.file !== "both" && info.file !== file) return false;
    const pattern = info.setting.split(".");
    return (
      pattern.length === parts.length && pattern.every((p, i) => p === "<name>" || p === parts[i])
    );
  });
}

/** The settings that stay in files (§12.5), as dotted paths of a file. */
export function notEditable(file: SettingsFile): string[] {
  return SETTINGS.filter((s) => !s.editable && (s.file === file || s.file === "both")).map(
    (s) => s.setting,
  );
}

// ── Changes ───────────────────────────────────────────────────────────────────

/** One changed setting, as a write answers it (§13.3). */
export interface SettingChange {
  setting: string;
  from: unknown;
  to: unknown;
  takes_effect: TakesEffect;
}

/**
 * The settings that differ between two versions of a file, by dotted path.
 * A profile is one setting (it is replaced as a whole, §12.2); so is a node
 * of `config.toml` that is added or removed.
 */
export function settingChanges(
  file: SettingsFile,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): SettingChange[] {
  const changes: SettingChange[] = [];
  const walk = (path: string[], from: unknown, to: unknown) => {
    if (sameValue(from, to)) return;
    const atomic =
      (path.length === 2 && path[0] === "agents") ||
      (file === "global" && path.length === 2 && path[0] === "permissions") ||
      (file === "global" && path.length === 2 && path[0] === "nodes" && (!from || !to));
    if (!atomic && isTable(from ?? {}) && isTable(to ?? {}) && (isTable(from) || isTable(to))) {
      const a = (from ?? {}) as Record<string, unknown>;
      const b = (to ?? {}) as Record<string, unknown>;
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        walk([...path, key], a[key], b[key]);
      }
      return;
    }
    const setting = path.join(".");
    changes.push({
      setting,
      from: from ?? null,
      to: to ?? null,
      takes_effect: takesEffect(file, path, to),
    });
  };
  walk([], before, after);
  return changes;
}

function takesEffect(file: SettingsFile, path: string[], to: unknown): TakesEffect {
  if (file === "global" && path.length === 2 && path[0] === "nodes") {
    // A node added is checked at once; one removed just goes.
    return to === undefined ? "now" : "node_check";
  }
  return settingInfo(file, path.join("."))?.takes_effect ?? "now";
}

/** What {@link elevatedChanges} compares: the profiles, the public bind and the sets. */
export type ElevatedSettings = Pick<GlobalConfig, "agents" | "allow_public_bind"> &
  Pick<ProjectConfig, "sync"> & {
    /** `[permissions.<name>]` of `config.toml`, or a project's `[permissions]`. */
    permissions?: unknown;
  };

/**
 * The elevated settings a change touches (§12.5), as dotted paths:
 * `allow_public_bind`; `permissions.<name>` for each permission set added,
 * changed or removed (`default` included), and a project's
 * `permissions.approved`; and `agents.<name>.sandbox` for each profile whose
 * effective sandbox changes. A profile added at this file's level counts
 * when its sandbox is `none`; one removed counts when the profile that
 * then applies (the global or built-in one) has another sandbox.
 * `lower` are the profiles below this file (the global ones for a
 * project; none for `config.toml`, whose lower layer is the built-in one).
 */
export function elevatedChanges(
  file: SettingsFile,
  before: ElevatedSettings,
  after: ElevatedSettings,
  lower: GlobalConfig["agents"] = undefined,
): string[] {
  const elevated: string[] = [];
  if (file === "project" && after.sync) {
    // Linking may publish the tickets (a public repository), and every
    // login in people may change them from GitHub (§12.5, §14.1).
    if (!before.sync) elevated.push("sync.repo");
    const had = new Set((before.sync?.people ?? []).map((p) => p.toLowerCase()));
    const added = (after.sync.people ?? []).some((p) => !had.has(p.toLowerCase()));
    if (!before.sync || added) elevated.push("sync.people");
  }
  if (
    file === "global" &&
    (before.allow_public_bind ?? false) !== (after.allow_public_bind ?? false)
  ) {
    elevated.push("allow_public_bind");
  }
  const sets = (config: ElevatedSettings): Record<string, unknown> =>
    isTable(config.permissions) ? config.permissions : {};
  if (file === "global") {
    const a = sets(before);
    const b = sets(after);
    for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!sameValue(a[name], b[name])) elevated.push(`permissions.${name}`);
    }
  } else if (!sameValue(sets(before).approved ?? [], sets(after).approved ?? [])) {
    elevated.push("permissions.approved");
  }
  const below = (name: string) =>
    (file === "project" && lower && Object.hasOwn(lower, name) ? lower[name] : undefined) ??
    (Object.hasOwn(BUILTIN_AGENT_PROFILES, name) ? BUILTIN_AGENT_PROFILES[name] : undefined);
  const own = (config: Pick<GlobalConfig, "agents">, name: string) =>
    config.agents && Object.hasOwn(config.agents, name) ? config.agents[name] : undefined;
  const names = new Set([...Object.keys(before.agents ?? {}), ...Object.keys(after.agents ?? {})]);
  for (const name of names) {
    const was = own(before, name);
    const is = own(after, name);
    let changed: boolean;
    if (!was && is) changed = (is.sandbox ?? "none") === "none";
    else if (was && !is) {
      const then = below(name);
      changed = then !== undefined && (then.sandbox ?? "none") !== (was.sandbox ?? "none");
    } else changed = (was?.sandbox ?? "none") !== (is?.sandbox ?? "none");
    if (changed) elevated.push(`agents.${name}.sandbox`);
  }
  return elevated;
}

// ── Effective values ──────────────────────────────────────────────────────────

/** Where an effective value comes from (§12.5). */
export type SettingSource = "builtin" | "global" | "project";

export interface EffectiveSettings {
  /** The values in use, the built-in defaults filled in. */
  effective: Record<string, unknown>;
  /** Where each effective value comes from, by dotted path. */
  sources: Record<string, SettingSource>;
}

/** The built-in values of `config.toml`'s settings. */
function builtinGlobal(): Record<string, unknown> {
  return {
    data_dir: CONFIG_DEFAULTS.data_dir,
    bind: CONFIG_DEFAULTS.bind,
    allow_public_bind: false,
    tls_cert: "",
    tls_key: "",
    default_node: CONFIG_DEFAULTS.default_node,
    max_agents: CONFIG_DEFAULTS.max_agents,
    max_reviewers: CONFIG_DEFAULTS.max_reviewers,
    commit_interval: CONFIG_DEFAULTS.commit_interval,
    worktree_root: CONFIG_DEFAULTS.worktree_root,
    stop_grace: CONFIG_DEFAULTS.stop_grace,
    due_warning: CONFIG_DEFAULTS.due_warning,
    max_discovered_per_run: CONFIG_DEFAULTS.max_discovered_per_run,
    review: { ...CONFIG_DEFAULTS.review },
    chat: { ...CONFIG_DEFAULTS.chat },
    agents: structuredClone(BUILTIN_AGENT_PROFILES),
    nodes: { [SELF_NODE]: { roles: ["control", "worker"] } },
    inbox: { weights: { ...DEFAULT_INBOX_WEIGHTS } },
  };
}

/** Settings of `config.toml` a project inherits and may override (§12.2). */
const INHERITED = [
  "default_node",
  "max_agents",
  "max_reviewers",
  "stop_grace",
  "due_warning",
  "max_discovered_per_run",
  "review",
  "agents",
] as const;

/** The effective global settings: built-in defaults < `config.toml` (§12.1). */
export function effectiveGlobal(config: GlobalConfig): EffectiveSettings {
  const result: EffectiveSettings = { effective: {}, sources: {} };
  layer(result, builtinGlobal(), "builtin");
  layer(result, config as Record<string, unknown>, "global");
  return result;
}

/** A project's effective settings: built-in < `config.toml` < `project.toml` (§12.2). */
export function effectiveProject(global: GlobalConfig, project: ProjectConfig): EffectiveSettings {
  const builtin = builtinGlobal();
  const base: Record<string, unknown> = {
    keep_worktrees: CONFIG_DEFAULTS.keep_worktrees,
    integrate: { ...CONFIG_DEFAULTS.integrate },
    cleanup: { ...CONFIG_DEFAULTS.cleanup },
  };
  const inherited: Record<string, unknown> = {};
  for (const key of INHERITED) {
    base[key] = builtin[key];
    const value = (global as Record<string, unknown>)[key];
    if (value !== undefined) inherited[key] = value;
  }
  const result: EffectiveSettings = { effective: {}, sources: {} };
  layer(result, base, "builtin");
  layer(result, inherited, "global");
  layer(result, project as Record<string, unknown>, "project");
  return result;
}

/**
 * Puts `values` over what `result` holds: tables merge key by key, except
 * that a profile replaces the one below as a whole (§12.2) and declared
 * nodes replace the default single node.
 */
function layer(
  result: EffectiveSettings,
  values: Record<string, unknown>,
  source: SettingSource,
): void {
  const put = (target: Record<string, unknown>, path: string[], key: string, value: unknown) => {
    const here = [...path, key];
    const whole =
      (here.length === 2 && here[0] === "agents") ||
      (here.length === 1 && here[0] === "nodes" && source === "global") ||
      !isTable(value);
    if (whole) {
      target[key] = structuredClone(value);
      // A table replaced as a whole drops the sources of what was under it.
      const prefix = `${here.join(".")}.`;
      for (const p of Object.keys(result.sources))
        if (p.startsWith(prefix)) delete result.sources[p];
      if (isTable(value) && !(here.length === 2 && here[0] === "agents")) {
        for (const leaf of leaves(value, here)) result.sources[leaf] = source;
      } else result.sources[here.join(".")] = source;
      return;
    }
    const existing = target[key];
    const table: Record<string, unknown> = isTable(existing) ? existing : {};
    target[key] = table;
    for (const [k, v] of Object.entries(value)) if (v !== undefined) put(table, here, k, v);
  };
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) put(result.effective, [], key, value);
  }
}

/** The dotted paths of a table's values, profiles counted as one. */
function leaves(value: Record<string, unknown>, path: string[]): string[] {
  const found: string[] = [];
  for (const [key, v] of Object.entries(value)) {
    const here = [...path, key];
    if (isTable(v) && !(here.length === 2 && here[0] === "agents")) {
      found.push(...leaves(v, here));
    } else found.push(here.join("."));
  }
  return found;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isTable(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => [k, sorted(value[k])]),
  );
}
