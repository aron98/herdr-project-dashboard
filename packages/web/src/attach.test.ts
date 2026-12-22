import { describe, expect, test } from "bun:test";
import { type AttachReady, BOARD_CONTRACT, WS_MAX_MESSAGE } from "@herdr-board/core";
import {
  ATTACH_CLOSE,
  ATTACH_MAX_MESSAGE,
  AttachClient,
  type AttachSocketLike,
  type AttachState,
  attachUrl,
  endOf,
  FULL_RESET,
  isAttached,
} from "./attach.ts";
import { backoff, CLOSE_POLICY, STABLE_MS } from "./feed.ts";

class FakeSocket implements AttachSocketLike {
  binaryType = "blob";
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: (string | Uint8Array)[] = [];
  closed = false;

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.({});
  }

  attached(info: Partial<AttachReady> = {}): void {
    this.onmessage?.({ data: JSON.stringify({ ...READY, ...info }) });
  }

  output(text: string): void {
    this.onmessage?.({ data: new TextEncoder().encode(text).buffer });
  }

  drop(code = 1006): void {
    this.onclose?.({ code });
  }

  /** What was sent as text, parsed. */
  get texts(): unknown[] {
    return this.sent.filter((s) => typeof s === "string").map((s) => JSON.parse(s as string));
  }

  /** What was sent as bytes, decoded. */
  get typed(): string[] {
    return this.sent
      .filter((s): s is Uint8Array => typeof s !== "string")
      .map((s) => new TextDecoder().decode(s));
  }
}

const READY: AttachReady = {
  type: "attached",
  run: "r_1",
  ticket: "DASH-1",
  terminal: "t1",
  history: 2000,
};

