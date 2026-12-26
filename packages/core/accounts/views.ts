/**
 * How the views show the account pool (§3.1, §3.4, §7.11): the pulse's
 * Accounts row, the Accounts page of the settings, and what an
 * `accounts_exhausted` item lists. Pure and without zod, so the mods
 * (bundled into their `lib/`) and the web board share it
 * (`@herdr-board/core/account-views`).
 */
import type { Account, AccountMarkRecord, LimitReason } from "../model/accounts.ts";
import type { AccountWait } from "../model/inbox.ts";
import type { RunKind } from "../model/run.ts";

/** One account as `GET /v1/accounts` shows it: no `env` values (§7.11). */
export interface AccountView {
  name: string;
  provider: string;
  kind: Account["kind"];
  harness: Account["harness"];
  family: string;
  models: string[] | null;
  limits: string[];
  use_extra_usage: boolean;
  /** Its usage-limit mark, while it holds; `null` when the account is available. */
  mark: Omit<AccountMarkRecord, "account"> | null;
  /** The ids of its runs under way. */
  running: string[];
}

/** What `GET /v1/accounts` answers (§13.3): the pool in `[pool] order`. */
export interface AccountsView {
  accounts: AccountView[];
  /** What is wrong with `runtime/accounts.json`, if anything (§7.11). */
  problem: string | null;
}

export const ACCOUNTS_PATH = "/v1/accounts";

/** The endpoint that clears an account's mark (§13.3). */
export function clearAccountPath(name: string): string {
  return `${ACCOUNTS_PATH}/${encodeURIComponent(name)}/clear`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When an account is available again, in local time: `15:00` today,
 * `Fri 09:00` within the week, `12 Jan 09:00` later.
 */
export function resetText(iso: string, now: Date): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  if (at.toDateString() === now.toDateString()) return time;
  const ahead = at.getTime() - now.getTime();
  if (ahead > 0 && ahead < 6 * DAY_MS) return `${WEEKDAYS[at.getDay()]} ${time}`;
  return `${at.getDate()} ${MONTHS[at.getMonth()]} ${time}`;
}

/** An account's mark at `now`: one whose time has passed since the answer came counts no more. */
function markAt(account: AccountView, now: Date): AccountView["mark"] {
  return account.mark !== null && Date.parse(account.mark.until) > now.getTime()
    ? account.mark
    : null;
}

/** One marked account of the pulse's Accounts row. */
export interface MarkedAccount {
  name: string;
  /** `⏸ company 15:00` */
  text: string;
}

/** The pulse's Accounts row (§3.1): the marked accounts in pool order; empty hides the row. */
export function markedAccounts(
  answer: AccountsView | null | undefined,
  now: Date,
): MarkedAccount[] {
  return (answer?.accounts ?? []).flatMap((account) => {
    const mark = markAt(account, now);
    if (mark === null) return [];
    return [{ name: account.name, text: `⏸ ${account.name} ${resetText(mark.until, now)}` }];
  });
}

const REASONS: Readonly<Record<LimitReason, string>> = {
  session: "session limit",
  weekly: "weekly limit",
  rate: "rate limit",
};

/** One account of the Accounts page, in words. */
export interface AccountRow {
  name: string;
  /** `anthropic · subscription · claude · family anthropic` */
  about: string;
  /** `2 runs`, or `no runs`. */
  running: string;
  /** Until when it is out, why and which run saw it; `null` when it is available. */
  mark: string | null;
  /** The harness's own message, when the mark has it. */
  message: string | null;
}

/** The accounts of the Accounts page (§3.1), in pool order. */
export function accountRows(answer: AccountsView | null | undefined, now: Date): AccountRow[] {
  return (answer?.accounts ?? []).map((account) => {
    const mark = markAt(account, now);
    const n = account.running.length;
    return {
      name: account.name,
      about: `${account.provider} · ${account.kind} · ${account.harness} · family ${account.family}`,
      running: n === 0 ? "no runs" : `${n} run${n === 1 ? "" : "s"}`,
      mark:
        mark === null
          ? null
          : `out until ${resetText(mark.until, now)}: ${REASONS[mark.reason] ?? mark.reason}${mark.run ? `, seen by run ${mark.run}` : ""}`,
      message: mark?.message ?? null,
    };
  });
}

