// @ts-check
/**
 * The ticket dialog without the app (spec §3.1 Ticket dialog): its tabs, the
 * editable fields as the form shows them, the change (`PATCH
 * /v1/tickets/:key`) an edit makes, the validation problems the engine
 * answers with, the dependency graph, and the history lines. `main.js`
 * draws it. It imports only the contract, so it runs under `bun test`.
 */

import { AGENT_POLICIES, DEFAULT_PRIORITY, RISKS, TICKET_TYPES } from "./lib/contract.js";

/** @typedef {import("./lib/contract.js").Ticket} Ticket */

/** The dialog's tabs, in order (§3.1). */
export const TABS = Object.freeze(
  /** @type {const} */ (["details", "dependencies", "review", "runs", "history"]),
);

/** @typedef {(typeof TABS)[number]} TabId */

/** @type {Record<TabId, string>} */
export const TAB_NAMES = Object.freeze({
  details: "Details",
  dependencies: "Dependencies",
  review: "Review",
  runs: "Runs",
  history: "History",
});

/**
 * The tab to open on: the `tab` prop when it names one (a toast's `details`,
 * `review` or `runs`, D54), else Details.
 *
 * @param {unknown} props
 * @returns {TabId}
 */
export function tabFromProps(props) {
  const tab = /** @type {{ tab?: unknown } | null | undefined} */ (props)?.tab;
  return typeof tab === "string" && /** @type {readonly string[]} */ (TABS).includes(tab)
    ? /** @type {TabId} */ (tab)
    : "details";
}

/**
 * The ticket's key from props, or null without one.
 *
 * @param {unknown} props
 * @returns {string | null}
 */
export function keyFromProps(props) {
  const key = /** @type {{ ticket?: unknown } | null | undefined} */ (props)?.ticket;
  return typeof key === "string" && key !== "" ? key : null;
}

/** @param {string} key */
export function ticketPath(key) {
  return `/v1/tickets/${encodeURIComponent(key)}`;
}

/** @param {string} key */
export function historyPath(key) {
  return `${ticketPath(key)}/history`;
}

// ── The form ─────────────────────────────────────────────────────────────────

/** Fields edited as text. */
export const TEXT_FIELDS = Object.freeze(
  /** @type {const} */ (["title", "parent", "labels", "depends_on", "not_before", "due", "body"]),
);

/** Fields edited by picking one of a few values. */
export const CHOICE_FIELDS = Object.freeze(
  /** @type {const} */ (["type", "priority", "risk", "agent"]),
);

/** @typedef {(typeof TEXT_FIELDS)[number] | (typeof CHOICE_FIELDS)[number]} Field */

/**
 * The values a choice field offers; `""` is "not set" (the workflow or the
 * default decides).
 *
 * @type {Record<(typeof CHOICE_FIELDS)[number], readonly string[]>}
 */
export const CHOICES = Object.freeze({
  type: TICKET_TYPES,
  priority: ["1", "2", "3", "4"],
  risk: ["", ...RISKS],
  agent: ["", ...AGENT_POLICIES],
});

/** How a choice reads on its chip. */
export function choiceLabel(/** @type {Field} */ field, /** @type {string} */ value) {
  if (value !== "") return value;
  if (field === "agent") return "workflow";
  return "unset";
}

/** The fields' labels, also used to name a problem's field. */
/** @type {Record<Field, string>} */
export const FIELD_NAMES = Object.freeze({
  title: "Title",
  type: "Type",
  parent: "Parent",
  labels: "Labels",
  depends_on: "Depends on",
  priority: "Priority",
  risk: "Risk",
  agent: "Agent policy",
  not_before: "Not before",
  due: "Due",
  body: "Description",
});

/**
 * A field of the ticket as the form shows it: lists joined with `, `, the
 * priority as its number (the default when unset), nothing as `""`.
 *
 * @param {Ticket} ticket
 * @param {Field} field
 * @returns {string}
 */