function setup(options: { online?: boolean } = {}) {
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const states: AttachState[] = [];
  const attached: AttachReady[] = [];
  const output: string[] = [];
  let online = options.online ?? true;
  let now = 1_000;
  const client = new AttachClient(
    {
      connect: (url) => {
        urls.push(url);
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      url: "ws://board.test/v1/runs/r_1/attach",
      setTimer: (fn, ms) => {
        const timer = { fn, ms, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        (timer as { cleared: boolean }).cleared = true;
      },
      now: () => now,
      online: () => online,
    },
    {
      onState: (state) => states.push(state),
      onAttached: (info) => attached.push(info),
      onOutput: (data) => output.push(new TextDecoder().decode(data)),
    },
    { cols: 100, rows: 30 },
  );
  const last = () => sockets[sockets.length - 1] as FakeSocket;
  const fire = () => {
    const timer = timers.find((t) => !t.cleared);
    if (!timer) throw new Error("no timer");
    timer.cleared = true;
    timer.fn();
  };
  return {
    client,
    sockets,
    urls,
    timers,
    states,
    attached,
    output,
    last,
    fire,
    setOnline: (value: boolean) => {
      online = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("attachUrl", () => {
  test("is on the page's own host, wss: over HTTPS, the run id escaped", () => {
    expect(attachUrl({ protocol: "http:", host: "homelab:7317" }, "r_1")).toBe(
      "ws://homelab:7317/v1/runs/r_1/attach",
    );
    expect(attachUrl({ protocol: "https:", host: "homelab.example" }, "r/1 x")).toBe(
      "wss://homelab.example/v1/runs/r%2F1%20x/attach",
    );
  });
});

describe("endOf", () => {
  test("maps the engine's close codes (§7.10) to ends, and anything else to a retry", () => {
    expect(endOf(ATTACH_CLOSE.ended)).toBe("ended");
    expect(endOf(4404)).toBe("unknown-run");
    expect(endOf(4409)).toBe("no-terminal");
    expect(endOf(4503)).toBe("unavailable");
    expect(endOf(CLOSE_POLICY)).toBe("signed-out");
    expect(endOf(1006)).toBeNull();
    expect(endOf(1001)).toBeNull();
  });
});

describe("isAttached", () => {
  test("knows the engine's answer", () => {
    expect(isAttached(READY)).toBe(true);
    expect(isAttached({ type: "attached" })).toBe(false);
    expect(isAttached({ cursor: "c" })).toBe(false);
    expect(isAttached(null)).toBe(false);
  });
});

describe("AttachClient", () => {
  test("sends only the size first (the cookie is the credential), then history and live output", () => {
    const { client, last, urls, states, attached, output } = setup();
    client.start();
    expect(urls).toEqual(["ws://board.test/v1/runs/r_1/attach"]);
    expect(states).toEqual([{ status: "connecting" }]);
    const socket = last();
    expect(socket.binaryType).toBe("arraybuffer");
    socket.open();
    expect(socket.texts).toEqual([{ cols: 100, rows: 30, contract: BOARD_CONTRACT }]);

    socket.attached();
    expect(attached).toEqual([READY]);
    expect(states.at(-1)).toEqual({ status: "attached", info: READY });
    socket.output("line one\r\n");
    socket.output("live");
    // A full reset goes ahead of the history, in the same stream.
    expect(output).toEqual([FULL_RESET, "line one\r\n", "live"]);
  });

  test("ignores output before the engine's answer, and text that isn't it", () => {
    const { client, last, output, attached } = setup();
    client.start();
    last().open();
    last().output("too early");
    last().onmessage?.({ data: "not json" });
    last().onmessage?.({ data: JSON.stringify({ type: "other" }) });
    expect(output).toEqual([]);
    expect(attached).toEqual([]);
  });

  test("sends a long paste in messages of up to 4 KiB, the engine's limit (§13.2)", () => {
    expect(ATTACH_MAX_MESSAGE).toBe(WS_MAX_MESSAGE);
    const { client, last } = setup();
    client.start();
    const socket = last();
    socket.open();
    socket.attached();
    const paste = "é".repeat(5000); // 10,000 bytes
    client.send(paste);
    const chunks = socket.sent.filter((s): s is Uint8Array => typeof s !== "string");
    const sizes = chunks.map((s) => s.length);
    expect(sizes).toEqual([4096, 4096, 1808]);
    const bytes = new Uint8Array(sizes.reduce((a, b) => a + b, 0));
    let at = 0;
    for (const s of chunks) {
      bytes.set(s, at);
      at += s.length;
    }
    expect(new TextDecoder().decode(bytes)).toBe(paste);
  });

  test("types as binary messages and resizes as a JSON message, once attached", () => {
    const { client, last } = setup();
    client.start();
    const socket = last();
    socket.open();
    client.send("early");
    client.resize(90, 20);
    socket.attached();
    client.send("yes\r");
    client.send("");
    client.resize(120, 40);
    client.resize(120, 40);
    expect(socket.typed).toEqual(["yes\r"]);
    expect(socket.texts).toEqual([
      { cols: 100, rows: 30, contract: BOARD_CONTRACT },
      { type: "resize", cols: 120, rows: 40 },
    ]);
  });

  test("a new size before the next attach goes in its first message", () => {
    const { client, last, fire } = setup();
    client.start();
    last().open();
    last().attached();
    last().drop();
    client.resize(70, 22);
    fire();
    last().open();
    expect(last().texts).toEqual([{ cols: 70, rows: 22, contract: BOARD_CONTRACT }]);
  });

  test("a drop attaches again with backoff, and the history comes again", () => {
    const { client, last, sockets, timers, states, attached, fire, advance } = setup();
    client.start();
    last().open();
    last().attached();
    last().drop(1006);
    expect(states.at(-1)).toEqual({ status: "reconnecting", retryAt: 1_000 + backoff(0) });
    expect(timers[0]?.ms).toBe(backoff(0));
    fire();
    expect(sockets).toHaveLength(2);
    last().drop(1006);
    expect(timers[1]?.ms).toBe(backoff(1));
    fire();
    last().open();
    last().attached();
    expect(attached).toHaveLength(2);
    expect(states.at(-1)?.status).toBe("attached");
    // Attached again and stayed up: the backoff starts over.
    advance(STABLE_MS);
    last().drop(1006);
    expect(timers.at(-1)?.ms).toBe(backoff(0));
  });

  test("a re-attach resets the terminal in the stream, after what the old socket sent", () => {
    const { client, last, output, fire } = setup();
    client.start();
    last().open();
    last().attached();
    last().output("history\r\n");
    last().drop(1006);
    fire();
    last().open();
    last().attached();
    last().output("history\r\n");
    // Whatever the terminal still had queued is drawn before the reset.
    expect(output).toEqual([FULL_RESET, "history\r\n", FULL_RESET, "history\r\n"]);
  });

  test("an engine that attaches and drops at once keeps climbing the backoff", () => {
    const { client, last, timers, fire, advance } = setup();
    client.start();
    for (let i = 0; i < 4; i++) {
      last().open();
      last().attached();
      advance(100);
      last().drop(1006);
      fire();
    }
    expect(timers.map((timer) => timer.ms)).toEqual([0, 1, 2, 3].map(backoff));
  });

  test.each([
    [1000, "ended"],
    [4404, "unknown-run"],
    [4409, "no-terminal"],
    [4503, "unavailable"],
    [1008, "signed-out"],
  ] as const)("close %d ends it (%s), without retrying", (code, end) => {
    const { client, last, timers, states } = setup();
    client.start();
    last().open();
    last().drop(code);
    expect(states.at(-1)).toEqual({ status: "closed", end });
    expect(timers).toHaveLength(0);
  });

  test("retry attaches again after an end", () => {
    const { client, last, sockets } = setup();
    client.start();
    last().open();
    last().drop(4409);
    client.retry();
    expect(sockets).toHaveLength(2);
    // Not while one is already being made.
    client.retry();
    expect(sockets).toHaveLength(2);
  });

  test("offline: says so, doesn't retry until the network is back", () => {
    const { client, last, sockets, states, timers, setOnline } = setup();
    client.start();
    last().open();
    last().attached();
    setOnline(false);
    client.wentOffline();
    expect(last().closed).toBe(true);
    expect(states.at(-1)).toEqual({ status: "offline" });
    expect(timers).toHaveLength(0);
    setOnline(true);
    client.retry();
    expect(sockets).toHaveLength(2);
  });

  test("a drop while the browser is offline waits for the network", () => {
    const { client, last, states, timers, setOnline } = setup();
    client.start();
    last().open();
    setOnline(false);
    last().drop(1006);
    expect(states.at(-1)).toEqual({ status: "offline" });
    expect(timers).toHaveLength(0);
  });

  test("stop detaches: the socket closes and nothing comes back", () => {
    const { client, last, sockets, states, output } = setup();
    client.start();
    const socket = last();
    socket.open();
    socket.attached();
    const before = states.length;
    client.stop();
    expect(socket.closed).toBe(true);
    socket.output("after");
    socket.drop(1006);
    client.retry();
    expect(output).toEqual([FULL_RESET]);
    expect(states).toHaveLength(before);
    expect(sockets).toHaveLength(1);
  });
});
