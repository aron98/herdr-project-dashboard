/** Usage-limit detection (§7.11): the harnesses' own messages, and their reset times. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  detectLimit,
  findLimit,
  parseResetText,
  parseUtcOffset,
  RATE_LIMIT_MS,
  resetTime,
  shortestWindow,
  zoneOffset,
} from "./limits.ts";

/** 10:00 at UTC+1 (Berlin in winter). */
const NOW = new Date("2026-12-18T09:00:00Z");
const BERLIN = 60;
const claude = { harness: "claude" as const, limits: ["5h", "7d"] };

/** The bottom of Claude Code's screen: its input box and footer. */
const INPUT = `\n\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ⏵⏵ auto mode on (shift+tab to cycle)`;
/** The same at a session limit, as Claude Code 2.1.355 draws it. */
const LIMIT_INPUT = [
  "",
  "∷ Usage limit reached · set to continue automatically at 2:29pm",
  "",
  "─".repeat(60),
  "❯ ",
  "─".repeat(60),
  "  ⚠ Usage limit reached · limit resets 2:29pm",
  "    Continuing automatically at 2:29pm · esc to cancel",
].join("\n");
/** Its menu at a weekly limit. */
const LIMIT_MENU = [
  "",
  "▔".repeat(60),
  "  What do you want to do?",
  "",
  "  ❯ 1. Stop and wait for limit to reset",
  "    2. Wait here, then continue automatically at Dec 25, 11:29am",
].join("\n");
/** OpenCode's input box and status line. */
const OC_INPUT = "\n\n  ┃\n  ┃\n  ┃  Build · M stub\n  ╹▀▀▀▀▀▀▀▀▀▀▀▀\n   ctrl+p commands";

const PROMPT = "❯ Do the task.\n  Second line of the task.\n";

type Expected = Partial<ReturnType<typeof findLimit>>;
type Screen = [name: string, harness: "claude" | "opencode", text: string, expected?: Expected];

