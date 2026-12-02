/** Cron helpers (§10) with `croner`. */
import { describe, expect, test } from "bun:test";
import { cronProblem, dateIn, latestCronTime, nextCronTime } from "./cron.ts";

describe("cron", () => {
  test("the latest cron time in a window, however many passed", () => {
    const after = new Date("2026-01-01T00:00:00Z");
    const until = new Date("2026-12-31T23:59:00Z");
    expect(latestCronTime("*/5 * * * *", "UTC", after, until)).toEqual(
      new Date("2026-12-31T23:55:00Z"),
    );
    expect(latestCronTime("0 6 * * 1", "Europe/Berlin", after, until)).toEqual(
      new Date("2026-12-28T05:00:00Z"),
    );
  });

  test("the window is open at the start and closed at the end", () => {
    const run = new Date("2026-12-07T05:00:00Z");
    expect(
      latestCronTime("0 6 * * 1", "Europe/Berlin", run, new Date("2026-12-08T00:00:00Z")),
    ).toBeNull();
    expect(latestCronTime("0 6 * * 1", "Europe/Berlin", new Date(run.getTime() - 1), run)).toEqual(
      run,
    );
  });

  test("time zones follow daylight saving time", () => {
    // 06:00 in Berlin is 05:00 UTC in winter and 04:00 UTC in summer.
    expect(nextCronTime("0 6 * * *", "Europe/Berlin", new Date("2026-12-01T00:00:00Z"))).toEqual(
      new Date("2026-12-01T05:00:00Z"),
    );
    expect(nextCronTime("0 6 * * *", "Europe/Berlin", new Date("2026-07-01T00:00:00Z"))).toEqual(
      new Date("2026-07-01T04:00:00Z"),
    );
  });

  test("six fields with seconds and nicknames work; others are problems", () => {
    expect(cronProblem("30 0 6 * * 1", "UTC")).toBeUndefined();
    expect(cronProblem("@daily", "UTC")).toBeUndefined();
    expect(cronProblem("0 6 * * 9", "UTC")).toContain("invalid cron expression");
    expect(cronProblem("0 0 6 * * 1 2026", "UTC")).toContain("invalid cron expression");
    expect(nextCronTime("0 6 * * 9", "UTC", new Date())).toBeNull();
  });

  test("dates are taken in the time zone", () => {
    const at = new Date("2026-12-07T23:30:00Z");
    expect(dateIn(at, "UTC")).toBe("2026-12-07");
    expect(dateIn(at, "Europe/Berlin")).toBe("2026-12-08");
    expect(dateIn(at, "America/New_York")).toBe("2026-12-07");
  });
});
