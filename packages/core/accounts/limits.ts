/**
 * Usage limits (§7.11): the engine doesn't count tokens; it reads the last
 * lines of a resting, blocked or ended agent's terminal and looks for the
 * harness's own limit messages. Pure: the engine hands in the text, the time
 * the message was seen and the node's time zone.
 */
import {
  type Account,
  DEFAULT_ACCOUNT_LIMITS,
  durationMs,
  type Harness,
  type LimitReason,
} from "../model/index.ts";

/** How many lines of the terminal the engine reads for a limit message (§7.11). */
export const LIMIT_READ_LINES = 50;

/** How long a rate limit (429) without a reset time marks its account (§7.11). */
export const RATE_LIMIT_MS = 15 * 60_000;

/** A limit message found in a terminal. */
export interface LimitMessage {
  reason: LimitReason;
  /** The harness's message line, trimmed. */
  line: string;
  /** The reset the message gives, as written, if any ({@link parseReset} reads it). */
  reset?: ResetText;
  /** The harness offers to go on with paid extra usage. */
  extraUsage: boolean;
}

/** A reset time as a limit message writes it: a wall time, maybe a date and a zone. */
export interface ResetText {
  /** 0–11, when the message names a date. */
  month?: number;
  day?: number;
  hour: number;
  minute: number;
  /** The zone it names in brackets, such as `Europe/Berlin`. */
  zone?: string;
}

/**
 * Decoration a harness draws before its own lines: box edges, the bullet of
 * a tool result, a prompt marker. A limit pattern must follow it directly, so
 * text an agent printed in the middle of a line (a test that mentions 429)
 * never matches.
 */
const LEAD = String.raw`^[\s│┃|>⎿●⏺•·*✗✘×⚠!-]*`;

/**
 * The harnesses' own limit messages. Claude Code:
 * "5-hour limit reached ∙ resets 3pm", "Weekly limit reached ∙ resets Dec 12,
 * 9am", "Session limit reached ∙ resets 3pm", "You've hit your limit · resets
 * 3pm (Europe/Berlin)", "Claude usage limit reached. Your limit will reset at
 * 3pm (America/New_York).", and "API Error: 429 …" once it has given up
 * retrying. OpenCode prints a failed provider call as an error line naming
 * the status or the provider's rate-limit text.
 */
const LIMIT_PATTERNS: Readonly<Record<Harness, readonly { pattern: RegExp; rate: boolean }[]>> = {
  claude: [
    {
      pattern: new RegExp(
        `${LEAD}(?:claude\\s+)?(?:(?:\\d+-hour|session|daily|weekly|(?:opus|sonnet)\\s+weekly|usage)\\s+)?limit\\s+reached\\b`,
        "i",
      ),
      rate: false,
    },
    {
      pattern: new RegExp(`${LEAD}you(?:'|’)ve\\s+hit\\s+your\\s+(?:\\S+\\s+)?limit\\b`, "i"),
      rate: false,
    },
    { pattern: new RegExp(`${LEAD}api\\s+error:\\s*429\\b`, "i"), rate: true },
  ],
  opencode: [
    {
      pattern: new RegExp(
        `${LEAD}(?:error|AI_APICallError|AI_RetryError|APIError)\\b.*\\b(?:usage\\s+limit|limit\\s+reached)\\b`,
        "i",
      ),
      rate: false,
    },
    {
      pattern: new RegExp(
        `${LEAD}(?:error|AI_APICallError|AI_RetryError|APIError)\\b.*(?:\\b429\\b|rate[\\s_-]?limit)`,
        "i",
      ),
      rate: true,
    },
  ],
};

/** The offer to go on with paid extra usage, next to a limit message. */
const EXTRA_USAGE = /(?:\/extra-usage\b|\bextra\s+usage\b)/i;

/**
 * Claude Code's offer standing alone, as its own line: its `/extra-usage`
 * command suggested at the start of the line ("/extra-usage to keep going",
 * "Run /extra-usage to continue"). Text of the agent's that mentions extra
 * usage doesn't count.
 */
const EXTRA_USAGE_OFFER = new RegExp(`${LEAD}(?:run\\s+)?/extra-usage\\b`, "i");

