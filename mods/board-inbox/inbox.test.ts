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
import { type InboxEntry, inboxToastHook, type Toast } from "../shared/board-toasts.js";
import {
  age,
  dismissOutcome,
  dismissPath,
  duplicateTicketTab,
  GLYPHS,
  inboxPath,
  isDismissible,
  tone,
  why,
} from "./inbox.js";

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

  test("a failed dismissal: older engine, item gone, or an error", () => {
    const err = (status: number, message: string) => ({ status, code: "x", message });
    expect(dismissOutcome(err(404, "no such endpoint: /v1/inbox/a/dismiss"))).toBe("unsupported");
    expect(dismissOutcome(err(405, "POST is not allowed here"))).toBe("unsupported");
    expect(dismissOutcome(err(404, "no open inbox item a"))).toBe("gone");
    expect(dismissOutcome(err(409, "can't be dismissed"))).toBe("failed");
    expect(dismissOutcome(err(0, "can't reach"))).toBe("failed");
    expect(dismissOutcome(new Error("boom"))).toBe("failed");
  });

  test("paths", () => {
    expect(inboxPath(null)).toBe("/v1/inbox");
    expect(inboxPath("dash")).toBe("/v1/inbox?project=dash");
    expect(dismissPath("auto_done:dash:DASH-1")).toBe(
      "/v1/inbox/auto_done%3Adash%3ADASH-1/dismiss",
    );
  });
});

