// Copied by mods/build.ts from mods/shared/board-toasts.js; do not edit.
// @ts-check
/**
 * Toasts for new inbox items (spec §3.2, D32): which items get one, what it
 * says, and the command it runs when clicked. Any live board mod can post
 * them (`followInboxToasts` in `board-io.js`); the seen ids are shared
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

/** The mod that shows the inbox. */
export const INBOX_MOD = "board-inbox";

/** The name of the tab a toast opens the inbox in. */
export const INBOX_TAB = "Inbox";

/** The mod that shows a ticket: the ticket dialog, also opened as a tab (D54). */
export const TICKET_MOD = "board-ticket";

/** The shared value (`shared()`) with the inbox items already seen ({@link Seen}). */
export const SEEN_KEY = "herdr-board.inbox-seen";

/** The whole inbox, which toasts follow. */
export const INBOX_PATH = "/v1/inbox";

/** What the engine's own update items (spec §4.6) are about: they have no project. */
export const ENGINE_SUBJECT = "board-engine";

/** What the pool's `accounts_exhausted` item is about (§7.11). */
export const ACCOUNTS_SUBJECT = "accounts";

/**
 * What an item is about: the ticket's key, else the project's draft,
 * planning run or chat, else the engine (its update items).
 *
 * @param {InboxItem} item
 */
export function subject(item) {
  if (item.ticket !== null) return item.ticket;
  if (item.kind === "accounts_exhausted") return ACCOUNTS_SUBJECT;
  if (item.project === null) return ENGINE_SUBJECT;
  if (item.draft != null) return `${item.project} draft`;
  if (item.chat != null) return `${item.project} chat`;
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
  if (
    kind === "human_review" ||
    kind === "review_exhausted" ||
    kind === "integration_failed" ||
    kind === "pr_closed" ||
    kind === "pr_blocked"
  ) {
    return "review";
  }
  if (kind === "agent_blocked" || kind === "agent_stopped") return "runs";
  return "details";
}

/**
 * The app command that opens an item: the ticket view as a tab named after
 * the ticket (an app command can't open a dialog with props; D54), or the
 * inbox as a tab named {@link INBOX_TAB} for an item without a ticket
 * (`mod.open` would toggle it, closing an inbox popup that is open). Clicked
 * again, the new tab shows the one already open and closes itself
 * (`duplicateTicketTab` in board-ticket and board-inbox).
 *
 * @param {InboxItem} item
 * @returns {AppCommand}
 */
