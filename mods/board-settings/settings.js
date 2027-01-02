// @ts-check
/**
 * The settings view (§3.1, Settings view; §12.5) without the app: which
 * page the props open, the fields each page shows (built from the engine's
 * schema, `GET /v1/settings/schema`), a file's draft and the merge patch it
 * makes, where an effective value comes from, reading what the person typed,
 * the engine's answers (problems per field, confirmation, conflicts), a
 * change made elsewhere while editing (Keep mine / Take theirs) and the
 * restart notice. `main.js` draws it. It imports only `lib/`, so it runs
 * under `bun test`.
 *
 * Settings are named by their dotted path (`nodes.gpu-box.max_agents`), as
 * the API names them. Node, profile and set names are ids, so they hold no dot.
 */

import { poolOrderWith, poolOrderWithout } from "./lib/account-views.js";
import { BUILTIN_AGENT_PROFILES, BUILTIN_PROFILES, SETTINGS, TIERS } from "./lib/contract.js";
import { approvedConfirmation, setConfirmation } from "./lib/run-actions.js";
import { settingMatches, settingSections } from "./lib/settings-layout.js";

export { ACCOUNTS_PATH, accountRows, clearAccountPath } from "./lib/account-views.js";
export {
  sectionState,
  settingKey,
  settingName,
  settingSections,
} from "./lib/settings-layout.js";

/**
 * One entry of `GET /v1/settings/schema` (§13.3).
 *
 * @typedef {import("./lib/settings-layout.js").SettingInfo} SettingInfo
 */

/** The mod's folder name, as the palette and the board's toolbar open it. */
export const SETTINGS_MOD = "board-settings";

export const SETTINGS_PATH = "/v1/settings";
export const SCHEMA_PATH = "/v1/settings/schema";
export const NODES_PATH = "/v1/nodes";
export const NODES_CHECK_PATH = "/v1/nodes/check";
export const HEALTH_PATH = "/v1/health";
export const PERMISSIONS_PATH = "/v1/permissions";
export const PROJECTS_PATH = "/v1/projects";
/** @param {string} slug */
export const projectPath = (slug) => `/v1/projects/${encodeURIComponent(slug)}`;

// ── Pages ─────────────────────────────────────────────────────────────────────

/** @typedef {import("./lib/settings-layout.js").SettingSection} SettingSection */
/** @typedef {import("./lib/settings-layout.js").SectionId} SectionId */
/** @typedef {"profiles" | "accounts" | "nodes" | "review" | "limits" | "github" | "permissions" | "chat" | "advanced"} GlobalSection */

/**
 * @typedef {{ kind: "engine" } | { kind: GlobalSection } | { kind: "new-project" } | { kind: "project"; slug: string; section?: "sync" }} Page
 */

/**
 * The pages in the side list before the projects: the engine's status, then
 * a page for each section of `config.toml`'s settings, in their order
 * (§3.1), **Advanced** last.
 *
 * @type {readonly { kind: "engine" | GlobalSection; title: string }[]}
 */
export const GLOBAL_PAGES = [
  { kind: "engine", title: "Engine" },
  ...settingSections(/** @type {any} */ (SETTINGS), "global").map(({ id, title }) => ({
    kind: /** @type {GlobalSection} */ (id),
    title,
  })),
];

/**
 * The page the props open: `{ project }` opens that project's settings (the
 * board's toolbar), with `section: "sync"` on its issue sync (a
 * `sync_failed` item in the inbox, §3.1), `{ page }` one of the global pages; the engine's by default.
 *
 * @param {unknown} p
 * @returns {Page}
 */
export function pageFromProps(p) {
  const props =
    /** @type {{ project?: unknown; page?: unknown; section?: unknown } | null | undefined} */ (p);
  const project = props?.project;
  if (typeof project === "string" && project.trim() !== "") {
    const slug = project.trim();
    return props?.section === "sync"
      ? { kind: "project", slug, section: "sync" }
      : { kind: "project", slug };
  }
  const page = props?.page;
  if (page === "new-project") return { kind: page };
  return { kind: GLOBAL_PAGES.find((p) => p.kind === page)?.kind ?? "engine" };
}

/** @param {Page} page */
export const pageKey = (page) => (page.kind === "project" ? `project:${page.slug}` : page.kind);

/**
 * Which file a page edits: `global` (`config.toml`) or the project's.
 *
 * @param {Page} page
 */
export const editorKey = (page) => (page.kind === "project" ? `project:${page.slug}` : "global");

// ── Values ────────────────────────────────────────────────────────────────────

/** @param {unknown} v */
export const isTable = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A value as the views show it: lists as `a, b`, tables as JSON, nothing as "".
 *
 * @param {unknown} value
 */
export function formatValue(value) {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    const plain = value.every((v) => typeof v === "string" && !v.includes(",") && v.trim() === v);
    return plain && value.length > 0 ? value.join(", ") : JSON.stringify(value);
  }
  if (isTable(value)) return JSON.stringify(value);
  return String(value);
}

/**
 * Reads what the person typed into a field of the given schema type. An
 * empty field takes the setting out of the file (`value: undefined`), so the
 * value below applies again. Lists are `a, b, c` or a JSON array (for items
 * with commas). Everything else the engine checks when it validates.
 *
 * @param {string} text
 * @param {string} type The schema's `type`.
 * @returns {{ ok: true; value: unknown } | { ok: false; message: string }}
 */
export function parseValue(text, type) {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: undefined };
  switch (type) {
    case "integer":
      return /^-?\d+$/.test(trimmed)
        ? { ok: true, value: Number(trimmed) }
        : { ok: false, message: "must be a whole number" };
    case "number": {
      const n = Number(trimmed);
      return Number.isFinite(n)
        ? { ok: true, value: n }
        : { ok: false, message: "must be a number" };
    }
    case "boolean":
      if (trimmed === "true" || trimmed === "false") return { ok: true, value: trimmed === "true" };
      return { ok: false, message: "must be true or false" };
    case "string[]":
    case "enum[]": {
      if (trimmed.startsWith("[")) {
        try {
          const list = JSON.parse(trimmed);
          if (Array.isArray(list) && list.every((v) => typeof v === "string")) {
            return { ok: true, value: list };
          }
        } catch {
          // Reported below.
        }
        return { ok: false, message: 'must be a list: a, b or ["a", "b"]' };
      }
      return {
        ok: true,
        value: trimmed
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== ""),
      };
    }
    case "env": {
      const env = parseEnv(trimmed);
      return env === null
        ? { ok: false, message: 'must be NAME=value, NAME=value or {"NAME": "value"}' }
        : { ok: true, value: env };
    }
    default:
      return { ok: true, value: trimmed };
  }
}