export function fieldText(ticket, field) {
  switch (field) {
    case "labels":
    case "depends_on":
      return (ticket[field] ?? []).join(", ");
    case "priority":
      return String(ticket.priority ?? DEFAULT_PRIORITY);
    default: {
      const value = ticket[field];
      return value === undefined || value === null ? "" : String(value);
    }
  }
}

/**
 * The value a field's text stands for in a change: a list for `labels`
 * (split at commas) and `depends_on` (at commas or spaces), a number for
 * `priority`, `null` for an empty optional field (which clears it). The
 * title and type are sent as they are, so the engine says what is wrong.
 *
 * @param {Field} field
 * @param {string} text
 * @returns {unknown}
 */
export function fieldValue(field, text) {
  switch (field) {
    case "title":
    case "type":
      return text.trim();
    case "body":
      return text;
    case "labels": {
      const list = text
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "");
      return list.length === 0 ? null : list;
    }
    case "depends_on": {
      const list = text.split(/[\s,]+/).filter((s) => s !== "");
      return list.length === 0 ? null : list;
    }
    case "priority": {
      const n = Number(text);
      return text.trim() === "" ? null : Number.isFinite(n) ? n : text;
    }
    default:
      return text.trim() === "" ? null : text.trim();
  }
}

/**
 * The change the form's edits make to `ticket`: each edited field whose
 * value differs from the ticket's, as `PATCH /v1/tickets/:key` takes it
 * (§13.3). Empty when nothing changed.
 *
 * @param {Ticket} ticket The ticket as last loaded.
 * @param {Partial<Record<Field, string>>} edits The form's text, by field.
 * @returns {Record<string, unknown>}
 */
export function buildPatch(ticket, edits) {
  /** @type {Record<string, unknown>} */
  const patch = {};
  for (const [name, text] of Object.entries(edits)) {
    if (text === undefined) continue;
    const field = /** @type {Field} */ (name);
    const value = fieldValue(field, text);
    const current = fieldValue(field, fieldText(ticket, field));
    if (JSON.stringify(value) !== JSON.stringify(current)) patch[field] = value;
  }
  return patch;
}

/**
 * Whether `text` in a field changes the ticket: compared as the change it
 * would send (`buildPatch`), so `a,b` for the labels `[a, b]` is no change.
 *
 * @param {Ticket} ticket
 * @param {Field} field
 * @param {string} text
 */
export function changesField(ticket, field, text) {
  return field in buildPatch(ticket, { [field]: text });
}

/**
 * The edits still different from `ticket`: after a reload, an edit that now
 * matches (someone else made the same change, or it was saved) is dropped.
 *
 * @param {Ticket} ticket
 * @param {Partial<Record<Field, string>>} edits
 * @returns {Partial<Record<Field, string>>}
 */
export function pendingEdits(ticket, edits) {
  const patch = buildPatch(ticket, edits);
  /** @type {Partial<Record<Field, string>>} */
  const left = {};
  for (const [field, text] of Object.entries(edits)) {
    if (field in patch) left[/** @type {Field} */ (field)] = text;
  }
  return left;
}

/**
 * The edits left after a save went through: the ones typed while it was in
 * flight (a field not sent, or changed since it was sent). What was sent is
 * now the ticket's, so it is dropped.
 *
 * @param {Partial<Record<Field, string>>} sent The edits the save sent.
 * @param {Partial<Record<Field, string>>} current The edits now.
 * @returns {Partial<Record<Field, string>>}
 */
export function editsAfterSave(sent, current) {
  /** @type {Partial<Record<Field, string>>} */
  const left = {};
  for (const [field, text] of Object.entries(current)) {
    if (sent[/** @type {Field} */ (field)] !== text) left[/** @type {Field} */ (field)] = text;
  }
  return left;
}

