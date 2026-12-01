import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLIENT_CONFIG_DEFAULTS,
  DISMISSIBLE_INBOX_KINDS,
  INBOX_KINDS,
  type InboxItem,
  type InboxKind,
} from "@herdr-board/core";
import { type EngineServer, Store, startServer } from "@herdr-board/engine";
import { BoardClient, type ClientIo } from "../shared/board-client.js";
import { type InboxEntry, newToasts, toastFor } from "../shared/board-toasts.js";
import { age, dismissPath, GLYPHS, inboxPath, isDismissible, tone, why } from "./inbox.js";

function item(kind: InboxKind, extra: Partial<InboxItem> = {}): InboxItem {
  const base: InboxItem = {
    id: `${kind}:dash:DASH-41`,
    kind,
    project: "dash",
    ticket: "DASH-41",
    since: "2026-12-01T08:00:00.000Z",
    rank: 80,
  };
  return { ...base, ...extra } as InboxItem;
}

describe("a line", () => {
  test("every kind has its glyph (§3.1)", () => {
    expect(Object.keys(GLYPHS).sort()).toEqual([...INBOX_KINDS].sort());
    expect(GLYPHS.human_review).toBe("◐");
    expect(GLYPHS.agent_blocked).toBe("⛔");
    expect(GLYPHS.auto_done).toBe("✓");
  });

  test("only the informational kinds can be dismissed", () => {
    const dismissible = INBOX_KINDS.filter(isDismissible);
    expect(dismissible.sort()).toEqual([...DISMISSIBLE_INBOX_KINDS].sort());
    expect(dismissible.sort()).toEqual(["auto_done", "schedule_skipped", "state_removed"]);
  });

  test("its colour says how urgent it is", () => {
    expect(tone("agent_blocked")).toBe("blocked");
    expect(tone("agent_stopped")).toBe("blocked");
    expect(tone("integration_failed")).toBe("blocked");
    expect(tone("human_review")).toBe("needs");
    expect(tone("due")).toBe("needs");
    expect(tone("auto_done")).toBe("info");
  });

  test("why it is here: the engine's reason, else the kind's", () => {
    expect(why(item("due", { reason: "due 2026-12-03" }))).toBe("due 2026-12-03");
    for (const kind of INBOX_KINDS) expect(why(item(kind))).not.toBe("");
    expect(why(item("human_review"))).toBe("waits for your review");
  });

  test("age is short", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    expect(age("2026-12-01T11:59:30Z", now)).toBe("now");
    expect(age("2026-12-01T11:55:00Z", now)).toBe("5m");
    expect(age("2026-12-01T09:00:00Z", now)).toBe("3h");
    expect(age("2026-11-29T12:00:00Z", now)).toBe("2d");
    expect(age("2026-10-01T12:00:00Z", now)).toBe("8w");
    expect(age("not a date", now)).toBe("");
  });

  test("paths", () => {
    expect(inboxPath(null)).toBe("/v1/inbox");
    expect(inboxPath("dash")).toBe("/v1/inbox?project=dash");
    expect(dismissPath("auto_done:dash:DASH-1")).toBe(
      "/v1/inbox/auto_done%3Adash%3ADASH-1/dismiss",
    );
  });
});

// ── Against the engine ────────────────────────────────────────────────────────

const FIXTURE = join(import.meta.dir, "../../test/fixtures/read-api");
const TOKEN = "inbox-test-token-0123456789";

let root: string;
let store: Store;
let server: EngineServer;
let client: BoardClient | undefined;
let running: Promise<void> | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "herdr-board-inbox-"));
  await cp(FIXTURE, join(root, "data"), { recursive: true });
  store = await Store.open({ dataDir: join(root, "data") });
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    feed: { pollTimeoutMs: 200, wsAuthTimeoutMs: 200 },
  });
  await writeFile(join(root, "token"), TOKEN);
  await writeFile(
    join(root, "client.toml"),
    `url = "${server.url.origin}"\ntoken_file = "~/token"\n`,
  );
});

afterEach(async () => {
  await client?.stop();
  await running;
  client = undefined;
  running = undefined;
  await server.stop();
  await store.close();
  await rm(root, { recursive: true, force: true });
});