/** Screens that show a limit. The ones marked "seen" are Claude Code 2.1.355's own. */
const POSITIVE: Screen[] = [
  [
    "seen: a session limit under the prompt",
    "claude",
    `${PROMPT}  ⎿  You've hit your 5-hour limit · resets 2:29pm (Europe/Berlin)\n${LIMIT_INPUT}`,
    {
      reason: "session",
      line: "You've hit your 5-hour limit · resets 2:29pm (Europe/Berlin)",
      reset: { hour: 14, minute: 29, zone: "Europe/Berlin" },
      extraUsage: false,
    },
  ],
  [
    "seen: a weekly limit, with the menu",
    "claude",
    `${PROMPT}  ⎿  You've hit your weekly limit · resets Dec 25, 11:29am (Europe/Berlin)\n${LIMIT_MENU}`,
    {
      reason: "weekly",
      reset: { month: 11, day: 25, hour: 11, minute: 29, zone: "Europe/Berlin" },
    },
  ],
  [
    "seen: a model's limit",
    "claude",
    `${PROMPT}  ⎿  You've hit your Opus limit · resets Dec 25, 11:29am (Europe/Berlin)\n${LIMIT_MENU}`,
    { reason: "session" },
  ],
  [
    "seen: paid usage used up too is no offer",
    "claude",
    `${PROMPT}  ⎿  You've hit your 5-hour limit · resets 2:29pm (Europe/Berlin) · out of usage credits\n${LIMIT_INPUT}`,
    { reason: "session", extraUsage: false },
  ],
  [
    "seen: under the summary of collapsed tool calls",
    "claude",
    `${PROMPT}\n● I'll run it:\n\n  - one item\n\n  Ran 1 shell command\n  ⎿  You've hit your 5-hour limit · resets 2:29pm (Europe/Berlin)\n${LIMIT_INPUT}`,
    { reason: "session" },
  ],
  [
    "seen: a 429 that is no usage limit, wrapped",
    "claude",
    `${PROMPT}\n∷ API Error: Server is temporarily limiting requests (not your usage limit) · Number of requests has\n  exceeded your rate limit${INPUT}`,
    { reason: "rate" },
  ],
  [
    "after a tool's output, under a ⎿ of its own",
    "claude",
    `● Bash(ls)\n  ⎿  a.ts\n     b.ts\n  ⎿  5-hour limit reached ∙ resets 3pm${INPUT}`,
    { reason: "session" },
  ],
  [
    "wrapped in a narrow pane",
    "claude",
    `❯ Go\n  ⎿  You've hit your weekly limit · resets Dec 25,\n     11:29am (Europe/Berlin)${INPUT}`,
    {
      reason: "weekly",
      reset: { month: 11, day: 25, hour: 11, minute: 29, zone: "Europe/Berlin" },
    },
  ],
  [
    "with the offer on the next line",
    "claude",
    `❯ Go\n  ⎿  You've hit your session limit · resets 3pm\n     /usage-credits to finish what you're working on.${INPUT}`,
    { reason: "session", reset: { hour: 15, minute: 0 }, extraUsage: true },
  ],
  [
    "in a terminal that ended",
    "claude",
    "❯ Go\n  ⎿  5-hour limit reached ∙ resets 3pm\n\nResume this session with:\nclaude --resume 1b2c",
    { reason: "session" },
  ],
  // The offer, by the command's new and old name (second review).
  ...["/usage-credits", "/extra-usage"].flatMap((command): Screen[] => [
    [
      `${command} after the message`,
      "claude",
      `You've hit your session limit · ${command} to keep going`,
      { reason: "session", extraUsage: true },
    ],
    [
      `${command} after the reset`,
      "claude",
      `You've hit your session limit · resets 3pm · ${command} to keep going`,
      { reason: "session", reset: { hour: 15, minute: 0 }, extraUsage: true },
    ],
    [
      `${command} alone`,
      "claude",
      `❯ Go\n  ⎿  ${command} to keep going${INPUT}`,
      { reason: "session", extraUsage: true },
    ],
    [
      `${command} alone, with Run`,
      "claude",
      `Run ${command} to continue with paid usage`,
      { reason: "session", extraUsage: true },
    ],
  ]),
  // Older wordings, from the first column (both reviews).
  ...(
    [
      ["5-hour limit reached ∙ resets 3pm", "session"],
      ["Weekly limit reached ∙ resets 9am", "weekly"],
      ["Weekly limit reached ∙ resets Dec 12, 9am", "weekly"],
      ["Opus weekly limit reached ∙ resets Dec 12, 9am", "weekly"],
      ["You've hit your limit · resets 3pm (Europe/Berlin)", "session"],
      ["Session limit reached\n  resets 4pm", "session"],
      ["Claude usage limit reached. Your limit will reset at 11pm (America/New_York).", "session"],
      ['API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}', "rate"],
      ["API Error: 429 Too Many Requests", "rate"],
    ] as const
  ).map(([text, reason]): Screen => [text, "claude", `${text}\n> `, { reason }]),
  // OpenCode: the AI SDK's error with a provider's known text, whole.
  [
    "a rate limit",
    "opencode",
    `Error: AI_APICallError: Rate limit exceeded${OC_INPUT}`,
    { reason: "rate" },
  ],
  [
    "a rate limit, boxed",
    "opencode",
    `  ┃  AI_APICallError: Too Many Requests\n\n     ▣  Build · M${OC_INPUT}`,
    { reason: "rate" },
  ],
  [
    "a usage limit",
    "opencode",
    "AI_APICallError: The usage limit has been reached",
    { reason: "session" },
  ],
];

const REAL = "You've hit your 5-hour limit · resets 2:29pm (Europe/Berlin)";