const KINDS: Readonly<Record<RunKind, string>> = {
  implement: "implementation",
  review: "review",
  plan: "planning",
  chat: "chat",
};

/** An {@link AccountWait}; the mods' types spell a missing `chat` as `undefined`. */
type WaitLike = Omit<AccountWait, "chat"> & { chat?: string | undefined };

/** One thing an `accounts_exhausted` item lists as waiting (§3.1). */
export interface WaitLine {
  /** Unique in the item. */
  id: string;
  /** The ticket's key to open, or `null` for a planning or chat run. */
  ticket: string | null;
  /** The ticket's key, or `dash planning` or `dash chat`. */
  subject: string;
  title: string;
  /** The ticket's tab to open: Runs shows a stopped run and its hand-off. */
  tab: "runs" | "details";
  /** `implementation waits for a hand-off, until 15:00` */
  text: string;
  /** The planning run Cancel run acts on: it has no ticket whose Runs tab could offer it. */
  cancel: string | null;
  /** The waiting chat (§9.3) to open, and to end with End chat; `null` for anything else. */
  chat: string | null;
}

/** What an `accounts_exhausted` item lists under it; `[]` for any other item. */
export function waitLines(
  item: { waiting?: readonly WaitLike[] | undefined },
  now: Date,
): WaitLine[] {
  return (item.waiting ?? []).map((wait) => ({
    id: `${wait.project}/${wait.ticket ?? ""}/${wait.run_kind}/${wait.run ?? ""}`,
    ticket: wait.ticket,
    subject: wait.ticket ?? `${wait.project} ${wait.run_kind === "chat" ? "chat" : "planning"}`,
    title: wait.title ?? "",
    tab: wait.handoff ? "runs" : "details",
    text: `${KINDS[wait.run_kind] ?? wait.run_kind} waits ${wait.handoff ? "for a hand-off" : "to start"}, until ${resetText(wait.until, now)}`,
    cancel: wait.run_kind !== "chat" && wait.ticket === null && wait.handoff ? wait.run : null,
    chat: wait.chat ?? null,
  }));
}

/**
 * Why an `accounts_exhausted` item is here, with its reset in local time
 * (the engine's `reason` has it as an ISO time); `null` for any other item.
 */
export function exhaustedReason(
  item: { until?: string | undefined; waiting?: readonly WaitLike[] | undefined },
  now: Date,
): string | null {
  if (item.until === undefined || item.waiting === undefined) return null;
  const n = item.waiting.length;
  return `${n} ${n === 1 ? "run waits" : "runs wait"} for an account until ${resetText(item.until, now)}`;
}

/** The line above that list: `Earliest reset: 15:00`; `null` for any other item. */
export function earliestReset(item: { until?: string | undefined }, now: Date): string | null {
  return item.until === undefined ? null : `Earliest reset: ${resetText(item.until, now)}`;
}

/**
 * `[pool] order` with an account added to or taken out of the config: the
 * order lists every account once (§7.11). One that `before`, the file's
 * order, has goes back to its place there; a new one goes last.
 */
export function poolOrderWith(order: unknown, name: string, before?: unknown): string[] {
  const now = Array.isArray(order) ? order.map(String).filter((n) => n !== name) : [];
  const old = Array.isArray(before) ? before.map(String) : [];
  const after = old.slice(old.indexOf(name) + 1).find((n) => now.includes(n));
  if (!old.includes(name) || after === undefined) return [...now, name];
  const at = now.indexOf(after);
  return [...now.slice(0, at), name, ...now.slice(at)];
}

/** `[pool] order` without an account; `undefined`, not set, when it was the last. */
export function poolOrderWithout(order: unknown, name: string): string[] | undefined {
  const rest = Array.isArray(order) ? order.map(String).filter((n) => n !== name) : [];
  return rest.length > 0 ? rest : undefined;
}