/**
 * Why a save failed, for the dialog: the problems of an `invalid_ticket`
 * (§13.3) by field, and a line for the whole form (the error's message, or
 * the problems of fields the form doesn't show).
 *
 * The engine names a problem with one entry of a list by its path
 * (`depends_on.0`, `labels.1`): it goes under the list's field, naming the
 * entry by its text when the change sent says what it was.
 *
 * @param {unknown} error A `BoardApiError` (or anything thrown).
 * @param {Record<string, unknown>} [sent] The change the save sent (`buildPatch`).
 * @returns {{ message: string; fields: Map<string, string[]>; other: boolean }}
 */
export function saveProblems(error, sent = {}) {
  const e = /** @type {{ message?: unknown; details?: { problems?: unknown } } | null} */ (error);
  /** @type {Map<string, string[]>} */
  const fields = new Map();
  /** @type {string[]} */
  const other = [];
  const problems = Array.isArray(e?.details?.problems) ? e.details.problems : [];
  for (const p of problems) {
    const message = typeof p?.message === "string" ? p.message : String(p);
    const field = typeof p?.field === "string" ? p.field : null;
    const [root = "", ...rest] = field === null ? [] : field.split(".");
    if (field !== null && root in FIELD_NAMES) {
      const text = rest.length === 0 ? message : `${entryName(sent[root], rest)}: ${message}`;
      fields.set(root, [...(fields.get(root) ?? []), text]);
    } else {
      other.push(field === null ? message : `${field}: ${message}`);
    }
  }
  const base =
    typeof e?.message === "string" && e.message !== ""
      ? e.message
      : error instanceof Error
        ? error.message
        : String(error);
  const message =
    other.length > 0
      ? other.join("; ")
      : fields.size > 0
        ? `Not saved: ${[...fields.keys()].map((f) => FIELD_NAMES[/** @type {Field} */ (f)]).join(", ")} ${fields.size === 1 ? "has a problem" : "have problems"}`
        : `Not saved: ${base}`;
  return { message, fields, other: other.length > 0 };
}

/**
 * Names the entry of a list a problem's path points at: `"dash-4"` (its
 * text, when the change sent the list) or `entry 1` (counted from one).
 *
 * @param {unknown} list The list the change sent, if it sent it.
 * @param {string[]} path The path below the field (`["0"]`).
 */
function entryName(list, path) {
  const index = /^\d+$/.test(path[0] ?? "") ? Number(path[0]) : null;
  if (index === null) return path.join(".");
  const value = Array.isArray(list) ? list[index] : undefined;
  return typeof value === "string" ? `"${value}"` : `entry ${index + 1}`;
}

/**
 * The problems left once a field is edited again: that field's are stale,
 * since they were about the text it had.
 *
 * @param {Map<string, string[]> | null} problems
 * @param {string} field
 * @returns {Map<string, string[]> | null}
 */
export function problemsAfterEdit(problems, field) {
  if (problems === null || !problems.has(field)) return problems;
  const left = new Map(problems);
  left.delete(field);
  return left;
}

/**
 * The tab each field is edited on: `depends_on` on Dependencies, the rest
 * on Details.
 *
 * @type {Record<Field, TabId>}
 */
export const FIELD_TABS = Object.freeze({
  title: "details",
  type: "details",
  parent: "details",
  labels: "details",
  depends_on: "dependencies",
  priority: "details",
  risk: "details",
  agent: "details",
  not_before: "details",
  due: "details",
  body: "details",
});

/**
 * The tabs that get the unsaved marker (`•`): those holding a field with an
 * unsaved edit or with a problem from the last save.
 *
 * @param {Partial<Record<Field, string>>} edits
 * @param {ReadonlyMap<string, string[]> | null} problems
 * @returns {Set<TabId>}
 */