/** @param {string} text @returns {Record<string, string> | null} */
function parseEnv(text) {
  if (text.startsWith("{")) {
    try {
      const table = JSON.parse(text);
      return isTable(table) && Object.values(table).every((v) => typeof v === "string")
        ? table
        : null;
    } catch {
      return null;
    }
  }
  /** @type {Record<string, string>} */
  const env = {};
  for (const part of text.split(",")) {
    if (part.trim() === "") continue;
    const at = part.indexOf("=");
    if (at < 1) return null;
    env[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return env;
}

/**
 * A field's value as the person types it ({@link parseValue}): an account's
 * `env` as `NAME=value, NAME=value` (JSON when a value has a comma), the
 * rest as {@link formatValue}.
 *
 * @param {unknown} value
 * @param {string} type The schema's `type`.
 */
export function editText(value, type) {
  if (type !== "env" || !isTable(value)) return formatValue(value);
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (value));
  if (entries.some(([, v]) => String(v).includes(","))) return formatValue(value);
  return entries.map(([name, v]) => `${name}=${v}`).join(", ");
}

/** @param {unknown} a @param {unknown} b */
export function sameValue(a, b) {
  return JSON.stringify(sortedValue(a)) === JSON.stringify(sortedValue(b));
}

/** @param {unknown} value @returns {unknown} */
function sortedValue(value) {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (!isTable(value)) return value;
  const table = /** @type {Record<string, unknown>} */ (value);
  return Object.fromEntries(
    Object.keys(table)
      .filter((k) => table[k] !== undefined)
      .sort()
      .map((k) => [k, sortedValue(table[k])]),
  );
}

/** A copy of JSON data; the app's runtime has no `structuredClone`. */
export function copy(/** @type {any} */ value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * @param {unknown} root
 * @param {string} path
 * @returns {unknown}
 */
export function getPath(root, path) {
  /** @type {unknown} */
  let here = root;
  for (const part of path.split(".")) {
    if (!isTable(here)) return undefined;
    const table = /** @type {Record<string, unknown>} */ (here);
    if (!Object.hasOwn(table, part)) return undefined;
    here = table[part];
  }
  return here;
}

/**
 * Sets a value in a copy of `root` (`undefined` removes it). Tables left
 * empty by a removal go too, except a node, profile or permission set of its
 * own, which is a setting in itself.
 *
 * @param {Record<string, unknown>} root
 * @param {string} path
 * @param {unknown} value
 * @param {readonly string[]} [named] The tables whose entries are settings in themselves.
 * @returns {Record<string, unknown>}
 */
export function setPath(root, path, value, named = ["agents", "nodes", "permissions"]) {
  const result = copy(root) ?? {};
  const parts = path.split(".");
  /** @type {Record<string, any>[]} */
  const chain = [result];
  /** @type {Record<string, any>} */
  let here = result;
  for (const part of parts.slice(0, -1)) {
    if (!isTable(here[part])) {
      if (value === undefined) return result;
      here[part] = {};
    }
    here = here[part];
    chain.push(here);
  }
  const last = /** @type {string} */ (parts[parts.length - 1]);
  if (value !== undefined) {
    here[last] = copy(value);
    return result;
  }
  delete here[last];
  // Tables left empty go too, except a node or profile of its own.
  for (let i = chain.length - 1; i > 0; i--) {
    const table = /** @type {Record<string, any>} */ (chain[i]);
    const ownTable = i === 2 && named.includes(/** @type {string} */ (parts[0]));
    if (ownTable || Object.keys(table).length > 0) break;
    delete (
      /** @type {Record<string, any>} */ (chain[i - 1])[/** @type {string} */ (parts[i - 1])]
    );
  }
  return result;
}

/**
 * The dotted paths whose values differ between two sets of settings: the
 * leaves of tables (a list is a leaf).
 *
 * @param {unknown} a
 * @param {unknown} b
 * @param {string} [prefix]
 * @returns {string[]}
 */
export function diffPaths(a, b, prefix = "") {
  if (sameValue(a, b)) return [];
  if (isTable(a) && isTable(b)) {
    const x = /** @type {Record<string, unknown>} */ (a);
    const y = /** @type {Record<string, unknown>} */ (b);
    return [...new Set([...Object.keys(x), ...Object.keys(y)])]
      .sort()
      .flatMap((key) => diffPaths(x[key], y[key], prefix === "" ? key : `${prefix}.${key}`));
  }
  if (isTable(a) || isTable(b)) {
    // A table on one side only: each of its leaves changed.
    const table = /** @type {Record<string, unknown>} */ (isTable(a) ? a : b);
    const leaves = Object.keys(table).flatMap((key) =>
      diffPaths(
        isTable(a) ? table[key] : undefined,
        isTable(b) ? table[key] : undefined,
        `${prefix === "" ? "" : `${prefix}.`}${key}`,
      ),
    );
    return leaves.length > 0 ? leaves : [prefix];
  }
  return [prefix];
}

// ── A file's editor ───────────────────────────────────────────────────────────

/**
 * What `GET /v1/settings` (and, for a project, `GET /v1/projects/:slug`)
 * answers about a file (§13.3).
 *
 * @typedef {object} SettingsView
 * @property {string} [file] The file's path.
 * @property {string | null} version
 * @property {Record<string, unknown>} settings
 * @property {Record<string, unknown>} [effective]
 * @property {Record<string, string>} [sources]
 * @property {RestartPending[]} [restart_pending]
 */

/** @typedef {{ setting: string; running: unknown; file: unknown }} RestartPending */
/** @typedef {{ field?: string; message: string }} Problem */
/** @typedef {{ setting: string; from: unknown; to: unknown; takes_effect: string }} Change */
/** @typedef {{ setting: string; mine: unknown; theirs: unknown }} Conflict */

/**
 * @typedef {object} Preview What a save would do, as the engine's dry run answered.
 * @property {Change[]} changes
 * @property {string} diff
 * @property {Problem[]} warnings
 */

/**
 * The edits of one file.
 *
 * @typedef {object} SettingsEditor
 * @property {"global" | "project"} file
 * @property {SettingsView} base What the edits are based on.
 * @property {Record<string, unknown>} draft The file's settings with the edits.
 * @property {Conflict[]} conflicts Edited settings that changed elsewhere, to settle first.
 */

/**
 * @param {"global" | "project"} file
 * @param {SettingsView} view
 * @returns {SettingsEditor}
 */
export function createEditor(file, view) {
  return { file, base: view, draft: copy(view.settings) ?? {}, conflicts: [] };
}

/** The tables replaced as a whole by a patch (§13.3): profiles, and `config.toml`'s nodes. */
function wholeTables(/** @type {"global" | "project"} */ file) {
  return file === "global" ? ["agents", "nodes"] : ["agents"];
}

/**
 * The tables whose entries are settings in themselves: those, and
 * `config.toml`'s permission sets, which a patch merges field by field but
 * the person confirms as one (§12.5).
 */
function namedTables(/** @type {"global" | "project"} */ file) {
  return file === "global" ? ["agents", "nodes", "permissions"] : ["agents"];
}

/**
 * The JSON merge patch from the file's settings to the draft (§13.3): `null`
 * for what the draft removes, and a changed profile (or node of
 * `config.toml`) as a whole table.
 *
 * @param {SettingsEditor} editor
 * @returns {Record<string, unknown>}
 */
export function buildPatch(editor) {
  const before = editor.base.settings ?? {};
  const after = editor.draft;
  /** @type {Record<string, unknown>} */
  const patch = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (wholeTables(editor.file).includes(key)) {
      const a = /** @type {Record<string, unknown>} */ (isTable(before[key]) ? before[key] : {});
      const b = /** @type {Record<string, unknown>} */ (isTable(after[key]) ? after[key] : {});
      /** @type {Record<string, unknown>} */
      const tables = {};
      for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (!sameValue(a[name], b[name]))
          tables[name] = b[name] === undefined ? null : copy(b[name]);
      }
      if (Object.keys(tables).length > 0) patch[key] = tables;
      continue;
    }
    const diff = mergeDiff(before[key], after[key]);
    if (diff !== undefined) patch[key] = diff;
  }
  return patch;
}