/** Screens that show none: the agent's or its tools' text, or a harness that goes on by itself. */
const NEGATIVE: Screen[] = [
  // The first review's examples.
  ...[
    "⏺ Limit reached detection is now wired into the tracker.",
    "⏺ I've implemented it:\n  - Weekly limit reached → marks the account until the reset",
    "⏺ You've hit your limit is the message Claude Code prints; I added a pattern.",
    "  * Usage limit reached ∙ resets 3pm — sample fixture",
    // The real messages behind an agent's or Markdown's marks.
    "⏺ 5-hour limit reached ∙ resets 3pm",
    "● Weekly limit reached ∙ resets Dec 12, 9am",
    "  - 5-hour limit reached ∙ resets 3pm",
    "  * You've hit your limit · resets 3pm (Europe/Berlin)",
    "  • Session limit reached ∙ resets 3pm",
    "> 5-hour limit reached ∙ resets 3pm",
    "| 5-hour limit reached ∙ resets 3pm | session |",
    // Quoted fixtures.
    '  const LIMIT = "  ⎿  5-hour limit reached ∙ resets 3pm";',
    '    "5-hour limit reached ∙ resets 3pm",',
    "`Weekly limit reached ∙ resets Dec 12, 9am`",
    '  ⎿  +const LIMIT = "5-hour limit reached ∙ resets 3pm";',
    // Unqualified, or with prose after it.
    "Limit reached",
    "  Limit reached ∙ resets 3pm",
    "Usage limit reached ∙ resets 3pm",
    "5-hour limit reached",
    "Session limit reached, so the tracker hands the run off.",
    "5-hour limit reached ∙ resets 3pm — sample fixture",
    "Weekly limit reached → marks the account until the reset",
    "You've hit your limit is what Claude Code prints.",
    "Claude usage limit reached is the old message.",
    "  API Error: 429 handling is in handoff.ts",
    "API Error: 429 handling is in handoff.ts",
    "I added a test for the extra usage offer (/extra-usage).",
    "/usage-credits is the new name of /extra-usage",
  ].map((text): Screen => [text, "claude", `${text}\n> `]),
  // The second review's: a tool's output.
  ...["API Error: 429 Too Many Requests", "5-hour limit reached ∙ resets 3pm", REAL].flatMap(
    (text): Screen[] => [
      [`a tool printed: ${text}`, "claude", `⏺ Bash(cat log)\n  ⎿  ${text}${INPUT}`],
      [
        `a tool printed, then the agent wrote: ${text}`,
        "claude",
        `⏺ Bash(cat log)\n  ⎿  ${text}\n\n⏺ That is the message.${INPUT}`,
      ],
      [
        `further down a tool's output: ${text}`,
        "claude",
        `● Bash(cat log)\n  ⎿  Error: Exit code 1\n     ${text}\n\n     ${text}${INPUT}`,
      ],
      [
        `a tool printed the harness's own line: ${text}`,
        "claude",
        `● Bash(cat fixture)\n  ⎿  $ cat fixture\n       ⎿  ${text}${INPUT}`,
      ],
      [
        `quoted in the agent's last paragraph: ${text}`,
        "claude",
        `● Claude Code prints:\n\n  ${text}${INPUT}`,
      ],
      [
        `quoted there with its mark: ${text}`,
        "claude",
        `● Two notes.\n\n  Claude Code prints:\n\n  ⎿  ${text}${INPUT}`,
      ],
    ],
  ),
  [
    "seen: an agent's table",
    "claude",
    `● Here:\n\n  ┌──────┬─────┐\n  │ Weekly limit reached ∙ resets 3pm │ x │\n  └──────┴─────┘\n\n✻ Brewed for 0s${INPUT}`,
  ],
  // The same with an open task list, which must not count as the harness's confirmation.
  ...[`⏺ Bash(cat log)\n  ⎿  ${REAL}`, `● Two notes.\n\n  ⎿  a\n\n  ⎿  ${REAL}`].map(
    (text): Screen => [
      `with a task list: ${text}`,
      "claude",
      `${text}\n\n  0/2 tasks done\n  ◻ Usage limit reached\n  ◻ Add the tests${INPUT}`,
    ],
  ),
  [
    "a permission question that shows the harness's lines",
    "claude",
    `❯ Go\n\n● Writing the fixture.\n\n  Running it\n  ⎿  $ cat > f\n\n${"─".repeat(60)}\n Bash command\n\n cat > f <<E\n  ⎿  ${REAL}\n  ⚠ Usage limit reached · limit resets 3pm\n  ❯ 1. Stop and wait for limit to reset\n E\n\n Do you want to proceed?\n ❯ 1. Yes`,
  ],
  [
    "a limit the agent went on after",
    "claude",
    `❯ Go\n  ⎿  ${REAL}\n\n❯ continue\n\n● Done. Everything is committed.${INPUT}`,
  ],
  [
    "test output that names 429",
    "claude",
    "● Bash(bun test)\n  ⎿  expect(status).toBe(429)\n     test: answers 429 when the rate limit is reached\n> ",
  ],
  ["Claude Code tries again", "claude", "API Error: 429 rate limited · Retrying in 5 seconds"],
  [
    "seen: OpenCode tries again",
    "opencode",
    "  ┃  Do the task\n\n     ▣  Build · M\n\n  ┃\n  ┃  Build · M stub\n  ╹▀▀▀▀\n   ■■■⬝ The usage limit has been reached [retrying in 1h 59m attempt #1]",
  ],
  // OpenCode: test output and prose (second review).
  ...[
    "error: expect(received).toBe(expected) Expected: 200 Received: 429",
    "  Error: rate limit middleware should reject the sixth request",
    "error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 429",
    "Error: usage limit test failed",
    "Error: Rate limit exceeded",
    "APIError: 429 in the fixture",
    "AI_APICallError: Rate limit exceeded is what the SDK throws at a 429.",
    "AI_APICallError: Too Many Requests\n\n  That was the old failure; it is fixed now.",
  ].map((text): Screen => [text, "opencode", `${text}${OC_INPUT}`]),
];

