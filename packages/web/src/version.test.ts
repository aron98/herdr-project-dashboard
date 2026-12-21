import { describe, expect, test } from "bun:test";
import { BOARD_CONTRACT } from "@herdr-board/core";
import {
  CONTRACT_HEADERS,
  MAX_MISMATCH_RELOADS,
  pageVersion,
  RELOAD_GUARD_MS,
  type VersionIo,
  VersionWatch,
} from "./version.ts";

function setup(
  versions: (string | null)[],
  reloadedAgoMs?: number,
  options: { served?: string; mismatchReloads?: number } = {},
) {
  let now = 1_000_000;
  let mismatchReloads = options.mismatchReloads ?? 0;
  let stuck = 0;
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
    mismatchReloads: () => mismatchReloads,
    setMismatchReloads: (count) => {
      mismatchReloads = count;
    },
    stuck: () => {
      stuck += 1;
    },
  };
  return {
    watch: new VersionWatch(io, options.served ?? null),
    reloads,
    timers,
    stuck: () => stuck,
    mismatchReloads: () => mismatchReloads,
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
    await t.watch.connected();
    await t.watch.connected();
    expect(t.reloads).toEqual([]);
    await t.watch.connected();
    expect(t.reloads).toHaveLength(1);
  });

  test("an unreadable version changes nothing; the first one read is the page's", async () => {
    const t = setup([null, "0.13.0", "0.13.0"]);
    await t.watch.connected();
    await t.watch.connected();
    await t.watch.connected();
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
    await t.watch.connected();
    await t.watch.connected();
    expect(t.reloads).toEqual([]);
    t.advance(RELOAD_GUARD_MS - 2_000);
    expect(t.reloads).toEqual([]);
    t.advance(1_000); // the guard has passed: the postponed reload happens
    expect(t.reloads).toHaveLength(1);
  });

  test("the page's version is the one its HTML was served with, not the first health's", async () => {
    // The engine changed between serving the page and its first connection.
    const t = setup(["0.14.0"], undefined, { served: "0.13.0" });
    await t.watch.connected();
    expect(t.reloads).toHaveLength(1);
  });

  test("a page served with the engine's version doesn't reload on its first connection", async () => {
    const t = setup(["0.13.0"], undefined, { served: "0.13.0" });
    await t.watch.connected();
    await t.watch.connected();
    expect(t.reloads).toEqual([]);
  });

  test("reads its version from the meta element the engine stamps", () => {
    const doc = (content: string | null) => ({
      querySelector: (selector: string) =>
        selector === 'meta[name="board-version"]' && content !== null
          ? ({ getAttribute: () => content } as unknown as Element)
          : null,
    });
    expect(pageVersion(doc("0.13.0"))).toBe("0.13.0");
    expect(pageVersion(doc(""))).toBeNull();
    expect(pageVersion(doc(null))).toBeNull();
  });

  test(`stops reloading for a refused contract after ${MAX_MISMATCH_RELOADS} in a row, and says so`, () => {
    // Each page load is a new watch; the count lives in session storage.
    let reloadsSoFar = 0;
    for (let load = 0; load < MAX_MISMATCH_RELOADS; load++) {
      const t = setup(["0.13.0"], undefined, { mismatchReloads: reloadsSoFar });
      t.watch.mismatch();
      expect(t.reloads).toHaveLength(1);
      expect(t.stuck()).toBe(0);
      reloadsSoFar = t.mismatchReloads();
    }
    expect(reloadsSoFar).toBe(MAX_MISMATCH_RELOADS);
    const t = setup(["0.13.0"], undefined, { mismatchReloads: reloadsSoFar });
    t.watch.mismatch();
    t.watch.mismatch(); // the feed keeps retrying; the page says it once
    expect(t.reloads).toEqual([]);
    expect(t.timers).toEqual([]);
    expect(t.stuck()).toBe(1);
  });

  test("a postponed reload for a refused contract counts when it happens, and is capped too", () => {
    const t = setup(["0.13.0"], 1_000, { mismatchReloads: MAX_MISMATCH_RELOADS - 1 });
    t.watch.mismatch();
    expect(t.mismatchReloads()).toBe(MAX_MISMATCH_RELOADS - 1);
    t.advance(RELOAD_GUARD_MS);
    expect(t.reloads).toHaveLength(1);
    expect(t.mismatchReloads()).toBe(MAX_MISMATCH_RELOADS);
  });

  test("a connection the engine takes starts the count over", async () => {
    const t = setup(["0.13.0"], undefined, { served: "0.13.0", mismatchReloads: 2 });
    await t.watch.connected();
    expect(t.mismatchReloads()).toBe(0);
    t.watch.mismatch();
    expect(t.reloads).toHaveLength(1);
    expect(t.stuck()).toBe(0);
  });

  test("a version change isn't capped by the contract's count", async () => {
    const t = setup(["0.14.0"], undefined, {
      served: "0.13.0",
      mismatchReloads: MAX_MISMATCH_RELOADS,
    });
    await t.watch.connected();
    expect(t.reloads).toHaveLength(1);
    expect(t.stuck()).toBe(0);
  });

  test("requests name the page's contract", () => {
    expect(CONTRACT_HEADERS).toEqual({ "Board-Contract": String(BOARD_CONTRACT) });
  });
});
