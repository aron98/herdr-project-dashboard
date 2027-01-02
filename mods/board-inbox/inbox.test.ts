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
  type Run,
} from "@herdr-board/core";
import {
  Dispatcher,
  type EngineServer,
  NodesService,
  Store,
  startServer,
  Topology,
} from "@herdr-board/engine";
import { specInboxGlyphs } from "../../test/docs/inbox-glyphs.test-helpers.ts";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { goToAgent } from "../shared/board-agent.js";
import { BoardClient, type ClientIo } from "../shared/board-client.js";
import { type InboxEntry, inboxToastHook, subject, type Toast } from "../shared/board-toasts.js";
import {
  accountWaits,
  age,
  agentRouteWithoutTicket,
  canGoToAgent,
  dismissOutcome,
  dismissPath,
  duplicateTicketTab,
  elevationForKey,
  elevationKey,
  GLYPHS,
  inboxPath,
  isDismissible,
  openProps,
  pendingQuestion,
  runActionForKey,
  runActionKey,
  tone,
  updateDetails,
  why,
} from "./inbox.js";
import {
  elevationPath,
  elevationSets,
  inboxRunActions,
  runActionDone,
  runActionFailed,
  runActionPath,
} from "./lib/run-actions.js";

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
  test("every kind has the glyph of the spec's table (§3.1)", async () => {
    expect(await specInboxGlyphs()).toMatchObject(GLYPHS);
    expect(Object.keys(GLYPHS).sort()).toEqual([...INBOX_KINDS].sort());
    expect(GLYPHS.human_review).toBe("◐");
    expect(GLYPHS.agent_blocked).toBe("⛔");
    expect(GLYPHS.auto_done).toBe("✓");
  });

  test("only the informational kinds can be dismissed", () => {
    const dismissible = INBOX_KINDS.filter(isDismissible);
    expect(dismissible.sort()).toEqual([...DISMISSIBLE_INBOX_KINDS].sort());
    expect(dismissible.sort()).toEqual([
      "auto_done",
      "schedule_skipped",
      "state_removed",
      "sync_refused",
      "sync_unlinked",
      "update_available",
      "update_done",
      "update_failed",
    ]);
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

  test("the pool's item lists the earliest reset and what waits (§7.11)", () => {
    const now = new Date(2026, 11, 18, 12, 0);
    const until = new Date(2026, 11, 18, 15, 0).toISOString();
    const pool = item("accounts_exhausted", {
      project: null,
      ticket: null,
      reason: `1 run waits for an account until ${until}`,
      until,
      waiting: [
        {
          project: "dash",
          ticket: null,
          title: null,
          run_kind: "plan",
          run: "r_1",
          handoff: true,
          until,
          since: until,
        },
      ],
    });
    expect(why(pool, now)).toBe("1 run waits for an account until 15:00");
    expect(accountWaits(pool, now)).toMatchObject({
      reset: "Earliest reset: 15:00",
      lines: [{ subject: "dash planning", ticket: null, cancel: "r_1" }],
    });
    expect(accountWaits(item("due"), now)).toBeNull();
  });

  test("an update item's details: its release and the reason (§3.1)", () => {
    const update = (reason: string | undefined, version: string | null) =>
      updateDetails({ kind: "update_failed", project: null, version, reason });
    expect(update("the source doesn't answer", null)).toBe("the source doesn't answer");
    expect(update("v0.14.0 was refused", "0.14.0")).toBe("v0.14.0 was refused");
    expect(update(undefined, "0.14.0")).toBe("v0.14.0: an update failed");
    expect(updateDetails(item("human_review"))).toBeNull();
  });

  test("an update item has no ticket, agent or run action, and the engine as its subject", () => {
    for (const kind of ["update_available", "update_failed", "update_done"] as const) {
      const update = item(kind, { project: null, ticket: null });
      expect(subject(update as Parameters<typeof subject>[0])).toBe("board-engine");
      expect(openProps(update)).toBeNull();
      expect(canGoToAgent(update)).toBe(false);
      expect(inboxRunActions(update)).toEqual([]);
      for (const key of ["r", "t", "c"]) expect(runActionForKey(update, key)).toBeNull();
    }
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

describe("an inbox tab opened again", () => {
  test("a toast for an item without a ticket shows the Inbox tab already open", () => {
    const spaces = [
      {
        id: "s1",
        active: true,
        tabs: [
          { id: "t1", name: "Inbox", active: false },
          { id: "t2", name: "Inbox", active: true },
        ],
      },
    ];
    const panes = [
      { tab: "t1", mod: "board-inbox" },
      { tab: "t2", mod: "board-inbox" },
    ];
    expect(duplicateTicketTab(spaces, panes, "Inbox", "board-inbox")).toEqual({
      keep: "t1",
      close: "t2",
    });
    expect(
      duplicateTicketTab(spaces, [panes[1] as (typeof panes)[0]], "Inbox", "board-inbox"),
    ).toBeNull();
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
  // Run actions need a node runtime; the fixture's terminals aren't in it,
  // so ending an agent finds it gone already.
  const runtime = new FakeRuntime();
  const topology = Topology.fromConfig({});
  server = startServer({
    store,
    humanToken: TOKEN,
    runtime,
    // For Restart only: it isn't started, so it makes no passes.
    dispatcher: new Dispatcher({
      store,
      runtime,
      nodes: new NodesService(topology, runtime),
      configDir: root,
      engineUrl: "http://127.0.0.1:7420",
      onError: () => {},
    }),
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

/** A client for the person's own requests, as the CLI makes them. */
function person() {
  return new BoardClient(io, { defaults: { ...CLIENT_CONFIG_DEFAULTS, path: "~/client.toml" } });
}

/** An hour from now: within `due_warning`, so DASH-1 becomes a `due` item. */
const soon = () => new Date(Date.now() + 60 * 60_000).toISOString();

/** What `board ticket edit DASH-1 --due <when>` sends (§13.3). */
async function setDue(due: string) {
  await person().request("PATCH", "/v1/tickets/DASH-1", { due });
}

const TITLE_1 = "Board";

function dueToast(due: string): Toast {
  return {
    title: `DASH-1: due ${due}`,
    body: TITLE_1,
    level: "info",
    action: {
      name: "tab.new",
      args: { name: "DASH-1", mod: "board-ticket", props: { ticket: "DASH-1", tab: "details" } },
    },
  };
}

type Followed = { data?: { items: InboxEntry[] } };
const has = (inbox: Followed, ticket: string, kind: InboxKind) =>
  inbox.data?.items.some((i) => i.ticket === ticket && i.kind === kind) ?? false;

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

  test("a change made through the API shows within 2 s", async () => {
    const { inbox, toasts } = follow("inbox");
    await until(() => inbox.data !== undefined, "the first load", 3000);
    expect(has(inbox, "DASH-7", "human_review")).toBe(true);
    const changed = Date.now();
    // `board ticket move DASH-7 merging`: the person approves the review, and the
    // ticket, without a pull request, goes on to done (§8.5).
    const moved = (await person().request("POST", "/v1/tickets/DASH-7/transition", {
      to: "merging",
    })) as { ticket: { status: string } };
    expect(moved.ticket.status).toBe("done");
    await until(() => !has(inbox, "DASH-7", "human_review"), "the item to go", 2000);
    expect(Date.now() - changed).toBeLessThan(2000);
    expect(toasts).toEqual([]);
  });

  test("a new item of a §3.2 kind shows within 2 s, with a toast", async () => {
    const { inbox, toasts } = follow("inbox");
    await until(() => inbox.data !== undefined, "the first load", 3000);
    expect(has(inbox, "DASH-1", "due")).toBe(false);
    const due = soon();
    const changed = Date.now();
    await setDue(due);
    await until(() => has(inbox, "DASH-1", "due"), "the new item", 2000);
    expect(Date.now() - changed).toBeLessThan(2000);
    await until(() => toasts.length > 0, "the toast", 500);
    expect(toasts).toEqual([dueToast(due)]);
  });

  test("toasts don't need an open inbox: the pulse drawer posts them", async () => {
    const { inbox, toasts } = follow("pulse");
    await until(() => inbox.data !== undefined, "the first load", 3000);
    const due = soon();
    await setDue(due);
    await until(() => toasts.length > 0, "the toast", 2000);
    expect(toasts).toEqual([dueToast(due)]);
  });

  test("dismissing an informational item drops it", async () => {
    client = person();
    const before = (await client.get(inboxPath(null))) as { items: InboxEntry[] };
    const notice = before.items.find((i) => i.ticket === "DASH-12");
    if (!notice) throw new Error("the fixture has a state_removed notice for DASH-12");
    expect(notice.kind).toBe("state_removed");
    expect(isDismissible(notice.kind)).toBe(true);
    const done = (await client.request("POST", dismissPath(notice.id))) as {
      id: string;
      dismissed_at: string;
    };
    expect(done.id).toBe(notice.id);
    expect(Number.isNaN(Date.parse(done.dismissed_at))).toBe(false);
    const after = (await client.get(inboxPath(null))) as { items: InboxEntry[] };
    expect(after.items.map((i) => i.id)).toEqual(
      before.items.filter((i) => i.id !== notice.id).map((i) => i.id),
    );
  });

  test("a followed inbox drops a dismissed item, without a toast", async () => {
    const { inbox, toasts } = follow("inbox");
    await until(() => inbox.data !== undefined, "the first load", 3000);
    const notice = inbox.data?.items.find((i) => i.ticket === "DASH-12");
    if (!notice) throw new Error("the fixture has a state_removed notice for DASH-12");
    await person().request("POST", dismissPath(notice.id));
    await until(
      () => !(inbox.data?.items.some((i) => i.id === notice.id) ?? true),
      "the item to go",
      2000,
    );
    expect(toasts).toEqual([]);
  });

  test("dismissing what can't be dismissed, or is gone, fails as the view expects", async () => {
    client = person();
    const items = ((await client.get(inboxPath(null))) as { items: InboxEntry[] }).items;
    const review = items.find((i) => i.kind === "human_review");
    if (!review) throw new Error("the fixture has a human_review item");
    const refused = await client.request("POST", dismissPath(review.id)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({ status: 409, code: "not_dismissible" });
    expect(dismissOutcome(refused)).toBe("failed");
    const gone = await client.request("POST", dismissPath("auto_done:dash:DASH-99")).then(
      () => null,
      (e: unknown) => e,
    );
    expect(gone).toMatchObject({ status: 404 });
    expect(dismissOutcome(gone)).toBe("gone");
    const still = ((await client.get(inboxPath(null))) as { items: InboxEntry[] }).items;
    expect(still.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });

  test("a project's inbox has only its items", async () => {
    client = person();
    const all = (await client.get(inboxPath(null))) as { items: InboxEntry[] };
    const dash = (await client.get(inboxPath("dash"))) as { items: InboxEntry[] };
    expect(dash.items.length).toBeGreaterThan(0);
    expect(dash.items.every((i) => i.project === "dash")).toBe(true);
    expect(dash.items).toEqual(all.items.filter((i) => i.project === "dash"));
  });
});

describe("go to agent", () => {
  test("every agent_blocked item that names its run offers it, with a ticket or without", () => {
    const item = { kind: "agent_blocked" as const, ticket: "DASH-42", run: "r_1" };
    expect(canGoToAgent(item)).toBe(true);
    expect(canGoToAgent({ ...item, run: null })).toBe(false);
    expect(canGoToAgent({ ...item, run: undefined })).toBe(false);
    // A blocked planning run has no ticket (§3.1 offers it for every such item).
    expect(canGoToAgent({ ...item, ticket: null })).toBe(true);
    expect(canGoToAgent({ ...item, kind: "agent_stopped" })).toBe(false);
    // Its agent rests and may have asked something (§7.8).
    expect(canGoToAgent({ ...item, kind: "agent_stopped", rested: true })).toBe(true);
  });

  test("r restarts a stopped review run the engine can restart (§7.8)", () => {
    const item = {
      kind: "agent_stopped",
      ticket: "DASH-42",
      run: "r_1",
      run_kind: "review",
    } as const;
    expect(runActionForKey(item, "r")).toBeNull();
    expect(runActionForKey({ ...item, restartable: true }, "r")).toBe("restart");
    expect(runActionForKey({ ...item, restartable: true }, "t")).toBeNull();
  });

  test("without a ticket, the app's agent.focus on the run's labelled terminal", () => {
    const app = {
      terminals: [{ address: "homelab/t3", labels: { "board.run": "r_plan" } }],
      agents: [{ address: "homelab/t3" }],
    };
    expect(agentRouteWithoutTicket("r_plan", app)).toEqual({
      kind: "native",
      address: "homelab/t3",
      command: { name: "agent.focus", args: { terminal: "homelab/t3" } },
    });
    // The ways out are named, in the same words as in the chat (§7.10).
    const unshown = agentRouteWithoutTicket("r_plan", { ...app, agents: [] });
    expect(unshown).toEqual(
      goToAgent(
        { id: "r_plan", ticket: null, terminal: "homelab/t3", state: "blocked" },
        { ...app, agents: [] },
      ),
    );
    expect(unshown).toMatchObject({
      kind: "none",
      reason: expect.stringMatching(/`board nodes connect`.*web board/),
    });
    expect(agentRouteWithoutTicket("r_other", app).kind).toBe("none");
  });
});

describe("run actions", () => {
  test("keys act only on what the item offers", () => {
    const stopped = {
      kind: "agent_stopped" as const,
      ticket: "DASH-42",
      run: "r_1",
      run_kind: "implement" as const,
      state_category: "active" as const,
    };
    const blocked = { ...stopped, kind: "agent_blocked" as const };
    expect(runActionForKey(stopped, "r")).toBe("restart");
    expect(runActionForKey(stopped, "t")).toBe("take-over");
    expect(runActionForKey(stopped, "c")).toBe("cancel");
    expect(runActionForKey(blocked, "r")).toBeNull();
    expect(runActionForKey(blocked, "t")).toBe("take-over");
    expect(runActionForKey({ ...stopped, ticket: null }, "t")).toBeNull();
    // A review run's item: only Cancel run (§7.8).
    const review = { ...stopped, run_kind: "review" as const };
    expect(runActionForKey(review, "r")).toBeNull();
    expect(runActionForKey(review, "t")).toBeNull();
    expect(runActionForKey(review, "c")).toBe("cancel");
    // An implementation run whose ticket has left its active state: only Cancel run (§7.8).
    const inReview = { ...stopped, state_category: "review" as const };
    expect(runActionForKey(inReview, "r")).toBeNull();
    expect(runActionForKey(inReview, "t")).toBeNull();
    expect(runActionForKey(inReview, "c")).toBe("cancel");
    expect(runActionForKey({ ...stopped, kind: "human_review" as const }, "c")).toBeNull();
    expect(runActionForKey(stopped, "q")).toBeNull();
    expect(runActionKey("take-over")).toBe("t");
  });

  test("a question asking first is dropped when the selection moves or its item leaves", () => {
    const items = [{ id: "a" }, { id: "b" }];
    const asking = { item: "a", action: "take-over" as const };
    expect(pendingQuestion(null, items, 0)).toBeNull();
    expect(pendingQuestion(asking, items, 0)).toBe(asking);
    // Another line clicked, or j/k.
    expect(pendingQuestion(asking, items, 1)).toBeNull();
    // The item left the inbox on a reload: the line now shows another item.
    expect(pendingQuestion(asking, [{ id: "b" }], 0)).toBeNull();
    expect(pendingQuestion(asking, [], 0)).toBeNull();
    // The pool's item stays while the run asked about no longer waits (§7.11).
    const cancel = { item: "a", run: "r_1" };
    expect(pendingQuestion(cancel, [{ id: "a", waiting: [{ run: "r_1" }] }], 0)).toBe(cancel);
    expect(pendingQuestion(cancel, [{ id: "a", waiting: [{ run: null }] }], 0)).toBeNull();
  });

  test("taking over a blocked run from the inbox resolves its item; again is refused", async () => {
    client = person();
    const items = ((await client.get(inboxPath(null))) as { items: InboxEntry[] }).items;
    const blocked = items.find((i) => i.kind === "agent_blocked" && i.ticket === "DASH-11");
    if (!blocked || typeof blocked.run !== "string") {
      throw new Error("the fixture has a blocked run of DASH-11");
    }
    expect(blocked.run_kind).toBe("implement");
    expect(blocked.state_category).toBe("active");
    expect(inboxRunActions(blocked)).toEqual(["take-over", "cancel"]);
    const answer = await client.request("POST", runActionPath(blocked.run, "take-over"));
    expect(runActionDone("take-over", "DASH-11", answer)).toEqual({
      text: "Took over DASH-11: it is in refined with agent: never, for you to work on.",
      error: false,
    });
    const after = ((await client.get(inboxPath(null))) as { items: InboxEntry[] }).items;
    expect(after.some((i) => i.id === blocked.id)).toBe(false);

    const refused = await client.request("POST", runActionPath(blocked.run, "take-over")).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({ status: 409, code: "cannot_take_over" });
    const said = runActionFailed("take-over", "DASH-11", refused);
    expect(said.error).toBe(true);
    expect(said.text).toStartWith("Couldn't take over DASH-11: it can't be taken over.");
    expect(said.text).toEndWith("(cannot_take_over)");
  });

  test("cancelling a blocked run from the inbox resolves its item", async () => {
    client = person();
    const items = ((await client.get(inboxPath(null))) as { items: InboxEntry[] }).items;
    const blocked = items.find((i) => i.kind === "agent_blocked" && i.ticket === "DASH-11");
    if (!blocked || typeof blocked.run !== "string") {
      throw new Error("the fixture has a blocked run of DASH-11");
    }
    const answer = await client.request("POST", runActionPath(blocked.run, "cancel"));
    expect(runActionDone("cancel", "DASH-11", answer).text).toBe("Cancelled the run of DASH-11.");
    expect(answer).toMatchObject({ run: { id: blocked.run, state: "cancelled" } });
    const after = ((await client.get(inboxPath(null))) as { items: InboxEntry[] }).items;
    expect(after.some((i) => i.id === blocked.id)).toBe(false);
  });
});

describe("an elevation item's keys (§7.12)", () => {
  type Entry = import("./inbox.js").InboxEntry;
  const elevation = { sets: [], refusal: null, marks: [] };

  test("a approves and x refuses, as the item offers", () => {
    expect(elevationForKey({ elevation }, "a")).toBe("approve");
    expect(elevationForKey({ elevation }, "x")).toBe("refuse");
    expect(elevationForKey({ elevation }, "r")).toBeNull();
    // Another item's x still dismisses.
    expect(elevationForKey({}, "x")).toBeNull();
    const refusal = { code: "needs_sandbox", message: "no sandbox", sets: ["mail"] };
    expect(elevationForKey({ elevation: { ...elevation, refusal } }, "a")).toBeNull();
    expect(elevationForKey({ elevation: { ...elevation, refusal } }, "x")).toBe("refuse");
    expect(elevationKey("approve") + elevationKey("refuse")).toBe("ax");
  });

  test("a set that refused a restart is approved with a; r then restarts with it, once", async () => {
    const omac = { argv: ["claude"], sandbox: "omac" as const };
    store.setGlobal({
      agents: { implementer: omac, reviewer: omac, planner: omac, chat: omac },
      permissions: { mail: { skills: ["mail"] } },
    });
    await store.updateRun("r_11", (r) => ({
      ...r,
      state: "failed",
      ended_at: new Date().toISOString(),
    }));
    const engine = person();
    client = engine;
    await engine.request("PATCH", "/v1/tickets/DASH-11", { permissions: ["mail"] });
    const lines = async () =>
      ((await engine.get(inboxPath(null))) as { items: Entry[] }).items.filter(
        (i) => i.ticket === "DASH-11",
      );
    /** The answer to `r` on the stopped run's line. */
    const restart = async () => {
      const line = (await lines()).find((i) => runActionForKey(i, "r") === "restart");
      return engine.request("POST", runActionPath(line?.run as string, "restart"));
    };
    const refused = await restart().catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 409, code: "needs_sign_off" });
    expect(runActionFailed("restart", "DASH-11", refused).text).toContain("your sign-off first");

    const asks = (await lines()).find((i) => elevationForKey(i, "a") === "approve");
    if (asks?.elevation === undefined) throw new Error("the inbox doesn't ask for the set");
    expect(why(asks)).toBe("asks for mail");
    const sets = elevationSets(asks.elevation, "approve");
    await engine.request("POST", elevationPath("DASH-11", "approve"), { sets });
    expect((await lines()).map((i) => i.kind)).toEqual(["agent_stopped"]);

    const { run } = (await restart()) as { run: Run };
    expect(run.permissions?.elevation?.sets).toEqual(["mail"]);
    expect(store.grants.get("dash", "DASH-11")).toBeUndefined();
  });
});