/** @param {unknown} a @param {unknown} b @returns {unknown} */
function mergeDiff(a, b) {
  if (sameValue(a, b)) return undefined;
  if (b === undefined) return null;
  if (isTable(a) && isTable(b)) {
    const x = /** @type {Record<string, unknown>} */ (a);
    const y = /** @type {Record<string, unknown>} */ (b);
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
      const d = mergeDiff(x[key], y[key]);
      if (d !== undefined) out[key] = d;
    }
    return out;
  }
  return copy(b);
}

/** @param {SettingsEditor} editor */
export function isDirty(editor) {
  return Object.keys(buildPatch(editor)).length > 0;
}

/**
 * The settings the draft changes, by dotted path.
 *
 * @param {SettingsEditor} editor
 */
export function editedPaths(editor) {
  return diffPaths(editor.base.settings ?? {}, editor.draft);
}

/**
 * The body of a write or a dry run (§13.3).
 *
 * @param {SettingsEditor} editor
 * @param {{ confirm?: string[]; dryRun?: boolean }} [options]
 */
export function writeBody(editor, options = {}) {
  return {
    patch: buildPatch(editor),
    version: editor.base.version ?? null,
    ...(options.confirm && options.confirm.length > 0 ? { confirm: options.confirm } : {}),
    ...(options.dryRun ? { dry_run: true } : {}),
  };
}

/**
 * Sets one setting in the draft (`undefined` takes it out of the file).
 *
 * @param {SettingsEditor} editor
 * @param {string} path
 * @param {unknown} value
 * @returns {SettingsEditor}
 */
export function setSetting(editor, path, value) {
  return { ...editor, draft: setPath(editor.draft, path, value, namedTables(editor.file)) };
}

/** @param {SettingsEditor} editor */
export function revertEditor(editor) {
  return createEditor(editor.file, editor.base);
}

/**
 * The editor without its edits of the `[sync]` settings: once the project
 * isn't linked, saving one would link it again (§12.5). The same editor when
 * it has none.
 *
 * @param {SettingsEditor} editor
 * @returns {SettingsEditor}
 */
export function dropSyncEdits(editor) {
  const { sync } = editor.base.settings ?? {};
  if (sameValue(editor.draft.sync, sync)) return editor;
  const { sync: _edited, ...draft } = editor.draft;
  return {
    ...editor,
    draft: sync === undefined ? draft : { ...draft, sync: copy(sync) },
    conflicts: editor.conflicts.filter((c) => !c.setting.startsWith("sync.")),
  };
}

// ── Where a value comes from ──────────────────────────────────────────────────

/** @typedef {"builtin" | "global" | "project"} Source */

/**
 * The value a field shows and where it comes from (§12.5): the draft's own,
 * else what the file below gives (`below`, with its source).
 *
 * @param {SettingsEditor} editor
 * @param {string} path
 * @param {{ value: unknown; source: Source }} below
 * @returns {{ value: unknown; source: Source; own: boolean }}
 */
export function fieldValue(editor, path, below) {
  const own = getPath(editor.draft, path);
  if (own !== undefined) return { value: own, source: editor.file, own: true };
  return { ...below, own: false };
}

/**
 * What applies below `config.toml` for a setting: the built-in default (a
 * built-in profile's field for `agents.<name>.*`).
 *
 * @param {string} path
 * @param {SettingInfo | undefined} info
 * @returns {{ value: unknown; source: Source }}
 */
export function builtinBelow(path, info) {
  const parts = path.split(".");
  if (parts[0] === "agents" && parts.length === 3) {
    const profile = builtinProfile(/** @type {string} */ (parts[1]));
    return {
      value: profile
        ? /** @type {any} */ (profile)[/** @type {string} */ (parts[2])]
        : info?.default,
      source: "builtin",
    };
  }
  return { value: info?.default ?? null, source: "builtin" };
}

/**
 * What applies below a project's `project.toml` for a setting: the global
 * file's value (from `GET /v1/settings`: its settings), else the built-in one.
 *
 * @param {string} path
 * @param {SettingInfo | undefined} info
 * @param {Record<string, unknown> | undefined} global The global settings, as `config.toml` sets them.
 * @returns {{ value: unknown; source: Source }}
 */
export function projectBelow(path, info, global) {
  const parts = path.split(".");
  if (parts[0] === "agents" && parts.length >= 2) {
    const name = /** @type {string} */ (parts[1]);
    const own = getPath(global, `agents.${name}`);
    if (own !== undefined) {
      return {
        value: parts.length === 2 ? own : getPath(own, parts.slice(2).join(".")),
        source: "global",
      };
    }
    const profile = builtinProfile(name);
    return {
      value: parts.length === 2 ? profile : getPath(profile, parts.slice(2).join(".")),
      source: "builtin",
    };
  }
  const value = getPath(global, path);
  if (value !== undefined && info?.file === "both") return { value, source: "global" };
  return { value: info?.default ?? null, source: "builtin" };
}

/**
 * What applies to a field when the file doesn't set it, and whether the
 * field can be edited as it is: a profile a project doesn't override can't.
 *
 * @param {SettingsEditor} editor
 * @param {Field} field
 * @param {Record<string, unknown> | undefined} [global] For a project: the global settings.
 * @returns {{ value: unknown; source: Source; readOnly?: boolean }}
 */
export function belowOf(editor, { path, info }, global) {
  const [table, name, ...rest] = path.split(".");
  const builtin = /** @type {const} */ ("builtin");
  if (table === "agents" && name !== undefined) {
    const { profile, source, own } = profileOf(editor, name, global);
    if (own) return { value: info.default, source: builtin };
    const value = getPath(profile, rest.join(".")) ?? info.default;
    return { value, source, readOnly: editor.file === "project" };
  }
  if (table === "nodes") {
    if (editor.file === "project") return { value: null, source: builtin };
    return { value: getPath(editor.base.effective, path) ?? info.default, source: builtin };
  }
  return editor.file === "project" ? projectBelow(path, info, global) : builtinBelow(path, info);
}

/** @param {string} name */
function builtinProfile(name) {
  return Object.hasOwn(BUILTIN_AGENT_PROFILES, name)
    ? /** @type {Record<string, unknown>} */ (/** @type {any} */ (BUILTIN_AGENT_PROFILES)[name])
    : undefined;
}