describe("a ticket tab opened again", () => {
  const tab = (id: string, name: string, active = false) => ({ id, name, active });
  const space = (id: string, active: boolean, tabs: ReturnType<typeof tab>[]) => ({
    id,
    active,
    tabs,
  });
  const view = (t: string) => ({ tab: t, mod: "board-inbox" });
  const dup = (
    spaces: Parameters<typeof duplicateTicketTab>[0],
    panes: { tab: string; mod?: string }[],
  ) => duplicateTicketTab(spaces, panes, "DASH-8", "board-inbox");

  test("shows the tab already open and closes the new one", () => {
    const spaces = [
      space("s1", true, [tab("t1", "api"), tab("t2", "DASH-8"), tab("t3", "DASH-8", true)]),
    ];
    expect(dup(spaces, [{ tab: "t1" }, view("t2"), view("t3")])).toEqual({
      keep: "t2",
      close: "t3",
    });
  });

  test("a second toast click while the first tab is shown: the first one stays", () => {
    // Three of them (clicked twice before this ran): the first is kept.
    const spaces = [
      space("s1", true, [tab("t2", "DASH-8"), tab("t3", "DASH-8"), tab("t4", "DASH-8", true)]),
    ];
    expect(dup(spaces, [view("t2"), view("t3"), view("t4")])).toEqual({ keep: "t2", close: "t4" });
  });

  test("leaves the tab alone when nothing duplicates it", () => {
    // The only one.
    expect(
      dup([space("s1", true, [tab("t1", "api"), tab("t3", "DASH-8", true)])], [view("t3")]),
    ).toBeNull();
    // Another ticket's tab is shown.
    expect(
      dup(
        [space("s1", true, [tab("t2", "DASH-8"), tab("t3", "DASH-9", true)])],
        [view("t2"), view("t3")],
      ),
    ).toBeNull();
    // A tab someone named DASH-8 that isn't a ticket view.
    expect(
      dup(
        [space("s1", true, [tab("t2", "DASH-8"), tab("t3", "DASH-8", true)])],
        [{ tab: "t2" }, view("t3")],
      ),
    ).toBeNull();
    // The other one is in another space: closing would leave this space, so keep both.
    expect(
      dup(
        [
          space("s0", false, [tab("t2", "DASH-8", true)]),
          space("s1", true, [tab("t3", "DASH-8", true)]),
        ],
        [view("t2"), view("t3")],
      ),
    ).toBeNull();
    // No space shown.
    expect(dup([space("s1", false, [tab("t3", "DASH-8", true)])], [view("t3")])).toBeNull();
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

/**
 * A client following the engine as a board mod does, posting toasts with
 * `inboxToastHook` (what `followInboxToasts` runs in the app). `view` is what
 * the mod itself shows: the inbox, or the pulse, which doesn't show the inbox
 * but posts the toasts all the same.
 */
function follow(view: "inbox" | "pulse") {
  client = new BoardClient(io, {
    defaults: { ...CLIENT_CONFIG_DEFAULTS, path: "~/client.toml" },
    backoffMs: [20],
  });
  if (view === "pulse") client.resource("/v1/pulse");
  else client.resource(inboxPath(null));
  const toasts: Toast[] = [];
  let seen: unknown;
  const hook = inboxToastHook(client, {
    getSeen: () => seen,
    setSeen: (next) => {
      seen = next;
    },
    notify: (toast) => toasts.push(toast),
    now: () => Date.now(),
  });
  const inbox = client.resources.find((r) => r.path === "/v1/inbox") as {
    data?: { items: InboxEntry[] };
  };
  running = client.run({ sleep: (ms) => Bun.sleep(ms), notify: hook });
  return { inbox, toasts };
}

/** Moves DASH-8 to human review. */
async function moveToReview() {
  const ticket = store.ticket("dash", "DASH-8");
  if (!ticket) throw new Error("the fixture has DASH-8");
  // A stand-in for `board ticket move DASH-8 human_review` until the CLI and
  // the write endpoints exist (#33, #35): the engine's own write, which
  // `POST /v1/tickets/:key/transition` will make, and its change feed entry.
  await store.writeTicket(
    "dash",
    { ...ticket, status: "human_review", updated: new Date().toISOString() },
    "human",
  );
}

const DASH_8_REVIEW: Toast = {
  title: "DASH-8 is ready for your review",
  body: "Badge flickers",
  level: "info",
  action: {
    name: "tab.new",
    args: { name: "DASH-8", mod: "board-inbox", props: { ticket: "DASH-8", tab: "review" } },
  },
};

const inReview = (inbox: { data?: { items: InboxEntry[] } }) =>
  inbox.data?.items.some((i) => i.ticket === "DASH-8" && i.kind === "human_review") ?? false;

describe("the inbox against the engine", () => {
  test("loads the ranked items with titles, without toasting what is already there", async () => {
    const { inbox, toasts } = follow("inbox");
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
    const { inbox, toasts } = follow("inbox");
    await until(() => inbox.data !== undefined, "the first load", 3000);
    expect(inReview(inbox)).toBe(false);
    const changed = Date.now();
    await moveToReview();
    await until(() => inReview(inbox), "the new item", 2000);
    expect(Date.now() - changed).toBeLessThan(2000);
    await until(() => toasts.length > 0, "the toast", 500);
    expect(toasts).toEqual([DASH_8_REVIEW]);
  });

  test("toasts don't need an open inbox: the pulse posts them too", async () => {
    const { inbox, toasts } = follow("pulse");
    await until(() => inbox.data !== undefined, "the first load", 3000);
    await moveToReview();
    await until(() => toasts.length > 0, "the toast", 2000);
    expect(toasts).toEqual([DASH_8_REVIEW]);
  });

  test("dismissing: an engine without the endpoint says so; one with it drops the item", async () => {
    client = new BoardClient(io, {
      defaults: { ...CLIENT_CONFIG_DEFAULTS, path: "~/client.toml" },
    });
    const before = (await client.get(inboxPath(null))) as { items: InboxEntry[] };
    const notice = before.items.find((i) => i.ticket === "DASH-12");
    if (!notice) throw new Error("the fixture has a state_removed notice for DASH-12");
    expect(isDismissible(notice.kind)).toBe(true);
    const error = await client.request("POST", dismissPath(notice.id)).then(
      () => null,
      (e: unknown) => e,
    );
    const after = (await client.get(inboxPath(null))) as { items: InboxEntry[] };
    if (error === null) {
      // An engine with M2.5 (#33).
      expect(after.items.some((i) => i.id === notice.id)).toBe(false);
    } else {
      // This engine has no dismiss endpoint yet: the view hides the buttons.
      expect(dismissOutcome(error)).toBe("unsupported");
      expect(after.items.some((i) => i.id === notice.id)).toBe(true);
    }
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
