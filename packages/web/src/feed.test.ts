import { describe, expect, test } from "bun:test";
import { BOARD_CONTRACT, type ChangeBatch, WS_CLOSE_CONTRACT } from "@herdr-board/core";
import {
  BACKOFF_MS,
  backoff,
  CLOSE_POLICY,
  type FeedHandlers,
  type FeedState,
  feedUrl,
  HELLO_WAIT_MS,
  isBatch,
  LiveFeed,
  type SocketLike,
  STABLE_MS,
} from "./feed.ts";

class FakeSocket implements SocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  /** The server accepts the socket. */
  open(): void {
    this.onopen?.({});
  }

  push(batch: Partial<ChangeBatch>): void {
    this.onmessage?.({
      data: JSON.stringify({ cursor: "c", changes: [], reset: false, ...batch }),
    });
  }

  drop(code = 1006): void {
    this.onclose?.({ code });
  }
}

const CHANGE = {
  seq: 1,
  at: "2026-12-01T08:00:00.000Z",
  kind: "inbox" as const,
};

function setup(options: { online?: boolean; handlers?: Partial<FeedHandlers> } = {}) {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  // The wait for the first hello, kept apart from the reconnect timers.
  const helloTimers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const states: FeedState[] = [];
  const changes: (ChangeBatch | null)[] = [];
  let online = options.online ?? true;
  let now = 1_000;
  const feed = new LiveFeed(
    {
      connect: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      url: "ws://board/v1/events/ws",
      setTimer: (fn, ms) => {
        const timer = { fn, ms, cleared: false };
        (ms === HELLO_WAIT_MS ? helloTimers : timers).push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        (timer as { cleared: boolean }).cleared = true;
      },
      now: () => now,
      online: () => online,
    },
    {
      onChange: (batch) => changes.push(batch),
      onState: (state) => states.push(state),
      ...options.handlers,
    },
  );
  return {
    feed,
    sockets,
    timers,
    helloTimers,
    states,
    changes,
    last: () => sockets[sockets.length - 1] as FakeSocket,
    fire: () => {
      const timer = timers.find((t) => !t.cleared);
      if (!timer) throw new Error("no timer");
      timer.cleared = true;
      timer.fn();
    },
    setOnline: (value: boolean) => {
      online = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("feedUrl", () => {
  test("is the same host, wss over HTTPS", () => {
    expect(feedUrl({ protocol: "http:", host: "127.0.0.1:7317" })).toBe(
      "ws://127.0.0.1:7317/v1/events/ws",
    );
    expect(feedUrl({ protocol: "https:", host: "homelab.example:7317" })).toBe(
      "wss://homelab.example:7317/v1/events/ws",
    );
  });
});

describe("backoff", () => {
  test("doubles from one second up to 30 s, then stays", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(backoff)).toEqual([
      1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000,
    ]);
    expect(BACKOFF_MS.at(-1)).toBe(30_000);
  });
});

describe("isBatch", () => {
  test("accepts batches only", () => {
    expect(isBatch({ cursor: "1", changes: [], reset: false })).toBe(true);
    expect(isBatch({ cursor: "1", changes: [] })).toBe(false);
    expect(isBatch(null)).toBe(false);
    expect(isBatch("x")).toBe(false);
  });
});

describe("LiveFeed", () => {
  test("connects with the session alone: the first message has no token", () => {
    const t = setup();
    t.feed.start();
    expect(t.feed.current.status).toBe("connecting");
    t.last().open();
    expect(t.last().sent).toEqual([JSON.stringify({ contract: BOARD_CONTRACT })]);
    t.last().push({ cursor: "c1" });
    expect(t.feed.current).toEqual({ status: "live", retryAt: null });
  });

  test("the first batch of the first connection is the first load; later ones only with changes", () => {
    const t = setup();
    t.feed.start();
    // Nothing loads before the hello: the page loads once, after the
    // connection took the engine's cursor, so nothing made between is missed.
    expect(t.changes).toHaveLength(0);
    t.last().open();
    expect(t.changes).toHaveLength(0);
    t.last().push({ cursor: "c1" });
    expect(t.changes).toHaveLength(1);
    t.last().push({ cursor: "c2", changes: [{ ...CHANGE }] });
    expect(t.changes).toHaveLength(2);
    t.last().push({ cursor: "c3", reset: true });
    expect(t.changes).toHaveLength(3);
    t.last().push({ cursor: "c4" });
    expect(t.changes).toHaveLength(3);
  });

  test("ignores messages that aren't batches", () => {
    const t = setup();
    t.feed.start();
    t.last().open();
    t.last().onmessage?.({ data: "not json" });
    t.last().onmessage?.({ data: JSON.stringify({ hello: 1 }) });
    expect(t.feed.current.status).toBe("connecting");
  });

  test("after a drop, reconnects with backoff and resumes from its cursor", () => {
    const t = setup();
    t.feed.start();
    t.last().open();
    t.last().push({ cursor: "c1" });
    t.last().drop();
    expect(t.feed.current).toEqual({ status: "reconnecting", retryAt: 2_000 });
    expect(t.timers[0]?.ms).toBe(1_000);
    t.fire();
    expect(t.sockets).toHaveLength(2);
    t.last().drop();
    expect(t.timers[1]?.ms).toBe(2_000);
    t.fire();
    t.last().open();
    expect(t.last().sent).toEqual([JSON.stringify({ contract: BOARD_CONTRACT, since: "c1" })]);
    // The first batch after a reconnect counts as a change: the page reloads.
    t.last().push({ cursor: "c2" });
    expect(t.changes).toHaveLength(2);
    expect(t.feed.current.status).toBe("live");
    // A later drop, after the connection stayed up, starts the backoff over.
    t.advance(STABLE_MS);
    t.last().drop();
    expect(t.timers[2]?.ms).toBe(1_000);
  });

  test("an engine that accepts and drops at once keeps climbing the backoff", () => {
    const t = setup();
    t.feed.start();
    for (let i = 0; i < 4; i++) {
      t.last().open();
      t.last().push({ cursor: `c${i}` });
      t.advance(100);
      t.last().drop();
      t.fire();
    }
    expect(t.timers.map((timer) => timer.ms)).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  test("a first connection that fails: the page loads without it; its first batch reloads", () => {
    const t = setup();
    t.feed.start();
    t.last().drop();
    expect(t.feed.current.status).toBe("reconnecting");
    expect(t.changes).toEqual([null]);
    t.fire();
    t.last().drop();
    expect(t.changes).toEqual([null]);
    t.fire();
    t.last().open();
    t.last().push({ cursor: "c1" });
    expect(t.changes).toHaveLength(2);
  });

  test("a hello that doesn't come in time: the page loads without it; the late hello reloads", () => {
    expect(BACKOFF_MS).not.toContain(HELLO_WAIT_MS);
    const t = setup();
    t.feed.start();
    // The server accepts the socket but never answers.
    t.last().open();
    expect(t.helloTimers.map((timer) => timer.ms)).toEqual([HELLO_WAIT_MS]);
    expect(t.changes).toEqual([]);
    t.helloTimers[0]?.fn();
    expect(t.changes).toEqual([null]);
    expect(t.feed.current.status).toBe("connecting");
    // A drop now doesn't load the page a second time without the feed.
    t.last().drop();
    expect(t.changes).toEqual([null]);
    t.fire();
    t.last().open();
    t.last().push({ cursor: "c1" });
    expect(t.changes).toHaveLength(2);
    expect(t.changes[1]).not.toBeNull();
  });

  test("a hello in time cancels the wait", () => {
    const t = setup();
    t.feed.start();
    t.last().open();
    t.last().push({ cursor: "c1" });
    expect(t.helloTimers[0]?.cleared).toBe(true);
    expect(t.changes).toHaveLength(1);
  });

  test("a first connection that fails cancels the wait; stop cancels it too", () => {
    const t = setup();
    t.feed.start();
    t.last().drop();
    expect(t.helloTimers[0]?.cleared).toBe(true);
    expect(t.changes).toEqual([null]);

    const u = setup();
    u.feed.start();
    u.feed.stop();
    expect(u.helloTimers[0]?.cleared).toBe(true);
    // Started again before any hello: it waits again.
    u.feed.start();
    expect(u.helloTimers).toHaveLength(2);
    expect(u.helloTimers[1]?.cleared).toBe(false);
  });

  test("a session that ended closes with 1008: no retry", () => {
    const t = setup();
    t.feed.start();
    t.last().open();
    t.last().drop(CLOSE_POLICY);
    expect(t.feed.current.status).toBe("ended");
    expect(t.timers).toEqual([]);
    t.feed.retry();
    expect(t.sockets).toHaveLength(1);
  });

  test("restart after an ended session retries with backoff", () => {
    const t = setup();
    t.feed.start();
    t.last().open();
    t.last().drop(CLOSE_POLICY);
    t.feed.restart();
    expect(t.feed.current.status).toBe("reconnecting");
    expect(t.timers[0]?.ms).toBe(1_000);
    t.fire();
    t.last().drop(CLOSE_POLICY);
    t.feed.restart();
    expect(t.timers[1]?.ms).toBe(2_000);
    t.fire();
    t.last().open();
    t.last().push({ cursor: "c1" });
    expect(t.feed.current.status).toBe("live");
    // The ended first connection let the page load (and find out it signed out).
    expect(t.changes).toHaveLength(2);
  });

  test("offline: says so and waits for the network instead of retrying", () => {
    const t = setup();
    t.feed.start();
    t.last().open();
    t.last().push({ cursor: "c1" });
    t.setOnline(false);
    t.feed.wentOffline();
    expect(t.feed.current.status).toBe("offline");
    expect(t.last().closed).toBe(true);
    expect(t.timers).toEqual([]);
    t.setOnline(true);
    t.feed.retry();
    expect(t.feed.current.status).toBe("reconnecting");
    t.last().open();
    expect(t.last().sent).toEqual([JSON.stringify({ contract: BOARD_CONTRACT, since: "c1" })]);
  });

  test("starting without a network is offline", () => {
    const t = setup({ online: false });
    t.feed.start();
    expect(t.feed.current.status).toBe("offline");
    expect(t.sockets).toEqual([]);
    expect(t.changes).toEqual([null]);
  });

  test("retry skips the wait", () => {
    const t = setup();
    t.feed.start();
    t.last().open();
    t.last().push({ cursor: "c1" });
    t.last().drop();
    t.feed.retry();
    expect(t.timers[0]?.cleared).toBe(true);
    expect(t.sockets).toHaveLength(2);
    // While live, retry does nothing.
    t.last().open();
    t.last().push({ cursor: "c2" });
    t.feed.retry();
    expect(t.sockets).toHaveLength(2);
  });

  test("stop closes the socket and cancels the retry", () => {
    const t = setup();
    t.feed.start();
    t.last().drop();
    t.feed.stop();
    expect(t.timers[0]?.cleared).toBe(true);
    t.feed.start();
    t.feed.stop();
    expect(t.last().closed).toBe(true);
  });

  test("reports each state once", () => {
    const t = setup();
    t.feed.start();
    t.last().open();
    t.last().push({ cursor: "c1" });
    t.last().push({ cursor: "c2" });
    expect(t.states.map((s) => s.status)).toEqual(["live"]);
  });
});

describe("the version contract (§4.6)", () => {
  test("says when each connection is up: first, then after every reconnect", () => {
    const connected: boolean[] = [];
    const t = setup({ handlers: { onConnected: (first) => connected.push(first) } });
    t.feed.start();
    t.last().open();
    t.last().push({ cursor: "c1" });
    t.last().push({ cursor: "c2", changes: [CHANGE as never] });
    expect(connected).toEqual([true]);
    t.last().drop();
    t.fire();
    t.last().open();
    t.last().push({ cursor: "c3" });
    expect(connected).toEqual([true, false]);
  });

  test("a close for the contract is reported, and the feed tries again", () => {
    let mismatches = 0;
    const t = setup({ handlers: { onContractMismatch: () => mismatches++ } });
    t.feed.start();
    t.last().open();
    t.last().drop(WS_CLOSE_CONTRACT);
    expect(mismatches).toBe(1);
    expect(t.feed.current.status).toBe("reconnecting");
  });
});