export function markedTabs(edits, problems) {
  /** @type {Set<TabId>} */
  const tabs = new Set();
  for (const field of [...Object.keys(edits), ...(problems?.keys() ?? [])]) {
    const tab = FIELD_TABS[/** @type {Field} */ (field)];
    if (tab !== undefined) tabs.add(tab);
  }
  return tabs;
}

/**
 * What Esc does in the dialog (§3.1): inside a field it only leaves the
 * field, so it never reaches the close; with unsaved edits it asks first
 * (and while asking, Esc again keeps editing); otherwise it closes.
 *
 * @param {{ inField: boolean; dirty: boolean; asking: boolean }} state
 * @returns {"leave-field" | "ask" | "keep-editing" | "close"}
 */
export function escapeAction({ inField, dirty, asking }) {
  if (inField) return "leave-field";
  if (asking) return "keep-editing";
  return dirty ? "ask" : "close";
}

// ── Dependencies ─────────────────────────────────────────────────────────────

/**
 * Another ticket as `GET /v1/tickets/:key` lists it.
 *
 * @typedef {{ key: string; title: string | null; status: string | null; done: boolean }} Related
 */

/**
 * @typedef {object} GraphNode
 * @property {string} key
 * @property {string} title
 * @property {string} status
 * @property {"done" | "open" | "missing"} state `missing`: the key names no ticket.
 */

/**
 * @param {Related} r
 * @returns {GraphNode}
 */
function node(r) {
  return {
    key: r.key,
    title: r.title ?? "no such ticket",
    status: r.status ?? "",
    state: r.title === null ? "missing" : r.done ? "done" : "open",
  };
}

/** The glyph of a graph node's state. */
export const NODE_GLYPHS = Object.freeze({ done: "✓", open: "◌", missing: "?" });

/**
 * The dependency graph (§3.1): what the ticket depends on (left, in
 * `depends_on` order), what depends on it (right, in key order), and how
 * many of its dependencies aren't done (a dependency is done only in a
 * `done` state; a missing one blocks too, D37).
 *
 * @param {{ dependencies: Related[]; dependents: Related[] }} detail
 */
export function dependencyGraph(detail) {
  const left = detail.dependencies.map(node);
  return {
    left,
    right: detail.dependents.map(node),
    blocking: left.filter((n) => n.state !== "done").length,
  };
}

// ── History ──────────────────────────────────────────────────────────────────

/**
 * One state change as `GET /v1/tickets/:key/history` sends it.
 *
 * @typedef {{ at: string; exact: boolean; from: string | null; to: string; by: string[] }} StatusChange
 */

/**
 * A history line: when, what happened and who did it. A time that isn't
 * exact is the first version in the new state's (§13.3): the change was
 * made at or before it, shown as `≤ time`.
 *
 * @param {StatusChange} change
 */
export function historyText(change) {
  const what = change.from === null ? `created in ${change.to}` : `${change.from} → ${change.to}`;
  const who = change.by.length === 0 ? "unknown" : change.by.join(", ");
  const time = shortTime(change.at);
  return { when: change.exact ? time : `≤ ${time}`, what, who };
}

/**
 * A date-time as `2026-12-01 14:05`, in the local time zone; the text as
 * it is when it isn't one.
 *
 * @param {string} iso
 */
export function shortTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ── Runs ─────────────────────────────────────────────────────────────────────

/** A run's glyph by its state, as cards and the pulse show them (§3.1). */
export const RUN_GLYPHS = Object.freeze({
  starting: "◌",
  working: "●",
  blocked: "⛔",
  submitted: "✓",
  stopped: "✕",
  failed: "✕",
  cancelled: "⊘",
});

/** The theme colour (`theme()` key) of a run's state. */
export const RUN_COLOURS = Object.freeze({
  starting: "muted",
  working: "working",
  blocked: "blocked",
  submitted: "done",
  stopped: "blocked",
  failed: "blocked",
  cancelled: "dim",
});

