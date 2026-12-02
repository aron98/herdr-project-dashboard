// @ts-check
/**
 * How an inbox line reads (spec §3.1 Level 1): its glyph, why it is here,
 * its age, its colour and whether it can be dismissed. Imports nothing from
 * Herdr, so it runs under `bun test`; `main.js` draws it.
 */

import { DISMISSIBLE_INBOX_KINDS } from "./lib/contract.js";

/** @typedef {import("./lib/contract.js").InboxItem} InboxItem */
/** @typedef {import("./lib/contract.js").InboxKind} InboxKind */

/** The glyph of each kind (§3.1). */
export const GLYPHS = Object.freeze(
  /** @type {Record<InboxKind, string>} */ ({
    human_review: "◐",
    agent_blocked: "⛔",
    agent_stopped: "✕",
    state_removed: "⇄",
    integration_failed: "⚠",
    review_exhausted: "↻",
    triage: "＋",
    draft: "✎",
    due: "⏰",
    schedule_skipped: "⏲",
    auto_done: "✓",
  }),
);

/** Why an item is here, when the engine gives no reason of its own. */
const WHY = Object.freeze(
  /** @type {Record<InboxKind, string>} */ ({
    human_review: "waits for your review",
    agent_blocked: "the agent is asking something",
    agent_stopped: "the run ended without submitting",
    state_removed: "its state left the workflow",
    integration_failed: "didn't integrate cleanly",
    review_exhausted: "the review rounds ran out",
    triage: "discovered by an agent",
    draft: "a breakdown is ready to accept",
    due: "due soon",
    schedule_skipped: "a scheduled run was skipped",
    auto_done: "closed without human review",
  }),
);

/**
 * Whether the person can dismiss an item: only the informational kinds
 * (§3.1); the others go when their cause is resolved.
 *
 * @param {InboxKind} kind
 */
export function isDismissible(kind) {
  /** @type {readonly string[]} */
  const kinds = DISMISSIBLE_INBOX_KINDS;
  return kinds.includes(kind);
}

/**
 * How urgent a kind looks: `blocked` (something is stuck), `needs` (waits on
 * the person) or `info`. The view uses the theme's `blocked`, `done` and
 * `muted` colours for them, as the pulse does for its rows.
 *
 * @param {InboxKind} kind
 * @returns {"blocked" | "needs" | "info"}
 */
export function tone(kind) {
  if (kind === "agent_blocked" || kind === "agent_stopped" || kind === "integration_failed") {
    return "blocked";
  }
  return isDismissible(kind) ? "info" : "needs";
}

/**
 * The line's "why it is here": the engine's reason, else the kind's.
 *
 * @param {{ kind: InboxKind; reason?: string | undefined }} item
 */
export function why(item) {
  return item.reason ?? WHY[item.kind] ?? item.kind;
}

/**
 * A short age: `now`, `5m`, `3h`, `2d`, `6w`.
 *
 * @param {string} since An ISO date-time.
 * @param {Date} now
 */
export function age(since, now) {
  const ms = now.getTime() - Date.parse(since);
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

/**
 * The inbox's path, filtered to a project or not.
 *
 * @param {string | null} project
 */
export function inboxPath(project) {
  return project === null ? "/v1/inbox" : `/v1/inbox?project=${encodeURIComponent(project)}`;
}

/**
 * The dismiss endpoint of an item (§13.3).
 *
 * @param {string} id
 */
export function dismissPath(id) {
  return `/v1/inbox/${encodeURIComponent(id)}/dismiss`;
}

/**
 * What a failed dismissal means:
 * - `unsupported`: the engine has no dismiss endpoint (an engine older than
 *   M2.5 answers 404 "no such endpoint" or 405), so the view hides the
 *   buttons and says why;
 * - `gone`: the item is no longer open (404), so the view just reloads;
 * - `failed`: anything else, shown as an error.
 *
 * @param {unknown} error A `BoardApiError` (or anything thrown).
 * @returns {"unsupported" | "gone" | "failed"}
 */
export function dismissOutcome(error) {
  const e = /** @type {{ status?: unknown; message?: unknown } | null} */ (error);
  const status = typeof e?.status === "number" ? e.status : 0;
  if (status === 405) return "unsupported";
  if (status === 404) {
    const message = typeof e?.message === "string" ? e.message : "";
    return message.startsWith("no such endpoint") ? "unsupported" : "gone";
  }
  return "failed";
}

/**
 * @typedef {{ id: string; name: string; active: boolean }} TabLike
 * @typedef {{ id: string; active: boolean; tabs: TabLike[] }} SpaceLike
 * @typedef {{ tab: string; mod?: string }} PaneLike
 */

/**
 * When a ticket view (or the inbox) opens as a tab that duplicates one
 * already open (a toast clicked twice, or two toasts for one ticket): the
 * tab to show instead and the new one to close, else null.
 *
 * A toast's action is a fixed app command (`tab.new`), so it can't look
 * for an open tab first; the new view does, as it starts. Its tab is the
 * shown space's active one (a new tab takes focus, and a tab's mods start
 * when it is first shown). The others are tabs in that space named after
 * the ticket with a `board-inbox` pane; the first of them is kept. Tabs in
 * other spaces are left alone, so closing the duplicate never closes a
 * space.
 *
 * @param {readonly SpaceLike[]} spaces
 * @param {readonly PaneLike[]} panes
 * @param {string} ticket The tab's name: the ticket's key, or `Inbox` for the inbox.
 * @param {string} mod The ticket view's mod (`board-inbox`).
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

/**
 * Which changes make the read-only ticket view reload (`affects` on its
 * resource): every change before the ticket has loaded, then the changes in
 * its project. Its dependencies, dependents and children are in the same
 * project, so a change to one of them reloads it too; changes elsewhere,
 * and inbox changes (which carry no project), don't.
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