export function openAction(item) {
  if (item.ticket === null) {
    return { name: "tab.new", args: { name: INBOX_TAB, mod: INBOX_MOD, props: {} } };
  }
  return {
    name: "tab.new",
    args: {
      name: item.ticket,
      mod: TICKET_MOD,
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
    agent_blocked: `${who}: ${item.reason ?? "the agent is asking something"}`,
    agent_stopped:
      item.reason === "the run failed" ? `${who}: the run failed` : `${who}: the agent stopped`,
    review_exhausted: `${who}: the review rounds ran out`,
    due: `${who}: ${item.reason ?? "due soon"}`,
    pr_closed: `${who}: its pull request was closed without merging`,
    accounts_exhausted: `No account of the pool is free: ${poolReason(item)}`,
    pr_blocked: `${who}: its pull request can't merge`,
    sync_conflict: `${who}: changed on both the board and GitHub`,
    update_failed:
      item.version != null
        ? `${who}: the update to v${item.version} failed`
        : `${who}: an update check failed`,
    elevation: `${who} asks for permission sets that need your sign-off`,
  };
  /** @type {Toast} */
  const toast = {
    title: titles[item.kind] ?? `${who}: ${item.reason ?? item.kind}`,
    level: item.kind === "human_review" || item.kind === "due" ? "info" : "warning",
    action: openAction(item),
  };
  if (item.title !== null) toast.body = item.title;
  // The pool's title has its reason already.
  else if (item.project === null && item.kind !== "accounts_exhausted" && item.reason !== undefined)
    toast.body = item.reason;
  return toast;
}

/**
 * The pool's reason with its reset in local time (the engine gives it as an
 * ISO time), as `resetText` of `packages/core/accounts/views.ts` writes it;
 * `packages/web/toasts-parity.test.ts` keeps the two in step.
 *
 * @param {InboxEntry} item
 */
function poolReason(item) {
  const reason = item.reason ?? "runs wait";
  const until = new Date(item.until ?? "");
  if (item.until === undefined || Number.isNaN(until.getTime())) return reason;
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  const time = `${pad(until.getHours())}:${pad(until.getMinutes())}`;
  const ahead = until.getTime() - Date.now();
  // `Fri Dec 25 2026`
  const [weekday, month] = until.toDateString().split(" ");
  let when = `${until.getDate()} ${month} ${time}`;
  if (until.toDateString() === new Date().toDateString()) when = time;
  else if (ahead > 0 && ahead < 6 * 24 * 60 * 60_000) when = `${weekday} ${time}`;
  return reason.replace(item.until, when);
}

/** How long a seen id is kept after its item is gone (ms). */
export const SEEN_GRACE_MS = 10 * 60_000;

/** The shared seen list: each item id and when a mod first saw it (ms since the epoch). */
/** @typedef {Record<string, number>} Seen */

/**
 * The shared seen list from `shared()`: anything else (absent, or an older
 * format) reads as empty.
 *
 * @param {unknown} value
 * @returns {Seen}
 */
export function readSeen(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  /** @type {Seen} */
  const seen = {};
  for (const [id, at] of Object.entries(value)) if (typeof at === "number") seen[id] = at;
  return seen;
}

/**
 * Which items to toast, the shared seen list after this load, and this
 * mod's own baseline.
 *
 * Only kinds in `TOAST_INBOX_KINDS` get a toast; the others are only counted
 * (§3.2). A mod's first load (`baseline` null) toasts nothing and keeps what
 * it found as its own baseline, without claiming it in the shared list:
 * another mod whose feed hasn't caught up yet still toasts an item that
 * arrived just before. Later loads toast what neither the shared list nor
 * the baseline has, and merge every open id into the shared list. An id
 * stays there while its item is open and {@link SEEN_GRACE_MS} after, so a
 * mod that is a little behind can't drop it and make another toast it again.
 *
 * @param {readonly InboxEntry[]} items The whole inbox, not filtered to a project.
 * @param {Seen} seen The shared seen list.
 * @param {readonly string[] | null} baseline Ids from this mod's first load, null before it.
 * @param {number} now ms since the epoch.
 * @returns {{ toast: InboxEntry[]; seen: Seen; baseline: string[] }}
 */
export function newToasts(items, seen, baseline, now) {
  const ids = items.map((item) => item.id);
  const open = new Set(ids);
  if (baseline === null) return { toast: [], seen, baseline: [...ids].sort() };
  const base = new Set(baseline);
  /** @type {readonly string[]} */
  const kinds = TOAST_INBOX_KINDS;
  const toast = items.filter(
    (item) => !Object.hasOwn(seen, item.id) && !base.has(item.id) && kinds.includes(item.kind),
  );
  /** @type {Seen} */
  const next = {};
  for (const [id, at] of Object.entries(seen)) {
    if (open.has(id) || now - at < SEEN_GRACE_MS) next[id] = at;
  }
  for (const id of ids) if (!Object.hasOwn(next, id)) next[id] = now;
  return { toast, seen: next, baseline: baseline.filter((id) => open.has(id)) };
}

/**
 * Whether two seen lists are the same, so the shared value is written only
 * when it changes (writing it redraws every mod).
 *
 * @param {Seen} a
 * @param {Seen} b
 */
export function sameSeen(a, b) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((id) => b[id] === a[id]);
}

/**
 * @typedef {object} ToasterIo
 * @property {() => unknown} getSeen Reads the shared seen list.
 * @property {(seen: Seen) => void} setSeen Writes it.
 * @property {(toast: Toast) => void} notify Posts a toast.
 * @property {() => number} now
 */

/**
 * One mod's toaster: call {@link update} with the whole inbox after each
 * load. Every live board mod may run one (the pulse drawer, the inbox): the
 * shared seen list makes each toast go out once.
 */
export class InboxToaster {
  /** @param {ToasterIo} io */
  constructor(io) {
    this.io = io;
    /** @type {string[] | null} */
    this.baseline = null;
  }

  /** @param {readonly InboxEntry[]} items The whole inbox, not filtered to a project. */
  update(items) {
    const seen = readSeen(this.io.getSeen());
    const next = newToasts(items, seen, this.baseline, this.io.now());
    this.baseline = next.baseline;
    if (!sameSeen(seen, next.seen)) this.io.setSeen(next.seen);
    for (const item of next.toast) this.io.notify(toastFor(item));
  }
}

/**
 * The client side of {@link InboxToaster}: follows the whole inbox on
 * `client` (reusing its `/v1/inbox` resource if it has one) and returns a
 * hook to call whenever the client updates; it posts toasts once per load.
 * A failure to post is logged, never thrown, so it can't stop the client.
 *
 * @param {import("./board-client.js").BoardClient} client
 * @param {ToasterIo & { log?: (message: string) => void }} io
 * @returns {() => void}
 */
export function inboxToastHook(client, io) {
  /** @type {import("./board-client.js").Resource<{ items: InboxEntry[] }>} */
  const inbox = client.resources.find((r) => r.path === INBOX_PATH) ?? client.resource(INBOX_PATH);
  const toaster = new InboxToaster(io);
  /** @type {Date | null} */
  let loadedAt = null;
  return () => {
    if (inbox.data === undefined || inbox.loadedAt === loadedAt) return;
    loadedAt = inbox.loadedAt;
    try {
      toaster.update(inbox.data.items);
    } catch (error) {
      io.log?.(`board: couldn't post inbox toasts: ${error}`);
    }
  };
}