/** How a source reads in the views. */
export const SOURCE_TEXT = /** @type {const} */ ({
  builtin: "built-in",
  global: "global",
  project: "project",
});

// ── Fields ────────────────────────────────────────────────────────────────────

/** @typedef {{ path: string; info: SettingInfo }} Field */

/**
 * The fields of settings without a `<name>` in them: a section's (or a part
 * of one's) own, without those of its tables.
 *
 * @param {readonly SettingInfo[]} settings
 * @returns {Field[]}
 */
export function plainFields(settings) {
  return settings
    .filter((info) => !info.setting.includes("<") && info.setting !== LINKED_REPO)
    .map((info) => ({ path: info.setting, info }));
}

/** The setting without a field: a linked project's repository doesn't change (§14.1), its status names it. */
export const LINKED_REPO = "sync.repo";

/**
 * One setting of each kind the pages draw differently: per file and table,
 * each control, read-only or not, elevated or not; and each type at least
 * once. `herdr-app check` draws every page in one go and the app stops a draw
 * after about 50 ms, so its pages get these instead of the whole schema.
 *
 * @param {readonly SettingInfo[]} schema
 * @returns {SettingInfo[]}
 */
export function settingKinds(schema) {
  /** @type {Set<string>} */
  const seen = new Set();
  return schema.filter((info) => {
    if (info.setting === LINKED_REPO) return false;
    const table =
      info.setting.includes("<") || info.setting.startsWith("pool.")
        ? info.setting.split(".")[0]
        : "";
    const control = ["boolean", "enum", "enum[]"].includes(info.type) ? info.type : "text";
    const kind = [info.file, table, control, info.editable, info.elevated].join(" ");
    const known = seen.has(kind) && seen.has(info.type);
    seen.add(kind).add(info.type);
    return !known;
  });
}

/**
 * The fields of one node, profile, account or permission set: the schema's
 * `nodes.<name>.*`, `agents.<name>.*`, `accounts.<name>.*` or
 * `permissions.<name>.*` of that file, `<name>` filled in.
 *
 * @param {readonly SettingInfo[]} schema
 * @param {"global" | "project"} file
 * @param {"nodes" | "agents" | "accounts" | "permissions" | `tiers.${string}`} table
 * @param {string} name
 * @returns {Field[]}
 */
export function namedFields(schema, file, table, name) {
  const prefix = `${table}.<name>.`;
  return schema
    .filter(
      (info) => (info.file === file || info.file === "both") && info.setting.startsWith(prefix),
    )
    .map((info) => ({ path: `${table}.${name}.${info.setting.slice(prefix.length)}`, info }));
}

/**
 * The nodes the Nodes page lists: those `config.toml` declares as edited,
 * or, while it declares none, those in use (the default `self`).
 *
 * @param {SettingsEditor} editor The global editor.
 * @returns {string[]}
 */
export function nodeNames(editor) {
  const own = editor.draft.nodes;
  if (isTable(own)) return Object.keys(/** @type {object} */ (own));
  const effective = editor.base.effective?.nodes;
  return isTable(effective) ? Object.keys(/** @type {object} */ (effective)) : [];
}

/**
 * Makes the draft declare its nodes before one is edited: while
 * `config.toml` declares none, the default `self` is in use, and declaring
 * one would drop it, so the nodes in use are copied in first.
 *
 * @param {SettingsEditor} editor
 * @returns {SettingsEditor}
 */
export function declareNodes(editor) {
  if (isTable(editor.draft.nodes)) return editor;
  const effective = editor.base.effective?.nodes;
  return {
    ...editor,
    draft: { ...editor.draft, nodes: copy(isTable(effective) ? effective : {}) },
  };
}

/**
 * Adds a node to `config.toml`'s draft, as a worker reached through a
 * herdr-core machine of the same name.
 *
 * @param {SettingsEditor} editor
 * @param {string} name
 * @returns {{ ok: true; editor: SettingsEditor } | { ok: false; message: string }}
 */
export function addNode(editor, name) {
  const id = name.trim();
  if (!ID.test(id)) return { ok: false, message: "a node's name is an id: a-z, 0-9, - and _" };
  if (nodeNames(editor).includes(id))
    return { ok: false, message: `there is a node ${id} already` };
  const declared = declareNodes(editor);
  return {
    ok: true,
    editor: setSetting(declared, `nodes.${id}`, { roles: ["worker"], runtime: id }),
  };
}

/**
 * Takes a node out of `config.toml`'s draft.
 *
 * @param {SettingsEditor} editor
 * @param {string} name
 */
export function removeNode(editor, name) {
  return setSetting(declareNodes(editor), `nodes.${name}`, undefined);
}

/** A node's, profile's or permission set's name. */
const ID = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The profiles a page lists: the built-in ones, those the file below
 * declares, and the file's own.
 *
 * @param {SettingsEditor} editor
 * @param {Record<string, unknown> | undefined} [global] For a project: the global settings.
 * @returns {string[]}
 */
export function profileNames(editor, global) {
  const names = new Set(BUILTIN_PROFILES);
  for (const table of [global?.agents, editor.draft.agents]) {
    if (isTable(table))
      for (const name of Object.keys(/** @type {object} */ (table))) names.add(name);
  }
  return [...names];
}

/**
 * A profile on a page: the file's own (the draft's), or the one that
 * applies below it, with where it comes from.
 *
 * @param {SettingsEditor} editor
 * @param {string} name
 * @param {Record<string, unknown> | undefined} [global] For a project: the global settings.
 * @returns {{ profile: Record<string, unknown> | undefined; source: Source; own: boolean }}
 */
export function profileOf(editor, name, global) {
  const below =
    editor.file === "project"
      ? projectBelow(`agents.${name}`, undefined, global)
      : { value: builtinProfile(name), source: /** @type {Source} */ ("builtin") };
  const own = getPath(editor.draft, `agents.${name}`);
  if (own !== undefined) {
    return {
      profile: /** @type {Record<string, unknown>} */ (own),
      source: editor.file,
      own: true,
    };
  }
  return {
    profile: /** @type {Record<string, unknown> | undefined} */ (below.value),
    source: below.source,
    own: false,
  };
}

/**
 * Gives the file a profile of its own, a copy of the one that applies now
 * (a project's **Override for this project**; on the global page, editing a
 * built-in profile).
 *
 * @param {SettingsEditor} editor
 * @param {string} name
 * @param {Record<string, unknown> | undefined} [global]
 */
export function overrideProfile(editor, name, global) {
  const current = profileOf(editor, name, global);
  if (current.own) return editor;
  return setSetting(editor, `agents.${name}`, current.profile ?? {});
}

/**
 * Adds a new profile to the file.
 *
 * @param {SettingsEditor} editor
 * @param {string} name
 * @param {Record<string, unknown> | undefined} [global]
 * @returns {{ ok: true; editor: SettingsEditor } | { ok: false; message: string }}
 */
