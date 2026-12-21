import { describe, expect, test } from "bun:test";
import { BOARD_CONTRACT } from "@herdr-board/core";
import { CONTRACT_HEADERS, RELOAD_GUARD_MS, type VersionIo, VersionWatch } from "./version.ts";

function setup(versions: (string | null)[]) {
  let now = 1_000_000;
  let last: number | null = null;
  const reloads: number[] = [];
  const io: VersionIo = {
    health: async () =>
      (versions.length > 1 ? (versions.shift() as string | null) : versions[0]) ?? null,
    reload: () => reloads.push(now),
    lastReload: () => last,
    setLastReload: (at) => {
      last = at;
    },
    now: () => now,
  };
  return {
    watch: new VersionWatch(io),
    reloads,
    advance: (ms: number) => {
      now += ms;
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
    expect(t.reloads).toHaveLength(1);
    t.advance(RELOAD_GUARD_MS);
    t.watch.mismatch();
    expect(t.reloads).toHaveLength(2);
  });

  test("requests name the page's contract", () => {
    expect(CONTRACT_HEADERS).toEqual({ "Board-Contract": String(BOARD_CONTRACT) });
  });
});
