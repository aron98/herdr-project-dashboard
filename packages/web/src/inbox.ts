/**
 * How the inbox reads on the web (§3.1 Level 1), with the same glyphs,
 * wording and tones as the inbox mod (`mods/board-inbox/inbox.js`), and
 * which new items are announced (§3.2, §3.4). Types only from the core, so
 * its schemas stay out of the page.
 */
import type { ElevationView, InboxItem, InboxKind } from "@herdr-board/core";
import { exhaustedReason } from "@herdr-board/core/account-views";
import { offersAgent } from "@herdr-board/core/run-actions";
import {
  ACCOUNTS_SECTION_PATH,
  agentPath,
  chatPagePath,
  draftPath,
  homePath,
  SETTINGS_PATH,
  syncSectionPath,
  type TicketTab,
  ticketPath,
} from "./routes.ts";

/** An inbox item as `GET /v1/inbox` sends it, with the ticket's (or draft's) title. */
export type InboxEntry = InboxItem & {
  title: string | null;
  /** For an `elevation` item: what the person signs off (§7.12). */
  elevation?: ElevationView;
  /** For an `agent_stopped` item: the sets a restart grants again (§7.12). */
  restart_sets?: string[];
  /** When its ticket waits for the person's Accept (§14.7). */
  awaits_acceptance?: true;
  /** For an `agent_stopped` item of a review or planning run: it can be restarted (§7.8). */
  restartable?: true;
  /** When its project is paused (§7.1). */
  paused?: true;
};

/** The glyph of each kind (§3.1). */
export const GLYPHS: Readonly<Record<InboxKind, string>> = {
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
};

/** Why an item is here, when the engine gives no reason of its own. */
const WHY: Readonly<Record<InboxKind, string>> = {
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
};

/** Only informational kinds can be dismissed (§3.1); as the core's `DISMISSIBLE_INBOX_KINDS`. */
export const DISMISSIBLE_KINDS: readonly InboxKind[] = [
  "auto_done",
  "schedule_skipped",
  "state_removed",
  "sync_refused",
  "sync_unlinked",
  "update_available",
  "update_failed",
  "update_done",
];

/** New items of these kinds are announced (§3.2); as the core's `TOAST_INBOX_KINDS`. */
export const NOTIFY_KINDS: readonly InboxKind[] = [
  "human_review",
  "agent_blocked",
  "agent_stopped",
  "review_exhausted",
  "due",
  "pr_closed",
  "accounts_exhausted",
  "pr_blocked",
  "sync_conflict",
  "update_failed",
  "elevation",
];

export function isDismissible(kind: InboxKind): boolean {
  return DISMISSIBLE_KINDS.includes(kind);
}