export function addProfile(editor, name, global) {
  const id = name.trim();
  if (!ID.test(id)) return { ok: false, message: "a profile's name is an id: a-z, 0-9, - and _" };
  if (profileNames(editor, global).includes(id)) {
    return { ok: false, message: `there is a profile ${id} already` };
  }
  return {
    ok: true,
    editor: setSetting(editor, `agents.${id}`, { argv: ["claude"], task: "argv" }),
  };
}

/**
 * The permission sets `config.toml`'s draft defines (§7.12).
 *
 * @param {SettingsEditor} editor The global editor.
 * @returns {string[]}
 */
export function setNames(editor) {
  const own = editor.draft.permissions;
  return isTable(own) ? Object.keys(/** @type {object} */ (own)).sort() : [];
}

/**
 * Adds a permission set to `config.toml`'s draft, adding nothing yet.
 *
 * @param {SettingsEditor} editor
 * @param {string} name
 * @returns {{ ok: true; editor: SettingsEditor } | { ok: false; message: string }}
 */
export function addSet(editor, name) {
  const id = name.trim();
  if (!ID.test(id)) {
    return { ok: false, message: "a permission set's name is an id: a-z, 0-9, - and _" };
  }
  if (setNames(editor).includes(id)) {
    return { ok: false, message: `there is a permission set ${id} already` };
  }
  return { ok: true, editor: setSetting(editor, `permissions.${id}`, {}) };
}

/**
 * Sets a field of a profile, giving the file its own copy of the profile
 * first (profiles are replaced as a whole, §12.2).
 *
 * @param {SettingsEditor} editor
 * @param {string} path `agents.<name>.<field>`
 * @param {unknown} value
 * @param {Record<string, unknown> | undefined} [global]
 */
export function setProfileField(editor, path, value, global) {
  const name = /** @type {string} */ (path.split(".")[1]);
  return setSetting(overrideProfile(editor, name, global), path, value);
}

/**
 * Sets a field of a node of `config.toml`, declaring the nodes first.
 *
 * @param {SettingsEditor} editor
 * @param {string} path `nodes.<name>.<field>`
 * @param {unknown} value
 */
export function setNodeField(editor, path, value) {
  return setSetting(declareNodes(editor), path, value);
}

/**
 * Sets any field of a page's file, the way its kind needs.
 *
 * @param {SettingsEditor} editor
 * @param {string} path
 * @param {unknown} value
 * @param {Record<string, unknown> | undefined} [global]
 */
export function editField(editor, path, value, global) {
  if (path.startsWith("agents.")) return setProfileField(editor, path, value, global);
  if (editor.file === "global" && path.startsWith("nodes."))
    return setNodeField(editor, path, value);
  return setSetting(editor, path, value);
}

/**
 * The projects whose `[nodes.<name>] clone` fields a project page shows:
 * every node `config.toml` has in use, and any the project names.
 *
 * @param {SettingsEditor} editor The project's editor.
 * @param {Record<string, unknown> | undefined} globalEffective The effective global settings.
 */
export function cloneNodes(editor, globalEffective) {
  const names = new Set();
  for (const table of [globalEffective?.nodes, editor.draft.nodes]) {
    if (isTable(table))
      for (const name of Object.keys(/** @type {object} */ (table))) names.add(name);
  }
  return /** @type {string[]} */ ([...names]);
}

// ── Accounts (§7.11) ──────────────────────────────────────────────────────────

/**
 * The accounts the Accounts page lists, as edited: in `[pool] order`, then
 * any the order leaves out.
 *
 * @param {SettingsEditor} editor The global editor.
 * @returns {string[]}
 */
export function accountNames(editor) {
  const accounts = editor.draft.accounts;
  const names = isTable(accounts) ? Object.keys(/** @type {object} */ (accounts)) : [];
  const order = getPath(editor.draft, "pool.order");
  const listed = Array.isArray(order) ? order.filter((name) => names.includes(name)) : [];
  return [...new Set([...listed, ...names])];
}

/**
 * Adds an account, last in `[pool] order`, which lists every account once.
 *
 * @param {SettingsEditor} editor
 * @param {string} name
 * @returns {{ ok: true; editor: SettingsEditor } | { ok: false; message: string }}
 */
export function addAccount(editor, name) {
  const id = name.trim();
  if (!ID.test(id)) {
    return { ok: false, message: "an account's name is an id: a-z, 0-9, - and _" };
  }
  if (accountNames(editor).includes(id)) {
    return { ok: false, message: `there is an account ${id} already` };
  }
  const added = setSetting(editor, `accounts.${id}`, {
    provider: "anthropic",
    kind: "subscription",
    harness: "claude",
  });
  const order = poolOrderWith(
    getPath(editor.draft, "pool.order"),
    id,
    getPath(editor.base.settings, "pool.order"),
  );
  return { ok: true, editor: setSetting(added, "pool.order", order) };
}

/**
 * Takes an account out of the file and of `[pool] order`; the last one takes
 * `[pool]` with it.
 *
 * @param {SettingsEditor} editor
 * @param {string} name
 */
export function removeAccount(editor, name) {
  const order = poolOrderWithout(getPath(editor.draft, "pool.order"), name);
  const removed = setSetting(editor, `accounts.${name}`, undefined);
  return setSetting(removed, "pool.order", order);
}

/**
 * The providers a tier may name: those of the accounts (as edited) and those
 * a tier names already.
 *
 * @param {SettingsEditor} editor
 * @returns {string[]}
 */
function tierProviders(editor) {
  /** @type {Set<string>} */
  const providers = new Set();
  for (const name of accountNames(editor)) {
    const provider = getPath(editor.draft, `accounts.${name}.provider`);
    if (typeof provider === "string" && ID.test(provider)) providers.add(provider);
  }
  for (const tier of TIERS) {
    const entries = getPath(editor.draft, `tiers.${tier}`);
    if (isTable(entries))
      for (const p of Object.keys(/** @type {object} */ (entries))) providers.add(p);
  }
  return [...providers].sort();
}

/**
 * The model and effort of each tier, for every provider it may name.
 *
 * @param {readonly SettingInfo[]} schema
 * @param {SettingsEditor} editor
 * @returns {{ tier: string; fields: Field[] }[]}
 */
export function tierFields(schema, editor) {
  const providers = tierProviders(editor);
  return TIERS.map((/** @type {string} */ tier) => ({
    tier,
    fields: providers.flatMap((provider) =>
      namedFields(schema, "global", `tiers.${tier}`, provider),
    ),
  }));
}

/**
 * Whether a list setting holds a value, for the toggle chips of an `enum[]`.
 *
 * @param {unknown} list
 * @param {string} value
 */
export function toggled(list, value) {
  const items = Array.isArray(list) ? list : [];
  return items.includes(value) ? items.filter((v) => v !== value) : [...items, value];
}