describe("findLimit", () => {
  test.each(POSITIVE)("a limit: %s (%s)", (_name, harness, text, expected) => {
    expect(findLimit(harness, text)).toMatchObject(expected as object);
  });

  test.each(NEGATIVE)("no limit: %s (%s)", (_name, harness, text) => {
    expect(findLimit(harness, text)).toBe(undefined);
  });

  test("the latest message wins", () => {
    expect(
      findLimit(
        "claude",
        "❯ Go\n  ⎿  5-hour limit reached ∙ resets 3pm\n  ⎿  Weekly limit reached ∙ resets Dec 20, 9am",
      ),
    ).toMatchObject({ reason: "weekly" });
  });
});

/** Claude Code 2.1.355's real screens (test/fixtures/claude-screens/README.md). */
const SCREENS = join(import.meta.dir, "../../../test/fixtures/claude-screens");
const names = (kind: "limit" | "none") =>
  readdirSync(join(SCREENS, kind))
    .map((file) => file.replace(/\.txt$/, ""))
    .sort();
const screen = (kind: "limit" | "none", name: string) =>
  readFileSync(join(SCREENS, kind, `${name}.txt`), "utf8");

const RATE =
  "API Error: Server is temporarily limiting requests (not your usage limit) · Number of requests has exceeded your rate limit. Please try again later.";

/** Small terminals where the message is out of sight: only Claude Code's status or footer, without a zone. */
const STATUS_ONLY: Record<string, { hour: number; minute: number }> = {
  "short-status-only": { hour: 15, minute: 18 },
  "tiny-footer-only": { hour: 15, minute: 20 },
  "tiny-with-history": { hour: 15, minute: 21 },
};

