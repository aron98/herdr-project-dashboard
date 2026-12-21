/** Usage-limit detection (§7.11): the harnesses' own messages, and their reset times. */
import { describe, expect, test } from "bun:test";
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

describe("findLimit", () => {
  test("reads Claude Code's session and weekly limits with their resets", () => {
    expect(findLimit("claude", "● Working…\n  ⎿  5-hour limit reached ∙ resets 3pm\n> ")).toEqual({
      reason: "session",
      line: "⎿  5-hour limit reached ∙ resets 3pm",
      reset: { hour: 15, minute: 0 },
      extraUsage: false,
    });
    expect(findLimit("claude", "Weekly limit reached ∙ resets Dec 12, 9am")).toMatchObject({
      reason: "weekly",
      reset: { month: 11, day: 12, hour: 9, minute: 0 },
    });
    expect(
      findLimit("claude", "You've hit your limit · resets 3:30pm (Europe/Berlin)"),
    ).toMatchObject({
      reason: "session",
      reset: { hour: 15, minute: 30, zone: "Europe/Berlin" },
    });
    expect(
      findLimit(
        "claude",
        "Claude usage limit reached. Your limit will reset at 11pm (America/New_York).",
      ),
    ).toMatchObject({ reason: "session", reset: { hour: 23, zone: "America/New_York" } });
  });

  test("a rate limit is an API error with status 429, once the harness stopped retrying", () => {
    expect(
      findLimit(
        "claude",
        '  ⎿  API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
      ),
    ).toMatchObject({ reason: "rate" });
    expect(findLimit("claude", "API Error: 429 rate limited · Retrying in 5 seconds")).toBe(
      undefined,
    );
    expect(findLimit("opencode", "Error: AI_APICallError: Rate limit exceeded")).toMatchObject({
      reason: "rate",
    });
  });

  test("an agent's own output that mentions 429 or a limit doesn't count", () => {
    const output = [
      "● Bash(bun test)",
      "  ⎿  expect(status).toBe(429)",
      "     test: answers 429 when the rate limit is reached",
      "The test checks that the daily limit reached message renders.",
      "> ",
    ].join("\n");
    expect(findLimit("claude", output)).toBe(undefined);
    expect(findLimit("opencode", output)).toBe(undefined);
  });

  test("only the last 50 lines are read, and the latest message wins", () => {
    const old = ["5-hour limit reached ∙ resets 3pm", ...Array(50).fill("work")].join("\n");
    expect(findLimit("claude", old)).toBe(undefined);
    expect(
      findLimit(
        "claude",
        "5-hour limit reached ∙ resets 3pm\nWeekly limit reached ∙ resets Dec 20, 9am",
      ),
    ).toMatchObject({ reason: "weekly" });
  });

  test("a reset on the line after the message is read; an offer of extra usage is noted", () => {
    expect(
      findLimit("claude", "5-hour limit reached\n  resets 4pm · /extra-usage to keep going"),
    ).toMatchObject({ reset: { hour: 16 }, extraUsage: true });
    // The offer alone counts as a session limit; an agent's text about extra usage doesn't.
    expect(findLimit("claude", "Run /extra-usage to continue with paid usage")).toMatchObject({
      reason: "session",
      extraUsage: true,
    });
    expect(findLimit("claude", "I added a test for the extra usage offer (/extra-usage).")).toBe(
      undefined,
    );
  });
});

describe("detectLimit", () => {
  const options = { now: NOW, offsetMinutes: BERLIN };

  test("marks until the reset the message gives, in the node's time zone", () => {
    expect(detectLimit(claude, "5-hour limit reached ∙ resets 3pm", options)).toEqual({
      reason: "session",
      until: "2026-12-18T14:00:00.000Z",
      message: "5-hour limit reached ∙ resets 3pm",
    });
    // A time already past today is tomorrow's.
    expect(detectLimit(claude, "limit reached ∙ resets 9am", options)?.until).toBe(
      "2026-12-19T08:00:00.000Z",
    );
  });

  test("a zone the message names wins over the node's", () => {
    expect(
      detectLimit(claude, "You've hit your limit · resets 3pm (America/New_York)", options)?.until,
    ).toBe("2026-12-18T20:00:00.000Z");
  });

  test("without a reset: the shortest of the account's limits, 15 minutes for a 429", () => {
    expect(detectLimit(claude, "Session limit reached", options)?.until).toBe(
      new Date(NOW.getTime() + 5 * 3_600_000).toISOString(),
    );
    expect(detectLimit({ harness: "claude" }, "Session limit reached", options)?.until).toBe(
      new Date(NOW.getTime() + 5 * 3_600_000).toISOString(),
    );
    expect(detectLimit(claude, "API Error: 429 Too Many Requests", options)).toMatchObject({
      reason: "rate",
      until: new Date(NOW.getTime() + RATE_LIMIT_MS).toISOString(),
    });
  });

  test("use_extra_usage: an offer is a limit by default, and not with true", () => {
    const text = "5-hour limit reached ∙ resets 3pm · /extra-usage to keep going";
    expect(detectLimit(claude, text, options)?.reason).toBe("session");
    expect(detectLimit({ ...claude, use_extra_usage: true }, text, options)).toBe(undefined);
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