/**
 * Whether a chip of a `boolean`, `enum` or `enum[]` field is lit: every kind
 * lights the value that applies, the file's own or the one below it (the
 * source chip beside it says which).
 *
 * @param {string} type The schema's `type`.
 * @param {unknown} value The field's value ({@link fieldValue}).
 * @param {unknown} chip The chip's value.
 */
export function chipOn(type, value, chip) {
  if (type === "enum[]") return Array.isArray(value) && value.includes(chip);
  return value === chip;
}

// ── Search ────────────────────────────────────────────────────────────────────

/** The shortest text that is searched for: one letter is in nearly every setting. */
export const SEARCH_FROM = 2;

/** How many found settings are drawn: the app stops a view that draws for too long. */
export const SEARCH_ROWS = 30;

/**
 * A setting the search found.
 *
 * @typedef {object} Found
 * @property {SettingSection} section
 * @property {string | null} of The profile, node, account, set or tier it is of.
 * @property {Field} field
 * @property {boolean} empty Whether nothing has it yet: an account's setting without accounts.
 */

/**
 * The settings of a file whose name, explanation or key has every word of
 * `query`, in the order of the pages: those of each profile, node, account
 * and set there is, and of a table without an entry once.
 *
 * @param {readonly SettingInfo[]} schema
 * @param {SettingsEditor} editor
 * @param {string} query
 * @param {SettingsView | undefined} [globalView] For a project: the global settings.
 * @returns {Found[]}
 */
export function findSettings(schema, editor, query, globalView) {
  const words = query.trim();
  const { file } = editor;
  const names = (/** @type {string} */ table) => {
    if (table === "agents") return profileNames(editor, globalView?.settings);
    if (table === "nodes") {
      return file === "global" ? nodeNames(editor) : cloneNodes(editor, globalView?.effective);
    }
    if (table === "accounts") return accountNames(editor);
    return table === "permissions" ? setNames(editor) : tierProviders(editor);
  };
  const linked = file === "global" || editor.base.settings?.sync !== undefined;
  return settingSections(schema, file).flatMap((section) =>
    section.settings
      .filter((info) => info.setting !== LINKED_REPO)
      .flatMap(
        /** @returns {Found[]} */ (info) => {
          const [table, rest] = info.setting.split(".<name>.");
          const none = { section, of: null, field: { path: info.setting, info }, empty: true };
          if (rest === undefined) {
            // Editing one while the project isn't linked would link it (§12.5).
            return [{ ...none, empty: section.id === "sync" && !linked }];
          }
          const found = names(/** @type {string} */ (table)).map((name) => ({
            section,
            of: table?.startsWith("tiers.") ? table.slice("tiers.".length) : name,
            field: { path: `${table}.${name}.${rest}`, info },
            empty: false,
          }));
          return found.length > 0 ? found : [none];
        },
      )
      .filter(({ field }) => settingMatches(field.info, field.path, words)),
  );
}

// ── The engine's answers ──────────────────────────────────────────────────────

/**
 * What a refused write or dry run means for the view (§13.3).
 *
 * @typedef {{ kind: "problems"; message: string; problems: Problem[] }
 *   | { kind: "confirm"; settings: string[] }
 *   | { kind: "conflict"; version: string | null; settings: Record<string, unknown> }
 *   | { kind: "message"; message: string }} Refusal
 */

/**
 * @param {unknown} error A `BoardApiError`, or anything thrown.
 * @returns {Refusal}
 */
export function readRefusal(error) {
  const e = /** @type {{ code?: string; message?: string; details?: any }} */ (error ?? {});
  const message = typeof e.message === "string" ? e.message : String(error);
  const details = e.details ?? {};
  switch (e.code) {
    case "invalid_settings":
    case "invalid_workflow":
    case "invalid_request": {
      const problems = Array.isArray(details.problems) ? details.problems : [];
      return { kind: "problems", message, problems: problems.filter(isProblem) };
    }
    case "not_editable":
      return { kind: "problems", message, problems: problemsOf(details, message) };
    case "confirmation_required":
      return {
        kind: "confirm",
        settings: Array.isArray(details.settings) ? details.settings.map(String) : [],
      };
    case "settings_conflict":
      return {
        kind: "conflict",
        version: typeof details.version === "string" ? details.version : null,
        settings: isTable(details.settings) ? details.settings : {},
      };
    case "node_in_use": {
      const parts = [message];
      if (Array.isArray(details.projects) && details.projects.length > 0) {
        parts.push(`change it in these projects first: ${details.projects.join(", ")}`);
      }
      return { kind: "message", message: parts.join("; ") };
    }
    case "invalid_file":
      return { kind: "message", message: `${message}. Fix the file by hand first.` };
    default:
      return { kind: "message", message };
  }
}

/** @param {unknown} p @returns {p is Problem} */
function isProblem(p) {
  return isTable(p) && typeof (/** @type {any} */ (p).message) === "string";
}

/** @param {any} details @param {string} message @returns {Problem[]} */
function problemsOf(details, message) {
  if (Array.isArray(details.problems)) return details.problems.filter(isProblem);
  const field = details.setting ?? details.field;
  return typeof field === "string" ? [{ field, message }] : [{ message }];
}

/**
 * The problems that belong to a field: its own, and those of what is under
 * it (a profile's heading shows its fields').
 *
 * @param {Problem[]} problems
 * @param {string} path
 */
export function problemsFor(problems, path) {
  return problems.filter((p) => p.field === path || p.field?.startsWith(`${path}.`));
}

/**
 * The problems no shown field takes, to list at the top of the page.
 *
 * @param {Problem[]} problems
 * @param {string[]} shown The paths the page shows.
 */
export function otherProblems(problems, shown) {
  return problems.filter(
    (p) =>
      p.field === undefined ||
      !shown.some((path) => p.field === path || p.field?.startsWith(`${path}.`)),
  );
}

/**
 * Why the person must confirm an elevated setting (§12.5).
 *
 * @param {string} setting
 * @param {unknown} [value] The setting's value as edited.
 * @param {readonly string[]} [approvedBy] The projects that pre-approve a permission set.
 */
export function confirmText(setting, value, approvedBy = []) {
  if (setting === "permissions.approved") return approvedConfirmation(value);
  if (setting.startsWith("permissions.")) {
    return setConfirmation(setting.slice("permissions.".length), value, approvedBy);
  }
  if (setting === "allow_public_bind") {
    return "A public bind exposes the engine beyond the private network: anyone who can reach this machine can reach the engine (it still needs the token).";
  }
  const profile = /^agents\.([^.]+)\.sandbox$/.exec(setting)?.[1];
  if (profile !== undefined) {
    return `This changes the sandbox of the profile ${profile}. A profile without a sandbox runs its agents with the node user's full access.`;
  }
  return `${setting} needs confirmation.`;
}

/** When a change takes effect, as the review says it (§12.5). */
export const TAKES_EFFECT_TEXT = /** @type {const} */ ({
  now: "at once",
  new_runs: "for runs that start after the change",
  node_check: "at once, after the node is checked",
  restart: "at the next start of the engine",
  never: "never",
});

