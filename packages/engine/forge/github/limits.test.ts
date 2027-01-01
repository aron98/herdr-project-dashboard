/** GitHub's budget and the spacing of the sync's writes (§14.6). */
import { describe, expect, test } from "bun:test";
import { RateLimits, WritePacer } from "./limits.ts";

const NOW = new Date("2026-12-16T10:00:00Z");
const RESET = NOW.getTime() / 1000 + 600;

function headers(remaining: number, resource = "core"): Headers {
  return new Headers({
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-limit": "5000",
    "x-ratelimit-reset": String(RESET),
    "x-ratelimit-resource": resource,
  });
}

describe("the budget", () => {
  test("a wait GitHub asked for stops reads and writes until then", () => {
    const limits = new RateLimits();
    expect(limits.syncWaits("octo", "write", NOW)).toBeUndefined();
    const until = new Date(NOW.getTime() + 60_000);
    limits.wait("Octo", until);
    limits.wait("octo", NOW);
    expect(limits.syncWaits("octo", "read", NOW)).toEqual(until);
    expect(limits.syncWaits("octo", "write", NOW)).toEqual(until);
    expect(limits.syncWaits("octo", "write", until)).toBeUndefined();
  });

  test("the sync's reads stop first, then its writes: the rest is the pull requests'", () => {
    const limits = new RateLimits();
    const reset = new Date(RESET * 1000);
    limits.note("octo", headers(4000, "graphql"));
    limits.note("octo", headers(200));
    expect(limits.lowest("octo", NOW)?.remaining).toBe(200);
    expect(limits.syncWaits("octo", "read", NOW)).toEqual(reset);
    expect(limits.syncWaits("octo", "write", NOW)).toBeUndefined();
    limits.note("octo", headers(50));
    expect(limits.syncWaits("octo", "write", NOW)).toEqual(reset);
    expect(limits.waitUntil("octo", NOW)).toBeUndefined();
    // A budget that was reset since says nothing.
    expect(limits.syncWaits("octo", "read", reset)).toBeUndefined();
    // Answers without the headers change nothing.
    limits.note("other", new Headers());
    expect(limits.lowest("other", NOW)).toBeUndefined();
  });
});

describe("the writes' pace", () => {
  test("at most so many creates in an hour, whoever asks; other writes go on", async () => {
    let now = NOW.getTime();
    const slept: number[] = [];
    const pacer = new WritePacer({
      intervalMs: 0,
      createsPerHour: 3,
      now: () => new Date(now),
      sleep: async (ms) => {
        slept.push(ms);
        now += 600_000;
      },
    });
    for (let i = 0; i < 3; i++) await pacer.turn(true);
    expect(slept).toEqual([]);
    expect(pacer.createWaitMs()).toBe(3_600_000);
    await pacer.turn(false);
    expect(slept).toEqual([]);
    await pacer.turn(true);
    expect(now - NOW.getTime()).toBeGreaterThanOrEqual(3_600_000);
  });

  test("writes asked for at once go one after the other, and a wait can be called off", async () => {
    const pacer = new WritePacer({ intervalMs: 30 });
    const start = performance.now();
    await Promise.all([pacer.turn(false), pacer.turn(true), pacer.turn(false)]);
    expect(performance.now() - start).toBeGreaterThanOrEqual(58);

    const full = new WritePacer({ intervalMs: 0, createsPerHour: 1, sleep: async () => {} });
    await full.turn(true);
    let asked = 0;
    const waiting = full.turn(true, () => {
      if (++asked > 3) throw new Error("called off");
    });
    await expect(waiting).rejects.toThrow("called off");
    // One called off doesn't hold up the next.
    await full.turn(false);
  });
});
