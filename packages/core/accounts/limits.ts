/**
 * Usage limits (§7.11): the engine doesn't count tokens; it reads the screen
 * of a resting, blocked or ended agent's terminal and looks for the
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

/** How many lines of history above the screen the engine reads for a limit message (§7.11). */
export const LIMIT_READ_LINES = 50;

/** How long a rate limit (429) without a reset time marks its account (§7.11). */
export const RATE_LIMIT_MS = 15 * 60_000;

/** A limit message found in a terminal. */
export interface LimitMessage {
  reason: LimitReason;
  /** The harness's message, without the mark before it, joined when it wrapped. */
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

/** A reset time as Claude Code writes it: "3pm", "3:30pm (Europe/Berlin)", "Dec 12, 9am", "15:00". */
const TIME = String.raw`(?:[a-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*\([^)]+\))?`;

/**
 * Claude Code's command to go on with paid usage: `/usage-credits`, called
 * `/extra-usage` before it was renamed.
 */
const PAID_USAGE = String.raw`\/(?:usage-credits|extra-usage)\b`;

/**
 * One part after a limit message: its reset, that the paid usage is used up
 * too, or an offer (paid usage, a bigger plan).
 */
const PART = String.raw`(?:resets?(?:\s+at)?\s+${TIME}|out\s+of\s+(?:usage\s+credits|extra\s+usage)|(?:run\s+)?(?:${PAID_USAGE}|\/upgrade\b)[^∙·•]*)`;

/** What must follow a limit message's head: `∙ resets 3pm`, `· /usage-credits to …`, and nothing else. */
const PARTS = String.raw`(?:(?:\s*[∙·•])?\s+${PART})+\.?`;

interface LimitPattern {
  /** Matches the whole message, from its first word to its last. */
  pattern: RegExp;
  rate: boolean;
}

const whole = (source: string): RegExp => new RegExp(`^${source}$`, "i");

/**
 * The harnesses' own limit messages, whole: a sentence that goes on, or a
 * bare "Limit reached", is anyone's prose.
 *
 * Claude Code (seen on 2.1.355: "You've hit your 5-hour limit · resets
 * 2:29pm (Europe/Berlin)", "You've hit your weekly limit · resets Dec 25,
 * 11:29am (Europe/Berlin)", "… · out of usage credits", and for a 429 that is
 * no usage limit "API Error: Server is temporarily limiting requests (not
 * your usage limit) · …"); older versions: "5-hour limit reached ∙ resets
 * 3pm", "Claude usage limit reached. Your limit will reset at 3pm.", "API
 * Error: 429 …".
 *
 * OpenCode: the AI SDK's error name and one of the providers' known texts
 * as the whole line. A guess (D133): OpenCode 2.2.5 waits and tries again by
 * itself at a 429, so it wasn't seen to rest with one.
 */
const LIMIT_PATTERNS: Readonly<Record<Harness, readonly LimitPattern[]>> = {
  claude: [
    {
      pattern: whole(
        String.raw`(?:\d+-hour|session|daily|weekly|(?:opus|sonnet)\s+weekly)\s+limit\s+reached${PARTS}`,
      ),
      rate: false,
    },
    {
      pattern: whole(String.raw`you['’]ve\s+hit\s+your\s+(?:[\w-]+\s+)?limit${PARTS}`),
      rate: false,
    },
    {
      pattern: whole(
        String.raw`claude\s+usage\s+limit\s+reached\.?\s+your\s+limit\s+will\s+reset\s+at\s+${TIME}\.?(?:${PARTS})?`,
      ),
      rate: false,
    },
    {
      // The offer alone: Claude Code makes it only at a limit.
      pattern: whole(String.raw`(?:run\s+)?${PAID_USAGE}\s+to\s.*`),
      rate: false,
    },
    {
      // The status, then the API's JSON body or its status text.
      pattern: whole(
        String.raw`api\s+error:\s*429(?:\s+\{.*|\s+(?:too\s+many\s+requests|rate[\s_-]?limit(?:ed|_error)?)(?:\s*[∙·•{].*)?)?`,
      ),
      rate: true,
    },
    {
      pattern: whole(
        String.raw`api\s+error:\s*server\s+is\s+temporarily\s+limiting\s+requests\s+\(not\s+your\s+usage\s+limit\)(?:\s*[∙·•].*)?`,
      ),
      rate: true,
    },
  ],
  opencode: [
    {
      pattern: whole(
        String.raw`(?:error:\s*)?AI_(?:APICallError|RetryError):\s*the\s+usage\s+limit\s+has\s+been\s+reached\.?`,
      ),
      rate: false,
    },
    {
      pattern: whole(
        String.raw`(?:error:\s*)?AI_(?:APICallError|RetryError):\s*(?:too\s+many\s+requests|rate\s+limit\s+exceeded|this\s+request\s+would\s+exceed\s+your\s+account['’]s\s+rate\s+limit\.\s+please\s+try\s+again\s+later)\.?`,
      ),
      rate: true,
    },
  ],
};

/** The offer to go on with paid usage, at or below a limit message. */
const PAID_USAGE_OFFER = new RegExp(PAID_USAGE, "i");

/** A line that says the harness tries again by itself: no limit yet. */
const RETRYING = /\bretry(?:ing)?\s+in\b/i;

// ── Where the harness's message stands on the screen (§7.11, D133) ────────────

/**
 * What may be a message on the screen: its line joined with the indented ones
 * below it, most first. The message may end before the last of them: a tight
 * screen has no blank line between it and a hint.
 */
type Placed = readonly string[];

/**
 * Claude Code's screen, told apart by its own marks. In its transcript only
 * its marks stand in the first column: `●`/`⏺` (the agent's text or a tool
 * call), `❯` (a prompt), `∷` (its own status or error), `✻` (a turn's end or
 * a wait). Whatever the agent or a tool prints is indented under one of them.
 * Below the transcript, from a rule across the first column, stand its input
 * box and footer, or a menu.
 */
const RULE = /^(?:[─━▔]{3,}|[╭╰]─)/;
/** Where the transcript ends without a rule: an older input box, or the farewell. */
const TRANSCRIPT_END = /^[❯>]$|^(?:Resume this session|claude --resume)\b/;
/** Its marks at the start of a block; `⎿` (a result, or its own message) is two columns in. */
const MARK = /^(?:([●⏺❯>∷✻])(?:\s|$)| {0,2}(⎿)\s)/;
/** What only follows a limit message once the session went on: text, a call, a prompt, a result. */
const WENT_ON = /^[●⏺❯>] |^ {0,2}⎿\s|^∷ (?:API Error|Usage limit reset)\b/;
/** The end of a turn that wasn't cut off: "✻ Worked for 1m 3s · done 12:17 PM". */
const TURN_DONE = /^✻ \S+ for \d+[hms]\b/;
/** Its status in the transcript at a limit; "… reached again · …" after another try. */
const LIMIT_STATUS = /^∷ Usage limit reached\b/;
/** The footer's warning while the account is out, below the input box. */
const LIMIT_FOOTER = /^ {2}⚠ Usage limit reached\b/;
/** The first choice of the limit menu. */
const LIMIT_MENU = /^ {2}(?:❯ | {2})1\. Stop and wait for limit to reset$/;

/** The line that stands for collapsed tool calls: "  Ran 1 shell command", "  Read 3 files". */
const TOOL_SUMMARY = /^ {2}[A-Z][a-z]+ .*\b\d+ [a-z]/;
/** The first line of a tool call shown in full: "● Bash(ls)". */
const TOOL_CALL = /^[●⏺] [A-Z]\w*\(/;

/**
 * Where Claude Code says below its transcript that the account is out now:
 * the line of the footer's warning under the input box, or of the limit menu
 * under its `▔` rule. A permission question stands there too, and shows what
 * the agent wants to run or write, so nothing else below a rule counts.
 */
function limitStands(lines: readonly string[]): number | undefined {
  const rule = lines.findLastIndex((l) => RULE.test(l));
  if (rule < 0) return undefined;
  const above = lines.slice(0, rule).findLastIndex((l) => RULE.test(l));
  const says = lines[rule]?.startsWith("▔")
    ? LIMIT_MENU
    : above >= 0 && lines[above + 1]?.startsWith("❯")
      ? LIMIT_FOOTER
      : undefined;
  const at = says === undefined ? -1 : lines.findIndex((l, j) => j > rule && says.test(l));
  return at < 0 ? undefined : at;
}

/** The first line below the transcript, from line `from` on. */
function transcriptEnd(lines: readonly string[], from: number): number {
  const end = lines.findIndex((l, j) => j >= from && (RULE.test(l) || TRANSCRIPT_END.test(l)));
  return end < 0 ? lines.length : end;
}

/**
 * The message that starts at line `i` of Claude Code's screen, if it is the
 * harness's own and still stands. It is recognised by the harness's marks,
 * never by what else is drawn near it (a task list, a hint, a counter):
 *
 * - it stands after `∷` in the first column, after `⎿`, or, outside the
 *   interactive screen, from the first column;
 * - nothing of the transcript follows it that shows the session went on,
 *   unless the footer or the menu says that the account is out now;
 * - after `⎿`, which a tool's output and an agent's quote may show too, either
 *   Claude Code confirms it (its `∷ Usage limit reached`, the footer, the
 *   menu), or it stands where only the harness writes ({@link harnessResult}).
 */
function placedByClaude(lines: readonly string[], i: number): Placed | undefined {
  const match = /^(∷ | {0,2}⎿\s+)?(\S.*)$/.exec(lines[i] ?? "");
  if (!match) return undefined;
  const lead = match[1]?.trim();
  // The message's wrapped lines, and an offer below it, are indented under its text.
  const indent = lead === "⎿" ? /^ {4,}\S/ : /^ {2,}\S/;
  let end = i + 1;
  const parts = [match[2] as string];
  for (; end < lines.length; end++) {
    const line = lines[end] as string;
    if (!indent.test(line) || MARK.test(line)) break;
    parts.push(line.trim());
  }
  const placed = parts.map((_, n) => parts.slice(0, parts.length - n).join(" "));
  const below = lines.slice(end, transcriptEnd(lines, end));
  // Without marks, any text after it may be the agent's.
  if (lead === undefined) return below.every((l) => l === "") ? placed.slice(0, 1) : undefined;
  if (limitStands(lines) !== undefined) return placed;
  if (below.some((l) => WENT_ON.test(l) || TURN_DONE.test(l))) return undefined;
  if (lead === "∷") return placed;
  return below.some((l) => LIMIT_STATUS.test(l)) || harnessResult(lines, i) ? placed : undefined;
}

/**
 * Whether the `⎿` at line `i` stands where only the harness writes one: under
 * a prompt or a `∷` line, directly under the summary of collapsed tool calls,
 * or as a further `⎿` of a tool call (its first is the call's output).
 */
function harnessResult(lines: readonly string[], i: number): boolean {
  if (TOOL_SUMMARY.test(lines[i - 1] ?? "")) return true;
  let owner = i - 1;
  let results = 0;
  for (; owner >= 0; owner--) {
    const mark = MARK.exec(lines[owner] as string);
    if (mark?.[1] !== undefined) break;
    if (mark?.[2] !== undefined) results++;
  }
  const line = lines[owner];
  if (line === undefined || !/^[●⏺]/.test(line)) return true;
  return TOOL_CALL.test(line) && results > 0;
}

/**
 * The message at line `i` of OpenCode's screen, if nothing but its input box
 * (`┃` lines closed by `╹▀▀▀`) and the turn's `▣` line follows it.
 */
function placedByOpenCode(lines: readonly string[], i: number): Placed | undefined {
  const match = /^(?: {0,2}┃\s+)?(\S.*)$/.exec(lines[i] ?? "");
  if (!match) return undefined;
  for (let j = i + 1; j < lines.length; j++) {
    const line = lines[j] as string;
    if (/^\s*╹▀/.test(line)) break;
    if (!/^\s*(?:┃(?:\s+\S+ · .*)?|▣ .*)?$/.test(line)) return undefined;
  }
  return [match[1] as string];
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "resets 3pm", "resets Dec 12, 9am", "reset at 3:30pm (Europe/Berlin)", "continue automatically at 15:00". */
const RESET =
  /\b(?:resets?(?:\s+at)?|continue\s+automatically\s+at)\s+(?:([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i;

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
 * The limit message that stands on a terminal's screen (§7.11), by the
 * harness's own patterns and only where the harness puts its messages;
 * `undefined` when there is none, or when the agent went on after it. An
 * offer of paid usage with it, or below it, is noted; Claude Code's offer
 * alone counts as a session limit. When a small terminal no longer shows
 * Claude Code's message, its status or footer counts as one.
 */
export function findLimit(harness: Harness, text: string): LimitMessage | undefined {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  const placed = harness === "claude" ? placedByClaude : placedByOpenCode;
  for (let i = lines.length - 1; i >= 0; i--) {
    const message = placed(lines, i);
    if (message === undefined || RETRYING.test(message[0] as string)) continue;
    const line = message.find((text) => LIMIT_PATTERNS[harness].some((p) => p.pattern.test(text)));
    const found = LIMIT_PATTERNS[harness].find((p) => line !== undefined && p.pattern.test(line));
    if (line === undefined || found === undefined) continue;
    const reason: LimitReason = found.rate
      ? "rate"
      : /\bweekly\b/i.test(line)
        ? "weekly"
        : "session";
    const reset = parseResetText(line);
    // Nothing below the message is the agent's, so an offer there is the harness's.
    const extraUsage = [line, ...lines.slice(i + 1)].some((l) => PAID_USAGE_OFFER.test(l));
    return { reason, line, ...(reset ? { reset } : {}), extraUsage };
  }
  return harness === "claude" ? findStatus(lines) : undefined;
}

/** The footer's warning, whole: "Usage limit reached · limit resets 3:18pm". */
const FOOTER_TEXT = new RegExp(`Usage limit reached · limit resets ${TIME}`, "i");
/** The transcript's status, whole: "Usage limit reached · set to continue automatically at 3:18pm". */
const STATUS_TEXT = whole(
  `Usage limit reached(?: again)? · set to continue automatically at ${TIME}`,
);

/**
 * The limit by Claude Code's status or footer alone, when its message is out
 * of sight: a small terminal keeps no history of it.
 */
function findStatus(lines: readonly string[]): LimitMessage | undefined {
  const found = (line: string): LimitMessage => {
    const reset = parseResetText(line);
    return { reason: "session", line, ...(reset ? { reset } : {}), extraUsage: false };
  };
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!LIMIT_STATUS.test(lines[i] as string)) continue;
    const status = placedByClaude(lines, i)?.find((text) => STATUS_TEXT.test(text));
    if (status !== undefined) return found(status);
  }
  const footer = limitStands(lines);
  if (footer === undefined) return undefined;
  // Its time may stand on the next line in a narrow terminal.
  const text = lines
    .slice(footer, footer + 2)
    .join(" ")
    .replace(/\s+/g, " ");
  const warning = FOOTER_TEXT.exec(text)?.[0];
  return warning === undefined ? undefined : found(warning);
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
  /**
   * How the message was seen: `live`, as the agent came to rest, so its reset
   * is still ahead; or `late`, at reconciliation or as the stop grace ends,
   * when it may have been there for a while and a time it names may have
   * passed.
   */
  seen: "live" | "late";
  /** The earliest the message can have appeared (the run's start): one read late is no older. */
  notBefore?: Date;
}

/**
 * Whether a terminal's text shows that the account is out (§7.11), and until
 * when. With `use_extra_usage = false` (the default) an offer to go on with
 * paid extra usage counts as the limit; with `true` a limit that comes with
 * that offer isn't one (the harness lets the run go on), but a limit without
 * it still is. The reset is the time the message gives, the next such time
 * after `now`; without one, the shortest of the account's `limits`, and 15
 * minutes for a rate limit. Only for a message read `late` may a time alone
 * be one that has already passed ({@link resetSince}); `until` is then that
 * time, so the account isn't marked for another day (§7.11, D133).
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
  const reset =
    found.reset &&
    resetTime(found.reset, resetSince(found.reset, account.limits, options), options.offsetMinutes);
  const until =
    reset ??
    new Date(
      options.now.getTime() +
        (found.reason === "rate" ? RATE_LIMIT_MS : shortestWindow(account.limits)),
    );
  return { reason: found.reason, until: until.toISOString(), message: found.line };
}

/**
 * The time after which a message's reset is looked for (§7.11). A time alone
 * read live: now, always. Read late: the account's shortest window (less than
 * a day) before now, but not before `notBefore`, so "resets 9am" read at
 * 10am is this morning's. A date says itself whether it has passed: its
 * longest window before now, so it isn't taken for next year's.
 */
function resetSince(
  reset: ResetText,
  limits: readonly string[] | undefined,
  { now, seen, notBefore }: DetectLimitOptions,
): Date {
  if (reset.month !== undefined) {
    const windows = (limits && limits.length > 0 ? limits : DEFAULT_ACCOUNT_LIMITS).map(durationMs);
    return new Date(now.getTime() - Math.max(...windows));
  }
  if (seen === "live") return now;
  const since = now.getTime() - Math.min(shortestWindow(limits), 12 * 3_600_000);
  return new Date(Math.min(now.getTime(), Math.max(since, notBefore?.getTime() ?? since)));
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
