// @ts-check
/**
 * How an inbox line reads (spec §3.1 Level 1): its glyph, why it is here,
 * its age, its colour and whether it can be dismissed. Imports nothing from
 * Herdr, so it runs under `bun test`; `main.js` draws it.
 */

import { earliestReset, exhaustedReason, waitLines } from "./lib/account-views.js";
import { NOT_SHOWN_WITHOUT_TICKET, nativeAddress } from "./lib/board-agent.js";
import { ticketTab } from "./lib/board-toasts.js";
import { endQuestion } from "./lib/chat-views.js";
import { DISMISSIBLE_INBOX_KINDS } from "./lib/contract.js";
import { elevationActions, inboxRunActions } from "./lib/run-actions.js";

/** @typedef {import("./lib/contract.js").InboxItem} InboxItem */
/** @typedef {import("./lib/contract.js").InboxKind} InboxKind */
/** @typedef {import("./lib/contract.js").StateCategory} StateCategory */
/** @typedef {import("./lib/run-actions.js").RunAction} RunAction */
/** @typedef {import("./lib/run-actions.js").ElevationAction} ElevationAction */
/** @typedef {import("./lib/run-actions.js").ElevationView} ElevationView */
/**
 * An item with its permission sets (§7.12) and whether its ticket waits for
 * the person's Accept (§14.7), as `GET /v1/inbox` sends it: an
 * `elevation` item's to sign off, and those a restart of an `agent_stopped`
 * item's run approves again.
 *
 * @typedef {import("./lib/board-toasts.js").InboxEntry & {
 *   elevation?: ElevationView;
 *   restart_sets?: string[];
 *   awaits_acceptance?: true;
 *   restartable?: true;
 * }} InboxEntry
 */