/** A line that says the harness tries again by itself: no limit yet. */
const RETRYING = /\bretry(?:ing)?\s+in\b/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "resets 3pm", "resets Dec 12, 9am", "reset at 3:30pm (Europe/Berlin)", "resets 15:00". */
const RESET =
  /\breset(?:s)?(?:\s+at)?\s+(?:([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i;

/** Reads the reset a limit message gives; `undefined` when it gives none. */
export function parseResetText(line: string): ResetText | undefined {
  const match = RESET.exec(line);
  if (!match) return undefined;
  const [, monthName, dayText, hourText, minuteText, meridiem, zone] = match;
  let hour = Number(hourText);
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  } else if (minuteText === undefined) {
    // "resets 3" is no time.
    return undefined;
  }
  if (hour > 23 || minute > 59) return undefined;
  const result: ResetText = { hour, minute };
  if (monthName !== undefined) {
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
    const day = Number(dayText);
    if (month < 0 || day < 1 || day > 31) return undefined;
    result.month = month;
    result.day = day;
  }
  if (zone !== undefined && zone.trim() !== "") result.zone = zone.trim();
  return result;
}

/**
 * The latest limit message in a terminal's text (§7.11), by the harness's
 * own patterns; `undefined` when there is none. A limit message's reset may
 * follow on the next line. An offer of extra usage with it is noted; Claude
 * Code's offer alone counts as a session limit, since it offers it only at
 * one.
 */
export function findLimit(harness: Harness, text: string): LimitMessage | undefined {
  const lines = text.split(/\r?\n/).slice(-LIMIT_READ_LINES);
  const patterns = LIMIT_PATTERNS[harness];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").trim();
    if (line === "" || RETRYING.test(line)) continue;
    const found = patterns.find((p) => p.pattern.test(line));
    if (!found) continue;
    const reason: LimitReason = found.rate
      ? "rate"
      : /\bweekly\b/i.test(line)
        ? "weekly"
        : "session";
    const reset = parseResetText(line) ?? parseResetText(lines[i + 1] ?? "");
    // The offer comes with the message: on its line or the two after it.
    const extraUsage = lines.slice(i, i + 3).some((l) => EXTRA_USAGE.test(l));
    return { reason, line, ...(reset ? { reset } : {}), extraUsage };
  }
  const offer = harness === "claude" ? lines.findLast((l) => EXTRA_USAGE_OFFER.test(l)) : undefined;
  if (offer !== undefined) {
    const line = offer.trim();
    const reset = parseResetText(line);
    return { reason: "session", line, ...(reset ? { reset } : {}), extraUsage: true };
  }
  return undefined;
}

/** A limit as the engine records it: why, until when, and the message. */
export interface DetectedLimit {
  reason: LimitReason;
  /** ISO time from which the account is available again. */
  until: string;
  message: string;
}

export interface DetectLimitOptions {
  /** When the engine read the terminal. */
  now: Date;
  /**
   * The node's offset from UTC in minutes (east positive), from `date +%z`
   * (§7.11); the time zone a reset without a named zone is read in.
   */
  offsetMinutes: number;
}

/**
 * Whether a terminal's text shows that the account is out (§7.11), and until
 * when. With `use_extra_usage = false` (the default) an offer to go on with
 * paid extra usage counts as the limit; with `true` a limit that comes with
 * that offer isn't one (the harness lets the run go on), but a limit without
 * it still is. The reset is the time the message gives, the next such time
 * after `now`; without one, the shortest of the account's `limits`, and 15
 * minutes for a rate limit.
 */
export function detectLimit(
  account: Pick<Account, "harness" | "limits" | "use_extra_usage">,
  text: string,
  options: DetectLimitOptions,
): DetectedLimit | undefined {
  const found = findLimit(account.harness, text);
  if (!found) return undefined;
  if (account.use_extra_usage === true && found.extraUsage && found.reason !== "rate") {
    return undefined;
  }
  const reset = found.reset && resetTime(found.reset, options.now, options.offsetMinutes);
  const until =
    reset ??
    new Date(
      options.now.getTime() +
        (found.reason === "rate" ? RATE_LIMIT_MS : shortestWindow(account.limits)),
    );
  return { reason: found.reason, until: until.toISOString(), message: found.line };
}

/** The shortest of an account's usage windows (§7.11), in ms. */
export function shortestWindow(limits: readonly string[] | undefined): number {
  const windows = (limits && limits.length > 0 ? limits : DEFAULT_ACCOUNT_LIMITS).map(durationMs);
  return Math.min(...windows);
}

/**
 * The next time after `now` that a reset names (§7.11): its wall time (and
 * date) in the zone it names, else at the node's offset. A time alone is
 * today's or tomorrow's; a date this year's or next year's.
 */
export function resetTime(reset: ResetText, now: Date, offsetMinutes: number): Date | undefined {
  const zone = reset.zone !== undefined && validZone(reset.zone) ? reset.zone : undefined;
  const offsetAt = (at: number) => (zone === undefined ? offsetMinutes : zoneOffset(zone, at));
  // The wall clock now, in that zone.
  const wall = new Date(now.getTime() + offsetAt(now.getTime()) * 60_000);
  const toUtc = (year: number, month: number, day: number): number => {
    const guess = Date.UTC(year, month, day, reset.hour, reset.minute);
    const first = guess - offsetAt(guess) * 60_000;
    return guess - offsetAt(first) * 60_000;
  };
  const after = now.getTime();
  if (reset.month === undefined || reset.day === undefined) {
    const year = wall.getUTCFullYear();
    const month = wall.getUTCMonth();
    const day = wall.getUTCDate();
    const today = toUtc(year, month, day);
    return new Date(today > after ? today : toUtc(year, month, day + 1));
  }
  const year = wall.getUTCFullYear();
  const at = toUtc(year, reset.month, reset.day);
  return new Date(at > after ? at : toUtc(year + 1, reset.month, reset.day));
}

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** A time zone's offset from UTC at an instant, in minutes (east positive). */
export function zoneOffset(zone: string, at: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return Math.round((wall - Math.floor(at / 1000) * 1000) / 60_000);
}

/**
 * An offset as `date +%z` prints it (`+0100`, `-0530`) in minutes; `undefined`
 * for anything else.
 */
export function parseUtcOffset(text: string): number | undefined {
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(text.trim());
  if (!match) return undefined;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  if (minutes > 14 * 60) return undefined;
  return match[1] === "-" ? -minutes : minutes;
}