/** The app's side, on this machine's files, `fetch` and WebSocket. */
const io: ClientIo = {
  readTextFile: async (path) => {
    const file = Bun.file(path);
    return (await file.exists()) ? file.text() : null;
  },
  home: () => root,
  fetch: (url, options) => fetch(url, options),
  connectWebSocket: async (url) => {
    const ws = new WebSocket(url);
    const queue: string[] = [];
    const waiting: Array<{ resolve: (m: string) => void; reject: (e: Error) => void }> = [];
    let closed = false;
    ws.onmessage = (event) => {
      const next = waiting.shift();
      if (next) next.resolve(String(event.data));
      else queue.push(String(event.data));
    };
    ws.onclose = () => {
      closed = true;
      for (const w of waiting.splice(0)) w.reject(new Error("closed"));
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("can't connect"));
    });
    return {
      read: () => {
        const message = queue.shift();
        if (message !== undefined) return Promise.resolve(message);
        if (closed) return Promise.reject(new Error("closed"));
        return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
      },
      write: async (data) => ws.send(data),
      close: async () => ws.close(),
    };
  },
};

async function until(condition: () => boolean, what: string, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** A client following the engine as the mod does: the whole inbox, toasts on every update. */
function follow() {
  client = new BoardClient(io, {
    defaults: { ...CLIENT_CONFIG_DEFAULTS, path: "~/client.toml" },
    backoffMs: [20],
  });
  const inbox = client.resource<{ items: InboxEntry[] }>(inboxPath(null));
  const toasts: ReturnType<typeof toastFor>[] = [];
  let seen: string[] = [];
  let loadedAt: Date | null = null;
  running = client.run({
    sleep: (ms) => Bun.sleep(ms),
    notify: () => {
      if (inbox.data === undefined || inbox.loadedAt === loadedAt) return;
      const next = newToasts(inbox.data.items, seen, loadedAt === null);
      loadedAt = inbox.loadedAt;
      seen = next.seen;
      toasts.push(...next.toast.map(toastFor));
    },
  });
  return { inbox, toasts };
}

describe("the inbox against the engine", () => {
  test("loads the ranked items with titles, without toasting what is already there", async () => {
    const { inbox, toasts } = follow();
    await until(() => inbox.data !== undefined, "the first load", 3000);
    const items = inbox.data?.items ?? [];
    expect(items.length).toBeGreaterThan(0);
    const ranks = items.map((i) => i.rank);
    expect(ranks).toEqual([...ranks].sort((a, b) => b - a));
    expect(items.find((i) => i.ticket === "DASH-12")).toMatchObject({
      kind: "state_removed",
      title: expect.any(String),
    });
    expect(toasts).toEqual([]);
  });

  test("a change to a ticket shows within 2 s, with a toast", async () => {
    const { inbox, toasts } = follow();
    await until(() => inbox.data !== undefined, "the first load", 3000);
    expect(inbox.data?.items.some((i) => i.ticket === "DASH-8" && i.kind === "human_review")).toBe(
      false,
    );

    const ticket = store.ticket("dash", "DASH-8");
    if (!ticket) throw new Error("the fixture has DASH-8");
    const changed = Date.now();
    // What `board ticket move DASH-8 human_review` does through the API.
    await store.writeTicket(
      "dash",
      {
        ...ticket,
        status: "human_review",
        updated: new Date().toISOString(),
      },
      "human",
    );
    await until(
      () =>
        inbox.data?.items.some((i) => i.ticket === "DASH-8" && i.kind === "human_review") ?? false,
      "the new item",
      2000,
    );
    expect(Date.now() - changed).toBeLessThan(2000);
    expect(toasts).toEqual([
      {
        title: "DASH-8 is ready for your review",
        body: "Badge flickers",
        level: "info",
        action: {
          name: "tab.new",
          args: {
            name: "DASH-8",
            mod: "board-inbox",
            props: { ticket: "DASH-8", tab: "review" },
          },
        },
      },
    ]);
  });

  test("a project's inbox has only its items", async () => {
    client = new BoardClient(io, {
      defaults: { ...CLIENT_CONFIG_DEFAULTS, path: "~/client.toml" },
    });
    const all = (await client.get(inboxPath(null))) as { items: InboxEntry[] };
    const dash = (await client.get(inboxPath("dash"))) as { items: InboxEntry[] };
    expect(dash.items.length).toBeGreaterThan(0);
    expect(dash.items.every((i) => i.project === "dash")).toBe(true);
    expect(dash.items).toEqual(all.items.filter((i) => i.project === "dash"));
  });
});
