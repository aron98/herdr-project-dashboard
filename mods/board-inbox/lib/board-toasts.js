// Copied by mods/build.ts from mods/shared/board-toasts.js; do not edit.
// @ts-check
/**
 * Toasts for new inbox items (spec §3.2, D32): which items get one, what it
 * says, and the command it runs when clicked. Any mod that follows the inbox
 * can post them (`postInboxToasts` in `board-io.js`); the seen ids are shared
 * between mods, so each toast goes out once.
 *
 * This file imports nothing, so it runs under `bun test`. Copied into each
 * mod's `lib/` by `mods/build.ts`.
 */

import { TOAST_INBOX_KINDS } from "./contract.js";

/** @typedef {import("./contract.js").InboxItem} InboxItem */
/** @typedef {import("./contract.js").InboxKind} InboxKind */
/** An inbox item as `GET /v1/inbox` sends it, with the ticket's (or draft's) title. */
/** @typedef {InboxItem & { title: string | null }} InboxEntry */
/** @typedef {{ name: string; args: Record<string, unknown> }} AppCommand */
/** @typedef {{ title: string; body?: string; level: "info" | "warning"; action: AppCommand }} Toast */

/** The mod that shows the inbox and the read-only ticket view. */
export const INBOX_MOD = "board-inbox";

/** The shared value (`shared()`) with the ids of the inbox items already seen. */
export const SEEN_KEY = "herdr-board.inbox-seen";

/**
 * What an item is about: the ticket's key, else the project's draft or
 * planning run.
 *
 * @param {InboxItem} item
 */
export function subject(item) {
  if (item.ticket !== null) return item.ticket;
  if (item.draft != null) return `${item.project} draft`;
  if (item.run != null) return `${item.project} planning`;
  return item.project;
}

/**
 * The ticket dialog's tab an item opens on (§3.1, §3.2): Review for review
 * items, Runs for agent items, Details otherwise.
 *
 * @param {InboxKind} kind
 * @returns {"details" | "review" | "runs"}
 */
export function ticketTab(kind) {
  if (kind === "human_review" || kind === "review_exhausted" || kind === "integration_failed") {
    return "review";
  }
  if (kind === "agent_blocked" || kind === "agent_stopped") return "runs";
  return "details";
}

/**
 * The app command that opens an item: the ticket view as a tab (an app
 * command can't open a dialog with props), or the inbox for an item without
 * a ticket.
 *
 * @param {InboxItem} item
 * @returns {AppCommand}
 */
export function openAction(item) {
  if (item.ticket === null) return { name: "mod.open", args: { name: INBOX_MOD } };
  return {
    name: "tab.new",
    args: {
      name: item.ticket,
      mod: INBOX_MOD,
      props: { ticket: item.ticket, tab: ticketTab(item.kind) },
    },
  };
}

/**
 * The toast for a new item, such as "DASH-41 is ready for your review".
 *
 * @param {InboxEntry} item
 * @returns {Toast}
 */
export function toastFor(item) {
  const who = subject(item);
  /** @type {Partial<Record<InboxKind, string>>} */
  const titles = {
    human_review: `${who} is ready for your review`,
    agent_blocked: `${who}: the agent is asking something`,
    agent_stopped:
      item.reason === "the run failed" ? `${who}: the run failed` : `${who}: the agent stopped`,
    review_exhausted: `${who}: the review rounds ran out`,
    due: `${who}: ${item.reason ?? "due soon"}`,
  };
  /** @type {Toast} */
  const toast = {
    title: titles[item.kind] ?? `${who}: ${item.reason ?? item.kind}`,
    level: item.kind === "human_review" || item.kind === "due" ? "info" : "warning",
    action: openAction(item),
  };
  if (item.title !== null) toast.body = item.title;
  return toast;
}

/**
 * Which items to toast, and the ids seen now.
 *
 * Only kinds in `TOAST_INBOX_KINDS` get a toast; the others are only counted
 * (§3.2). A mod's first load only marks what is there as seen, so opening a
 * view doesn't replay old items. The seen ids are those still open, so the
 * list doesn't grow; an item that goes and comes back is new again.
 *
 * @param {readonly InboxEntry[]} items The whole inbox, not filtered to a project.
 * @param {readonly string[]} seen Ids seen before, by any mod.
 * @param {boolean} first Whether this is the mod's first load.
 * @returns {{ toast: InboxEntry[]; seen: string[] }}
 */
export function newToasts(items, seen, first) {
  const known = new Set(seen);
  /** @type {readonly string[]} */
  const kinds = TOAST_INBOX_KINDS;
  const toast = first
    ? []
    : items.filter((item) => !known.has(item.id) && kinds.includes(item.kind));
  return { toast, seen: items.map((item) => item.id).sort() };
}

/**
 * Whether two sorted id lists are the same, so the shared value is written
 * only when it changes (writing it redraws every mod).
 *
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 */
export function sameIds(a, b) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}