/**
 * One line of the review before saving: the setting, its old and new value,
 * and what it needs.
 *
 * @param {Change} change
 */
export function changeLine(change) {
  const from =
    change.from === null || change.from === undefined ? "(not set)" : formatValue(change.from);
  const to = change.to === null || change.to === undefined ? "(not set)" : formatValue(change.to);
  const when =
    /** @type {Record<string, string>} */ (TAKES_EFFECT_TEXT)[change.takes_effect] ??
    change.takes_effect;
  return `${change.setting}: ${from} → ${to} (takes effect ${when})`;
}

// ── Changes made elsewhere ────────────────────────────────────────────────────

/**
 * Bases the edits on a newer version of the file (a change made elsewhere:
 * a hand edit, another view). Settings nobody is editing take the new
 * values; edited settings keep the edits, and those that also changed
 * elsewhere are listed as conflicts to settle (§12.5).
 *
 * @param {SettingsEditor} editor
 * @param {SettingsView} view The file as it is now.
 * @returns {SettingsEditor}
 */
export function rebase(editor, view) {
  const theirs = view.settings ?? {};
  const named = namedTables(editor.file);
  const mine = settingUnits(editedPaths(editor), named);
  const changed = new Set(settingUnits(diffPaths(editor.base.settings ?? {}, theirs), named));
  let draft = copy(theirs) ?? {};
  for (const path of mine) draft = setPath(draft, path, getPath(editor.draft, path), named);
  /** @type {Conflict[]} */
  const conflicts = editor.conflicts.filter((c) => mine.includes(c.setting));
  for (const path of mine) {
    if (!changed.has(path)) continue;
    const mineValue = getPath(editor.draft, path);
    const theirValue = getPath(theirs, path);
    if (sameValue(mineValue, theirValue)) continue;
    const at = conflicts.findIndex((c) => c.setting === path);
    const conflict = { setting: path, mine: mineValue, theirs: theirValue };
    if (at >= 0) conflicts[at] = conflict;
    else conflicts.push(conflict);
  }
  return { file: editor.file, base: view, draft, conflicts };
}

/**
 * Settings as a write replaces them: a profile (and a node of
 * `config.toml`) is one setting, replaced as a whole (§13.3).
 *
 * @param {string[]} paths Leaf paths.
 * @param {readonly string[]} named
 */
function settingUnits(paths, named) {
  const units = paths.map((path) => {
    const parts = path.split(".");
    return named.includes(/** @type {string} */ (parts[0])) && parts.length > 2
      ? parts.slice(0, 2).join(".")
      : path;
  });
  return [...new Set(units)];
}

/**
 * **Keep mine**: the edits stand, to be sent on the new version.
 *
 * @param {SettingsEditor} editor
 * @returns {SettingsEditor}
 */
export function keepMine(editor) {
  return { ...editor, conflicts: [] };
}

/**
 * **Take theirs**: drops the edits of the settings that changed elsewhere.
 *
 * @param {SettingsEditor} editor
 * @returns {SettingsEditor}
 */
export function takeTheirs(editor) {
  let draft = editor.draft;
  const named = namedTables(editor.file);
  for (const c of editor.conflicts) {
    draft = setPath(draft, c.setting, getPath(editor.base.settings, c.setting), named);
  }
  return { ...editor, draft, conflicts: [] };
}

/**
 * Takes in the file as the engine now has it: a fresh editor when there are
 * no edits, the edits rebased when there are, and nothing when the version
 * is the one the edits are based on (only the effective values are taken).
 *
 * @param {SettingsEditor | undefined} editor
 * @param {"global" | "project"} file
 * @param {SettingsView} view
 * @returns {SettingsEditor}
 */
export function followFile(editor, file, view) {
  if (editor === undefined || !isDirty(editor)) return createEditor(file, view);
  if (editor.base.version === view.version && sameValue(editor.base.settings, view.settings)) {
    return { ...editor, base: view };
  }
  return rebase(editor, view);
}

/**
 * How many times a write (or a dry run) is sent again on a newer version
 * when the file changed elsewhere in settings it doesn't edit (D117).
 */
export const RESENDS = 5;

export const KEEP_CHANGING_TEXT = "The settings keep changing elsewhere. Try again in a moment.";

/**
 * Bases the edits on the file a `settings_conflict` names. When none of the
 * edited settings changed there (no `conflicts`), the same change can go on
 * the new version without asking (§12.5, D117).
 *
 * @param {SettingsEditor} editor
 * @param {{ version: string | null; settings: Record<string, unknown> }} conflict The refusal's details.
 * @returns {SettingsEditor}
 */
export function rebaseOnConflict(editor, conflict) {
  return rebase(editor, { ...editor.base, version: conflict.version, settings: conflict.settings });
}

/**
 * @typedef {{ action: "resend"; sent: SettingsEditor; current: SettingsEditor | undefined }
 *   | { action: "keep-changing"; current: SettingsEditor | undefined }
 *   | { action: "conflict" }} ConflictStep
 */

/**
 * What a write (or a dry run) does when the engine refuses it with a
 * `settings_conflict` (D117):
 *
 * - `conflict`: a setting being sent changed elsewhere too; the person
 *   settles it in the conflict view.
 * - `resend`: none did, and resends are left: `sent` goes again on the new
 *   version, and the editor (`current`, which may hold edits typed since)
 *   follows the new version too.
 * - `keep-changing`: none did, but the resends are used up: the editor
 *   follows the new version and the person is told the settings keep
 *   changing.
 *
 * @param {{
 *   attempt: number;
 *   sent: SettingsEditor;
 *   current: SettingsEditor | undefined;
 *   conflict: { version: string | null; settings: Record<string, unknown> };
 * }} s `attempt` counts from 0; `current` is the editor now (`sent` for a dry run).
 * @returns {ConflictStep}
 */
export function onConflict({ attempt, sent, current, conflict }) {
  const resent = rebaseOnConflict(sent, conflict);
  if (resent.conflicts.length > 0) return { action: "conflict" };
  let followed = current;
  if (current === sent) followed = resent;
  else if (current !== undefined) followed = rebaseOnConflict(current, conflict);
  if (attempt < RESENDS - 1) return { action: "resend", sent: resent, current: followed };
  return { action: "keep-changing", current: followed };
}

/**
 * The editor after a save: the file as the engine wrote it, with what was
 * typed while the write was on its way kept on top of it.
 *
 * @param {SettingsEditor} sent The editor whose patch was written.
 * @param {SettingsEditor} current The editor now (edited since, or `sent`).
 * @param {SettingsView} answer The write's answer.
 * @returns {SettingsEditor}
 */
export function afterSave(sent, current, answer) {
  if (current === sent || sameValue(current.draft, sent.draft)) {
    return createEditor(sent.file, answer);
  }
  // The edits made since are those from the draft that was sent.
  return rebase({ ...current, base: { ...sent.base, settings: sent.draft } }, answer);
}

// ── Notices ───────────────────────────────────────────────────────────────────