/** The glyph of each kind (§3.1). */
export const GLYPHS = Object.freeze(
  /** @type {Record<InboxKind, string>} */ ({
    human_review: "◐",
    agent_blocked: "⛔",
    agent_stopped: "✕",
    state_removed: "⇄",
    integration_failed: "⚠",
    pr_closed: "⊗",
    pr_blocked: "⧖",
    pr_failed: "↯",
    pr_merged: "⇲",
    review_exhausted: "↻",
    triage: "＋",
    draft: "✎",
    due: "⏰",
    schedule_skipped: "⏲",
    auto_done: "✓",
    sync_conflict: "⇋",
    sync_refused: "⊘",
    sync_failed: "⇣",
    sync_unlinked: "⊖",
    update_available: "⇡",
    update_failed: "↯",
    update_done: "↥",
    accounts_exhausted: "⏸",
    elevation: "⚿",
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
    pr_closed: "its pull request was closed without merging",
    pr_blocked: "its pull request can't merge",
    pr_failed: "a step on its pull request failed",
    pr_merged: "its work was merged, but the ticket stays where it is",
    review_exhausted: "the review rounds ran out",
    triage: "discovered by an agent",
    draft: "a breakdown is ready to accept",
    due: "due soon",
    schedule_skipped: "a scheduled run was skipped",
    auto_done: "closed without human review",
    sync_conflict: "changed on both the board and GitHub",
    sync_refused: "a change from GitHub wasn't taken",
    sync_failed: "the issue sync fails",
    sync_unlinked: "its issue is gone from GitHub",
    update_available: "a newer release is available",
    update_failed: "an update failed",
    update_done: "updated",
    accounts_exhausted: "runs wait for an account of the pool",
    elevation: "asks for permission sets that need your sign-off",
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
 * Whether an item offers "Go to agent" (§3.1 Level 1, §7.10): an
 * `agent_blocked` item that names its run, or the `agent_stopped` item of an
 * agent that rests and may have asked something (`rested`, §7.8). A planning or chat run's item
 * has no ticket; it gets there only natively (below).
 *
 * @param {{ kind: InboxKind; ticket?: string | null; run?: string | null | undefined; rested?: true | undefined }} item
 */
export function canGoToAgent(item) {
  const asks = item.kind === "agent_blocked" || (item.kind === "agent_stopped" && item.rested);
  return Boolean(asks) && typeof item.run === "string";
}

/**
 * "Go to agent" for an item without a ticket (a planning or chat run): its runs
 * can't be listed by ticket, and `board attach` takes a ticket key, so the
 * app's own `agent.focus` on the terminal labelled with the run is the one
 * way there.
 *
 * @param {string} run The run's id.
 * @param {import("./lib/board-agent.js").AppView} app
 * @returns {import("./lib/board-agent.js").AgentRoute}
 */
export function agentRouteWithoutTicket(run, app) {
  const address = nativeAddress({ id: run, terminal: null }, app);
  if (address === null) {
    return { kind: "none", reason: NOT_SHOWN_WITHOUT_TICKET };
  }
  return { kind: "native", address, command: { name: "agent.focus", args: { terminal: address } } };
}

/**
 * What clicking a line opens in the ticket mod (`board-ticket`): its
 * ticket on the tab the item is about, or for a `draft` item the draft
 * view (§9.1). Null when there is nothing to open.
 *
 * @param {{ kind: InboxKind; ticket: string | null; draft?: string | null | undefined }} item
 * @returns {{ ticket: string; tab: string } | { draft: string } | null}
 */
export function openProps(item) {
  if (item.ticket !== null) return { ticket: item.ticket, tab: ticketTab(item.kind) };
  if (typeof item.draft === "string" && item.draft !== "") return { draft: item.draft };
  return null;
}

/** The mod whose Chat shows a project's chats (§3.1). */
const BOARD_MOD = "board-view";

/**
 * The app command that opens a chat (§9.3) in the board mod's Chat, as a
 * tab: what an item about a chat run opens, and a waiting chat of the
 * pool's item.
 *
 * @param {string} project
 * @param {string} chat
 * @param {string | null} configPath The `client.toml` the inbox reads, if not the default one.
 */
export function openChatCommand(project, chat, configPath = null) {
  return {
    name: "tab.new",
    args: {
      name: `Chat · ${project}`,
      mod: BOARD_MOD,
      props: {
        project,
        view: "chat",
        chat,
        ...(configPath !== null && { client_toml: configPath }),
      },
    },
  };
}

/**
 * A waiting chat the pool's item lists (§3.1), to open or to end: its run,
 * and End chat's question, which carries the request it asks about. Null
 * for anything else that waits.
 *
 * @param {{ waiting?: readonly { chat?: string | undefined; project: string; title: string | null; run: string | null }[] | undefined }} item
 * @param {string | null} chat
 */
export function waitingChat(item, chat) {
  const wait = item.waiting?.find((w) => chat !== null && w.chat === chat);
  if (wait === undefined || chat === null || wait.run === null) return null;
  const { project, run } = wait;
  return {
    project,
    chat,
    run,
    question: endQuestion({ id: chat, project, title: wait.title ?? chat }),
  };
}

/**
 * Where a `sync_failed` item opens (§3.1): the project's settings on its
 * issue sync, as a tab. Null for any other item.
 *
 * @param {{ kind: InboxKind; project: string | null }} item
 * @param {string | null} configPath The `client.toml` this view reads, if not the usual one.
 */
export function syncSettingsCommand(item, configPath) {
  if (item.kind !== "sync_failed" || item.project === null) return null;
  return {
    name: "tab.new",
    args: {
      name: `Settings · ${item.project}`,
      mod: "board-settings",
      props: {
        project: item.project,
        section: "sync",
        ...(configPath !== null && { client_toml: configPath }),
      },
    },
  };
}

/**
 * What an update item (§4.6) shows under its line when selected, as it has
 * no ticket to open: its release and the whole reason, which names the
 * command to run. Null for any other item.
 *
 * @param {{ kind: InboxKind; project: string | null; version?: string | null | undefined; reason?: string | undefined }} item
 * @returns {string | null}
 */
export function updateDetails(item) {
  if (item.project !== null || item.kind === "accounts_exhausted") return null;
  const text = item.reason ?? WHY[item.kind];
  return item.version != null && !text.includes(item.version) ? `v${item.version}: ${text}` : text;
}

/**
 * What an `accounts_exhausted` item shows under its line when selected
 * (§3.1): the earliest reset, and what waits, each ticket to open and a
 * planning run to cancel. Null for any other item.
 *
 * @param {{ kind: InboxKind; until?: string | undefined; waiting?: Parameters<typeof waitLines>[0]["waiting"] }} item
 * @param {Date} now
 */
export function accountWaits(item, now) {
  if (item.kind !== "accounts_exhausted") return null;
  return { reset: earliestReset(item, now) ?? "", lines: waitLines(item, now) };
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
  if (
    kind === "agent_blocked" ||
    kind === "agent_stopped" ||
    kind === "integration_failed" ||
    kind === "pr_failed" ||
    kind === "sync_failed" ||
    kind === "update_failed"
  ) {
    return "blocked";
  }
  return isDismissible(kind) ? "info" : "needs";
}

/**
 * The line's "why it is here": the engine's reason, else the kind's; the
 * pool's item gives its reset in local time (§7.11).
 *
 * @param {{ kind: InboxKind; reason?: string | undefined; until?: string | undefined; waiting?: Parameters<typeof waitLines>[0]["waiting"] }} item
 * @param {Date} [now]
 */
export function why(item, now = new Date()) {
  return exhaustedReason(item, now) ?? item.reason ?? WHY[item.kind] ?? item.kind;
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
 * When the inbox opens as a tab that duplicates one already open (a toast
 * for an item without a ticket clicked twice, D57): the tab to show
 * instead and the new one to close, else null. board-ticket does the same
 * for a ticket's tab.
 *
 * A toast's action is a fixed app command (`tab.new`), so it can't look
 * for an open tab first; the new view does, as it starts. Its tab is the
 * shown space's active one (a new tab takes focus, and a tab's mods start
 * when it is first shown). The others are tabs in that space named after
 * it with a `board-inbox` pane; the first of them is kept. Tabs in
 * other spaces are left alone, so closing the duplicate never closes a
 * space.
 *
 * @param {readonly SpaceLike[]} spaces
 * @param {readonly PaneLike[]} panes
 * @param {string} ticket The tab's name (`Inbox`).
 * @param {string} mod The view's mod (`board-inbox`).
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
 * The run action still asking first, if any: a question is about the
 * selected item, so it is dropped once the selection moves to another item
 * (a click or a key) or the item leaves the inbox (a reload), or the pool's
 * item no longer lists the run (§7.11), else it would hide and keep
 * swallowing keys.
 *
 * @template {{ item: string; run?: string }} Q
 * @param {Q | null} confirming
 * @param {readonly { id: string; waiting?: readonly { run: string | null }[] | undefined }[]} items The inbox's items, as shown.
 * @param {number} selected The selected line.
 * @returns {Q | null}
 */
export function pendingQuestion(confirming, items, selected) {
  if (confirming === null) return null;
  const item = items[selected];
  if (item?.id !== confirming.item) return null;
  if (item.waiting && !item.waiting.some((w) => w.run === confirming.run)) return null;
  return confirming;
}

/**
 * Which line is selected in `items`: the item that was, wherever it is by
 * now; when it is gone, the line in its place, and `fell` says so.
 *
 * @param {number} selected The selected line of the items drawn last.
 * @param {readonly string[]} drawn Their ids.
 * @param {readonly { id: string }[]} items
 */
export function keptSelection(selected, drawn, items) {
  const id = drawn[selected];
  const at = items.findIndex((item) => item.id === id);
  if (at >= 0) return { selected: at, fell: false };
  const near = Math.max(0, Math.min(selected, items.length - 1));
  return { selected: near, fell: id !== undefined && items.length > 0 };
}

/** The keys of the run actions on the selected line (§7.8). */
export const RUN_ACTION_KEYS = Object.freeze(
  /** @type {Record<string, RunAction>} */ ({ r: "restart", t: "take-over", c: "cancel" }),
);

/** The key that does an action, for its button's hint. */
export function runActionKey(/** @type {RunAction} */ action) {
  return Object.entries(RUN_ACTION_KEYS).find(([, a]) => a === action)?.[0] ?? "";
}

/**
 * The keys of an `elevation` item's sign-off (§7.12). `x` dismisses other
 * items; an elevation can't be dismissed.
 */
export const ELEVATION_KEYS = Object.freeze(
  /** @type {Record<string, ElevationAction>} */ ({
    a: "approve",
    x: "refuse",
  }),
);

/**
 * The sign-off a key asks for on an item, if the item offers it
 * (`elevationActions`), else null.
 *
 * @param {{ elevation?: ElevationView | undefined }} item
 * @param {string} key
 * @returns {ElevationAction | null}
 */
export function elevationForKey(item, key) {
  const action = ELEVATION_KEYS[key];
  if (action === undefined || item.elevation === undefined) return null;
  return elevationActions(item.elevation).includes(action) ? action : null;
}

/** The key that does a sign-off, for its button's hint. */
export function elevationKey(/** @type {ElevationAction} */ action) {
  return Object.entries(ELEVATION_KEYS).find(([, a]) => a === action)?.[0] ?? "";
}

/**
 * The run action a key asks for on an item, if the item offers it
 * (`inboxRunActions`), else null.
 *
 * @param {{ kind: InboxKind; ticket: string | null; run?: string | null | undefined; run_kind?: "implement" | "review" | "plan" | "chat" | null | undefined; state_category?: StateCategory | null | undefined; awaits_acceptance?: boolean | undefined; restartable?: boolean | undefined }} item
 * @param {string} key
 * @returns {RunAction | null}
 */
export function runActionForKey(item, key) {
  const action = RUN_ACTION_KEYS[key];
  return action !== undefined && inboxRunActions(item).includes(action) ? action : null;
}