describe("Claude Code's screens as captured", () => {
  test.each(names("limit"))("a limit: %s", (name) => {
    const text = screen("limit", name);
    const found = findLimit("claude", text);
    const seen = STATUS_ONLY[name];
    if (seen !== undefined) {
      expect(found).toMatchObject({ reason: "session", reset: seen });
    } else if (name.endsWith("rate")) {
      expect(found).toEqual({ reason: "rate", line: RATE, extraUsage: false });
    } else if (/weekly|opus/.test(name)) {
      expect(found?.reason).toBe(name.startsWith("opus") ? "session" : "weekly");
      expect(found?.reset).toMatchObject({ month: 11, day: 28, hour: 12, zone: "Europe/Berlin" });
    } else {
      expect(found?.reason).toBe("session");
      expect(found?.line).toMatch(
        /^You've hit your 5-hour limit · resets \d+:\d\dpm \(Europe\/Berlin\)/,
      );
      expect(found?.reset).toMatchObject({ zone: "Europe/Berlin" });
    }
  });

  test.each(names("none"))("no limit: %s", (name) => {
    expect(findLimit("claude", screen("none", name))).toBe(undefined);
  });

  test("a hint directly below the message, without a blank line, hides no limit", () => {
    const hint = `${" ".repeat(90)}◐ medium · /effort`;
    for (const name of ["weekly-menu-answered", "tiny-weekly", "narrow-rate", "session"]) {
      const text = screen("limit", name);
      const found = findLimit("claude", text);
      const lines = text.split("\n");
      // Below the last line of the message, wrapped or not.
      const last = lines.findIndex((l) => /\(Europe\/Berlin\)$|try again later\.$/.test(l));
      expect(last).toBeGreaterThan(0);
      lines.splice(last + 1, 0, hint);
      const { reason, reset } = findLimit("claude", lines.join("\n")) ?? {};
      expect({ reason, reset }).toEqual({ reason: found?.reason, reset: found?.reset });
    }
  });

  test("a line Claude Code may draw above its input box hides no limit", () => {
    // Whatever stands there: a list, a hint, a counter. None of it bears a mark of the transcript.
    for (const extra of ["  ◐ medium · /effort", "  Tip: a new hint", "New notice", "  ☐ Item 3"]) {
      for (const name of ["session", "tasks", "tasks-rate", "narrow", "again"]) {
        const text = screen("limit", name);
        const at = text.search(/\n─+\n❯/);
        const changed = `${text.slice(0, at)}\n${extra}${text.slice(at)}`;
        expect(changed).not.toBe(text);
        expect(findLimit("claude", changed)).toEqual(findLimit("claude", text) as never);
      }
    }
  });
});

describe("detectLimit", () => {
  const options = { now: NOW, offsetMinutes: BERLIN, seen: "live" as const };

  test("marks until the reset the message gives, in the node's time zone", () => {
    expect(detectLimit(claude, "5-hour limit reached ∙ resets 3pm", options)).toEqual({
      reason: "session",
      until: "2026-12-18T14:00:00.000Z",
      message: "5-hour limit reached ∙ resets 3pm",
    });
  });

  test("a time alone read live is always the next such time", () => {
    // The second review's examples (#276): 9am is tomorrow's, though it just passed.
    for (const limits of [["5h", "7d"], ["7d"], ["5h"]]) {
      const account = { harness: "claude" as const, limits };
      expect(detectLimit(account, "Weekly limit reached ∙ resets 9am", options)?.until).toBe(
        "2026-12-19T08:00:00.000Z",
      );
      expect(detectLimit(account, "Weekly limit reached ∙ resets 11pm", options)?.until).toBe(
        "2026-12-18T22:00:00.000Z",
      );
    }
  });

  test("a reset read late that passed within the window counts as passed", () => {
    const lateNow = { ...options, seen: "late" as const };
    // Read at 10am: "resets 9am" is this morning's, not tomorrow's.
    expect(detectLimit(claude, "5-hour limit reached ∙ resets 9am", lateNow)?.until).toBe(
      "2026-12-18T08:00:00.000Z",
    );
    // By more than the shortest window: tomorrow's.
    expect(detectLimit(claude, "5-hour limit reached ∙ resets 4am", lateNow)?.until).toBe(
      "2026-12-19T03:00:00.000Z",
    );
    // The run started after 9am, so its message can't mean this morning's.
    const startedAt = new Date("2026-12-18T08:30:00Z");
    expect(
      detectLimit(claude, "5-hour limit reached ∙ resets 9am", { ...lateNow, notBefore: startedAt })
        ?.until,
    ).toBe("2026-12-19T08:00:00.000Z");
    // The engine was down: "resets 11pm" read at 23:30 is the one half an hour ago.
    const late = {
      now: new Date("2026-12-18T22:30:00Z"),
      offsetMinutes: BERLIN,
      seen: "late" as const,
    };
    expect(detectLimit(claude, "5-hour limit reached ∙ resets 11pm", late)?.until).toBe(
      "2026-12-18T22:00:00.000Z",
    );
    // A weekly reset with a date, passed two days ago, within the 7-day window.
    expect(detectLimit(claude, "Weekly limit reached ∙ resets Dec 16, 9am", options)?.until).toBe(
      "2026-12-16T08:00:00.000Z",
    );
  });

  test("a zone the message names wins over the node's", () => {
    expect(
      detectLimit(claude, "You've hit your limit · resets 3pm (America/New_York)", options)?.until,
    ).toBe("2026-12-18T20:00:00.000Z");
  });

  test("without a reset: the shortest of the account's limits, 15 minutes for a 429", () => {
    const noReset = "Session limit reached ∙ /extra-usage to keep going";
    expect(detectLimit(claude, noReset, options)?.until).toBe(
      new Date(NOW.getTime() + 5 * 3_600_000).toISOString(),
    );
    expect(detectLimit({ harness: "claude" }, noReset, options)?.until).toBe(
      new Date(NOW.getTime() + 5 * 3_600_000).toISOString(),
    );
    expect(detectLimit(claude, "API Error: 429 Too Many Requests", options)).toMatchObject({
      reason: "rate",
      until: new Date(NOW.getTime() + RATE_LIMIT_MS).toISOString(),
    });
  });

  test("use_extra_usage: an offer is a limit by default, and not with true", () => {
    for (const command of ["/extra-usage", "/usage-credits"]) {
      for (const text of [
        `5-hour limit reached ∙ resets 3pm · ${command} to keep going`,
        `❯ Go\n  ⎿  You've hit your session limit · resets 3pm\n     ${command} to keep going${INPUT}`,
      ]) {
        expect(detectLimit(claude, text, options)?.reason).toBe("session");
        expect(detectLimit({ ...claude, use_extra_usage: true }, text, options)).toBe(undefined);
      }
    }
    // A limit the harness can't go past still counts.
    expect(
      detectLimit(
        { ...claude, use_extra_usage: true },
        "Weekly limit reached ∙ resets Dec 20, 9am",
        options,
      )?.reason,
    ).toBe("weekly");
  });

  test("nothing in the terminal: no limit", () => {
    expect(detectLimit(claude, "● Done. Everything is committed.\n> ", options)).toBe(undefined);
  });
});