/** How to restart the engine on its node (§4.5). */
export const RESTART_HOW =
  "End the engine's board-engine terminal on its node and run `board engine start`, or restart the startup entry `board engine install` wrote.";

/**
 * The restart notice (§12.5), one line per setting written but not yet in use.
 *
 * @param {RestartPending[] | undefined} pending
 */
export function restartNotice(pending) {
  return (pending ?? []).map(
    (p) =>
      `Restart the engine to use the new ${p.setting} (running: ${formatValue(p.running) || "not set"}; in the file: ${formatValue(p.file) || "not set"}).`,
  );
}

/**
 * The line a setting is on in a TOML file's text (1-based), or null when
 * the file doesn't set it. Knows tables (`[review]`), dotted and quoted
 * keys are taken as written.
 *
 * @param {string | null | undefined} text
 * @param {string} path
 */
export function settingLine(text, path) {
  if (typeof text !== "string") return null;
  const parts = path.split(".");
  const key = parts[parts.length - 1];
  const table = parts.slice(0, -1).join(".");
  let current = "";
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = /** @type {string} */ (lines[i]).trim();
    const header = /^\[\s*([^\]]+?)\s*\]/.exec(line);
    if (header && !line.startsWith("[[")) {
      current = /** @type {string} */ (header[1]).replace(/["']/g, "").replace(/\s*\.\s*/g, ".");
      continue;
    }
    const assignment = /^(["']?)([^"'=\s]+)\1\s*=/.exec(line);
    if (assignment && current === table && assignment[2] === key) return i + 1;
  }
  return null;
}

/**
 * Whether an engine URL is on this machine (a loopback host), so that the
 * file paths it names are files here.
 *
 * @param {string | null | undefined} url
 */
export function isLoopbackUrl(url) {
  if (typeof url !== "string") return false;
  const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)/i
    .exec(url.trim())?.[1]
    ?.toLowerCase();
  if (host === undefined) return false;
  return (
    host === "localhost" ||
    host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host) ||
    host.endsWith(".localhost")
  );
}

/**
 * The text of the engine's file as read on this machine, when it is the
 * engine's file: the engine is on loopback and the text hashes to the
 * file's `version` (§12.5). Null otherwise, so no line is shown.
 *
 * @param {string | null | undefined} text What was read here.
 * @param {string | null | undefined} version The file's version, as the engine answered.
 * @param {string | null | undefined} engineUrl
 * @returns {string | null}
 */
export function localFileText(text, version, engineUrl) {
  if (typeof text !== "string" || typeof version !== "string") return null;
  if (!isLoopbackUrl(engineUrl)) return null;
  return sha256Hex(text) === version ? text : null;
}

/** SHA-256's round constants. */
const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/**
 * The SHA-256 of a text's UTF-8 bytes, in hex: the engine's file version
 * (§12.5). The app's runtime has no crypto, so it is computed here.
 *
 * @param {string} text
 */
export function sha256Hex(text) {
  /** @type {number[]} */
  const bytes = [];
  for (const ch of text) {
    let c = /** @type {number} */ (ch.codePointAt(0));
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // A lone surrogate, as UTF-8 encoders write it.
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else
      bytes.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 63),
        0x80 | ((c >> 6) & 63),
        0x80 | (c & 63),
      );
  }
  const bits = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const high = Math.floor(bits / 0x100000000);
  for (const word of [high, bits >>> 0]) {
    bytes.push((word >>> 24) & 255, (word >>> 16) & 255, (word >>> 8) & 255, word & 255);
  }
  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  /** @type {number[]} */
  const w = new Array(64).fill(0);
  const at = (/** @type {number[]} */ list, /** @type {number} */ i) => list[i] ?? 0;
  const rotr = (/** @type {number} */ x, /** @type {number} */ n) => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < bytes.length; block += 64) {
    for (let i = 0; i < 16; i++) {
      const j = block + i * 4;
      w[i] =
        ((at(bytes, j) << 24) |
          (at(bytes, j + 1) << 16) |
          (at(bytes, j + 2) << 8) |
          at(bytes, j + 3)) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const x = at(w, i - 15);
      const y = at(w, i - 2);
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (at(w, i - 16) + s0 + at(w, i - 7) + s1) >>> 0;
    }
    let a = at(hash, 0);
    let b = at(hash, 1);
    let c = at(hash, 2);
    let d = at(hash, 3);
    let e = at(hash, 4);
    let f = at(hash, 5);
    let g = at(hash, 6);
    let h = at(hash, 7);
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + at(K, i) + at(w, i)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    const next = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < 8; i++) hash[i] = (at(hash, i) + at(next, i)) >>> 0;
  }
  return hash.map((x) => x.toString(16).padStart(8, "0")).join("");
}

/**
 * The read-only line for a setting that stays in files (§12.5).
 *
 * @param {SettingInfo} info
 * @param {string | undefined} file The file's path.
 * @param {number | null} [line] The setting's line in it, when known.
 */
export function stayInFilesText(info, file, line = null) {
  const where = file ? ` Change it in ${file}${line !== null ? `, line ${line}` : ""}.` : "";
  return `Stays in files: ${info.why_not ?? "it can't be changed from the views"}.${where}`;
}

/**
 * What a node's page says about its state (`GET /v1/nodes`, §13.3).
 *
 * @param {any} node One of `GET /v1/nodes`' nodes, or undefined.
 */
export function nodeStatus(node) {
  if (node === undefined || node === null) return { text: "not checked yet", tone: "dim" };
  if (node.check_pending) return { text: "checking…", tone: "working" };
  if (node.state === "unknown") {
    return {
      text: `herdr-core doesn't know this machine: run \`hc machine add ${node.node}\` on the control node`,
      tone: "blocked",
    };
  }
  if (node.reachable === false) return { text: node.message ?? "unreachable", tone: "blocked" };
  if (node.ready === false) return { text: node.message ?? "not ready", tone: "blocked" };
  const agents =
    node.running_agents === null || node.running_agents === undefined
      ? ""
      : `, ${node.running_agents} running`;
  return { text: `${node.ready === true ? "ready" : "reachable"}${agents}`, tone: "done" };
}

// ── Closing ───────────────────────────────────────────────────────────────────

/**
 * What the Close button does: close when nothing is unsaved, else ask
 * first; a second press while asking keeps editing.
 *
 * @param {{ dirty: boolean; asking: boolean }} s
 * @returns {"close" | "ask" | "keep-editing"}
 */
export function closeAction(s) {
  if (!s.dirty) return "close";
  return s.asking ? "keep-editing" : "ask";
}

/**
 * The tab to close for this view: the focused tab, when its focused pane is
 * this mod (the person just clicked in it). Null when that can't be told.
 *
 * @param {{ tab: string; pane: string | null } | null} focused
 * @param {{ pane: string; mod?: string; tab: string }[]} panes
 */
export function ownTab(focused, panes) {
  if (focused === null || focused.pane === null) return null;
  const pane = panes.find((p) => p.pane === focused.pane);
  return pane?.mod === SETTINGS_MOD && pane.tab === focused.tab ? pane.tab : null;
}
