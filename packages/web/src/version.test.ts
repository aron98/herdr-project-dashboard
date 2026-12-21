import { describe, expect, test } from "bun:test";
import { BOARD_CONTRACT } from "@herdr-board/core";
import { CONTRACT_HEADERS, RELOAD_GUARD_MS, type VersionIo, VersionWatch } from "./version.ts";

function setup(versions: (string | null)[], reloadedAgoMs?: number) {
  let now = 1_000_000;
  let last: number | null = reloadedAgoMs === undefined ? null : now - reloadedAgoMs;
  const reloads: number[] = [];
  const timers: { at: number; run: () => void }[] = [];
  const io: VersionIo = {
    health: async () =>
      (versions.length > 1 ? (versions.shift() as string | null) : versions[0]) ?? null,
    reload: () => reloads.push(now),
    lastReload: () => last,
    setLastReload: (at) => {
      last = at;
    },
    now: () => now,
    schedule: (run, ms) => {
      timers.push({ at: now + ms, run });
    },
  };
  return {
    watch: new VersionWatch(io),
    reloads,
    timers,
    advance: (ms: number) => {
      now += ms;
      for (const timer of timers.filter((t) => t.at <= now)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    },
  };
}

describe("a page left open across an engine update (§4.6)", () => {
  test("reloads when the feed reconnects to an engine of another version", async () => {
    const t = setup(["0.13.0", "0.13.0", "0.14.0"]);
    await t.watch.connected(true);
    await t.watch.connected(false);
    expect(t.reloads).toEqual([]);
    await t.watch.connected(false);
    expect(t.reloads).toHaveLength(1);
  });

  test("an unreadable version changes nothing; the first one read is the page's", async () => {
    const t = setup([null, "0.13.0", "0.13.0"]);
    await t.watch.connected(true);
    await t.watch.connected(false);
    await t.watch.connected(false);
    expect(t.reloads).toEqual([]);
  });

  test("reloads when the engine refuses the page's contract, but not in a loop", () => {
    const t = setup(["0.13.0"]);
    t.watch.mismatch();
    t.watch.mismatch();
    t.watch.mismatch();
    expect(t.reloads).toHaveLength(1);
    // The ones asked for too soon are one reload, once the guard has passed.
    expect(t.timers).toHaveLength(1);
    t.advance(RELOAD_GUARD_MS);
    expect(t.reloads).toEqual([t.reloads[0] as number, (t.reloads[0] as number) + RELOAD_GUARD_MS]);
  });

  test("a version change within the guard is postponed, not dropped", async () => {
    // The page has just reloaded for an update, and the engine changes
    // version again within the guard (a quick rollback, say).
    const t = setup(["0.14.0", "0.13.0"], 1_000);
    await t.watch.connected(true);
    await t.watch.connected(false);
    expect(t.reloads).toEqual([]);
    t.advance(RELOAD_GUARD_MS - 2_000);
    expect(t.reloads).toEqual([]);
    t.advance(1_000); // the guard has passed: the postponed reload happens
    expect(t.reloads).toHaveLength(1);
  });

  test("requests name the page's contract", () => {
    expect(CONTRACT_HEADERS).toEqual({ "Board-Contract": String(BOARD_CONTRACT) });
  });
});