/** What each kind of run is called on the Runs tab. */
const RUN_KIND_NAMES = Object.freeze({
  implement: "implementation",
  review: "review",
  plan: "planning",
});

/**
 * One line of the Runs tab (§3.1): profile, node, state, start and end
 * time, and what the run said or why it failed.
 *
 * @param {import("./lib/contract.js").Run} run
 */
export function runText(run) {
  const started = shortTime(run.started_at);
  const ended = run.ended_at === null ? "" : shortTime(run.ended_at);
  // The end on the same day shows only its time.
  const end = ended.slice(0, 10) === started.slice(0, 10) ? ended.slice(11) : ended;
  return {
    glyph: RUN_GLYPHS[run.state] ?? "•",
    colour: RUN_COLOURS[run.state] ?? "muted",
    what: `${RUN_KIND_NAMES[run.kind] ?? run.kind} · ${run.profile} on ${run.node}`,
    state: run.state,
    when: end === "" ? started : `${started} – ${end}`,
    note: run.error ?? run.summary ?? "",
  };
}

/**
 * The Runs tab's runs, newest first (the engine lists them in the order they
 * started).
 *
 * @param {unknown} answer `GET /v1/tickets/:key/runs`
 * @returns {import("./lib/contract.js").Run[]}
 */
export function runsNewestFirst(answer) {
  const runs = /** @type {{ runs?: unknown } | null | undefined} */ (answer)?.runs;
  return Array.isArray(runs) ? [...runs].reverse() : [];
}

// ── Tabs opened by toasts ────────────────────────────────────────────────────

/**
 * @typedef {{ id: string; name: string; active: boolean }} TabLike
 * @typedef {{ id: string; active: boolean; tabs: TabLike[] }} SpaceLike
 * @typedef {{ tab: string; mod?: string }} PaneLike
 */

/**
 * When a ticket view opens as a tab that duplicates one already open (a
 * toast clicked twice, or two toasts for one ticket): the tab to show
 * instead and the new one to close, else null (D54).
 *
 * A toast's action is a fixed app command (`tab.new`), so it can't look
 * for an open tab first; the new view does, as it starts. Its tab is the
 * shown space's active one (a new tab takes focus, and a tab's mods start
 * when it is first shown). The others are tabs in that space named after
 * the ticket with a pane of the ticket view's mod; the first of them is
 * kept. Tabs in other spaces are left alone, so closing the duplicate never
 * closes a space.
 *
 * @param {readonly SpaceLike[]} spaces
 * @param {readonly PaneLike[]} panes
 * @param {string} ticket
 * @param {string} mod The ticket view's mod (`board-ticket`).
 * @returns {{ keep: string; close: string } | null}
 */
export function duplicateTicketTab(spaces, panes, ticket, mod) {
  const space = spaces.find((s) => s.active);
  const mine = space?.tabs.find((t) => t.active);
  if (!space || !mine || mine.name !== ticket) return null;
  const withView = new Set(panes.filter((p) => p.mod === mod).map((p) => p.tab));
  if (!withView.has(mine.id)) return null;
  const other = space.tabs.find((t) => t.id !== mine.id && t.name === ticket && withView.has(t.id));
  return other ? { keep: other.id, close: mine.id } : null;
}

// ── Live reload ──────────────────────────────────────────────────────────────

/**
 * Which changes make the dialog reload the ticket and its history
 * (`affects` on their resources): every change before the ticket has
 * loaded, then the changes in its project. Its dependencies, dependents
 * and children are in the same project, so a change to one of them reloads
 * it too; changes elsewhere, and inbox changes (which carry no project),
 * don't.
 *
 * @param {() => { project: string } | undefined} loaded The loaded ticket, if any.
 * @returns {(change: import("./lib/contract.js").Change) => boolean}
 */
export function ticketViewAffects(loaded) {
  return (change) => {
    const detail = loaded();
    return detail === undefined || ("project" in change && change.project === detail.project);
  };
}