/** How urgent an item looks: stuck, waiting on the person, or informational. */
export function tone(kind: InboxKind): "blocked" | "needs" | "info" {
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
 */
export function why(
  item: Pick<InboxItem, "kind" | "reason" | "until" | "waiting">,
  now: Date = new Date(),
): string {
  return exhaustedReason(item, now) ?? item.reason ?? WHY[item.kind] ?? item.kind;
}

/** A short age: `now`, `5m`, `3h`, `2d`, `6w`. */
export function age(since: string, now: Date): string {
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

/** What the engine's own update items (§4.6) are about: they have no project. */
export const ENGINE_SUBJECT = "board-engine";

/** What the pool's `accounts_exhausted` item is about (§7.11). */
export const ACCOUNTS_SUBJECT = "accounts";

/**
 * What an item is about: the ticket's key, else the project's draft,
 * planning run or chat, else the engine (its update items).
 */
export function subject(item: InboxItem): string {
  if (item.ticket !== null) return item.ticket;
  if (item.kind === "accounts_exhausted") return ACCOUNTS_SUBJECT;
  if (item.project === null) return ENGINE_SUBJECT;
  if (item.draft != null) return `${item.project} draft`;
  if (item.chat != null) return `${item.project} chat`;
  if (item.run != null) return `${item.project} planning`;
  return item.project;
}

/** The ticket tab an item opens on (§3.2): Review for review items, Runs for agent items. */
export function ticketTab(kind: InboxKind): TicketTab {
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
 * Where **Open** goes (§3.1): the ticket on the right tab, a draft's page,
 * the chat of a chat run (§9.3), for a failing issue sync the project's settings on it, for a
 * planning run the project's inbox, or, for the engine's own update
 * items, the Settings page, which shows its update state.
 */
export function openPath(item: InboxItem): string {
  if (item.ticket !== null) return ticketPath(item.ticket, ticketTab(item.kind));
  if (item.draft != null) return draftPath(item.draft);
  // The pool's item: the Settings page's Accounts section (§3.1).
  if (item.kind === "accounts_exhausted") return ACCOUNTS_SECTION_PATH;
  if (item.project === null) return SETTINGS_PATH;
  if (item.chat != null) return chatPagePath(item.project, item.chat);
  if (item.kind === "sync_failed") return syncSectionPath(item.project);
  return homePath(item.project);
}

/**
 * Where **Go to agent** goes (§7.10), for an item that names its run: an
 * `agent_blocked` one, or the `agent_stopped` one of an agent that rests and
 * may have asked something (`rested`, §7.8).
 */
export function agentLink(item: InboxItem): string | null {
  return offersAgent(item) ? agentPath(item.run as string) : null;
}

export function dismissPath(id: string): string {
  return `/v1/inbox/${encodeURIComponent(id)}/dismiss`;
}

/** A notification: such as "DASH-41 is ready for your review", with the title as body. */
export interface Notice {
  id: string;
  title: string;
  body: string | null;
  level: "info" | "warning";
  href: string;
}

/** The notice for a new item, worded as the mods' toasts (§3.2). */
export function noticeFor(item: InboxEntry): Notice {
  const who = subject(item);
  const titles: Partial<Record<InboxKind, string>> = {
    human_review: `${who} is ready for your review`,
    agent_blocked: `${who}: the agent is asking something`,
    agent_stopped:
      item.reason === "the run failed" ? `${who}: the run failed` : `${who}: the agent stopped`,
    review_exhausted: `${who}: the review rounds ran out`,
    due: `${who}: ${item.reason ?? "due soon"}`,
    pr_closed: `${who}: its pull request was closed without merging`,
    accounts_exhausted: `No account of the pool is free: ${exhaustedReason(item, new Date()) ?? item.reason ?? "runs wait"}`,
    pr_blocked: `${who}: its pull request can't merge`,
    sync_conflict: `${who}: changed on both the board and GitHub`,
    update_failed:
      item.version != null
        ? `${who}: the update to v${item.version} failed`
        : `${who}: an update check failed`,
    elevation: `${who} asks for permission sets that need your sign-off`,
  };
  return {
    id: item.id,
    title: titles[item.kind] ?? `${who}: ${why(item)}`,
    // The pool's title has its reason already.
    body:
      item.title ??
      (item.project === null && item.kind !== "accounts_exhausted" ? (item.reason ?? null) : null),
    level: item.kind === "human_review" || item.kind === "due" ? "info" : "warning",
    href: openPath(item),
  };
}

/**
 * Finds the new items to announce in each load of the whole inbox. The first
 * load is the baseline and announces nothing: only what arrives while the
 * page is open is new (§3.4). Each item is announced once, even if it goes
 * and comes back while the page stays open.
 */
export class NewItems {
  private seen: Set<string> | null = null;

  /** The items of a notifying kind (§3.2) that no earlier load had. */
  update(items: readonly InboxEntry[]): InboxEntry[] {
    if (this.seen === null) {
      this.seen = new Set(items.map((item) => item.id));
      return [];
    }
    const seen = this.seen;
    const fresh = items.filter((item) => !seen.has(item.id) && NOTIFY_KINDS.includes(item.kind));
    for (const item of items) seen.add(item.id);
    return fresh;
  }
}

/** The tab title with the open inbox count (§3.4): `(3) Herdr Board`. */
export function titleWithCount(base: string, count: number | null): string {
  return count !== null && count > 0 ? `(${count}) ${base}` : base;
}