describe("reset times", () => {
  test("parseResetText reads 12- and 24-hour times, dates and zones", () => {
    expect(parseResetText("resets 12am")).toEqual({ hour: 0, minute: 0 });
    expect(parseResetText("resets 12pm")).toEqual({ hour: 12, minute: 0 });
    expect(parseResetText("resets 15:45")).toEqual({ hour: 15, minute: 45 });
    expect(parseResetText("resets Jan 3, 7:05am (UTC)")).toEqual({
      month: 0,
      day: 3,
      hour: 7,
      minute: 5,
      zone: "UTC",
    });
    expect(parseResetText("resets soon")).toBe(undefined);
    expect(parseResetText("resets 13pm")).toBe(undefined);
  });

  test("a date already past this year is next year's", () => {
    expect(resetTime({ month: 0, day: 3, hour: 7, minute: 0 }, NOW, 0)?.toISOString()).toBe(
      "2027-01-03T07:00:00.000Z",
    );
  });

  test("a named zone across a daylight-saving change", () => {
    // Berlin is UTC+2 in summer.
    const july = new Date("2026-07-01T06:00:00Z");
    expect(resetTime({ hour: 15, minute: 0, zone: "Europe/Berlin" }, july, 0)?.toISOString()).toBe(
      "2026-07-01T13:00:00.000Z",
    );
    expect(zoneOffset("Europe/Berlin", NOW.getTime())).toBe(60);
    // An unknown zone falls back to the node's offset.
    expect(
      resetTime({ hour: 15, minute: 0, zone: "Mars/Olympus" }, NOW, BERLIN)?.toISOString(),
    ).toBe("2026-12-18T14:00:00.000Z");
  });

  test("parseUtcOffset reads date +%z", () => {
    expect(parseUtcOffset("+0100")).toBe(60);
    expect(parseUtcOffset("-0530\n")).toBe(-330);
    expect(parseUtcOffset("+05:45")).toBe(345);
    expect(parseUtcOffset("CET")).toBe(undefined);
  });

  test("shortestWindow", () => {
    expect(shortestWindow(["7d", "5h"])).toBe(5 * 3_600_000);
    expect(shortestWindow(undefined)).toBe(5 * 3_600_000);
  });
});
