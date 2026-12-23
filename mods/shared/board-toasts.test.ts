import { describe, expect, test } from "bun:test";
import { INBOX_KINDS, type InboxKind, TOAST_INBOX_KINDS } from "@herdr-board/core";
import { BoardClient, type ClientIo } from "./board-client.js";
import {
  INBOX_MOD,
  INBOX_TAB,
  type InboxEntry,
  InboxToaster,
  inboxToastHook,
  newToasts,
  openAction,
  readSeen,
  SEEN_GRACE_MS,
  type Seen,
  sameSeen,
  subject,
  TICKET_MOD,
  type Toast,
  ticketTab,
  toastFor,
} from "./board-toasts.js";

function item(kind: InboxKind, extra: Partial<InboxEntry> = {}): InboxEntry {
  return {
    id: `${kind}:dash:DASH-41`,
    kind,
    project: "dash",
    ticket: "DASH-41",
    since: "2026-12-01T08:00:00.000Z",
    rank: 80,
    title: "Pulse drawer",
    ...extra,
  };
}

describe("subject", () => {
  test("is the ticket's key, else the project's draft or planning run", () => {
    expect(subject(item("human_review"))).toBe("DASH-41");
    expect(subject(item("draft", { ticket: null, draft: "2026-11-29-pulse" }))).toBe("dash draft");
    expect(subject(item("agent_blocked", { ticket: null, run: "r1" }))).toBe("dash planning");
    expect(subject(item("agent_blocked", { ticket: null }))).toBe("dash");
  });

  test("tells the pool's item from the engine's own", () => {
    const pool = item("accounts_exhausted", { ticket: null, project: null, title: null });
    expect(subject(pool)).toBe("accounts");
    expect(subject({ ...pool, kind: "update_failed" })).toBe("board-engine");
    // Its title has the reason; the body doesn't repeat it.
    const toast = toastFor({ ...pool, reason: "2 runs wait" });
    expect(toast.title).toBe("No account of the pool is free: 2 runs wait");
    expect(toast.body).toBeUndefined();
  });
});

describe("ticketTab", () => {
  test("review items open on Review, agent items on Runs, others on Details", () => {
    expect(ticketTab("human_review")).toBe("review");
    expect(ticketTab("review_exhausted")).toBe("review");
    expect(ticketTab("integration_failed")).toBe("review");
    expect(ticketTab("agent_blocked")).toBe("runs");
    expect(ticketTab("agent_stopped")).toBe("runs");
    expect(ticketTab("due")).toBe("details");
    expect(ticketTab("auto_done")).toBe("details");
  });
});

describe("openAction", () => {
  test("opens the ticket view as a tab", () => {
    expect(openAction(item("human_review"))).toEqual({
      name: "tab.new",
      args: {
        name: "DASH-41",
        mod: TICKET_MOD,
        props: { ticket: "DASH-41", tab: "review" },
      },
    });
  });

  test("opens the inbox as a tab for an item without a ticket, never toggling it", () => {
    // `mod.open` toggles: clicked while the inbox popup is open, it would close it.
    expect(openAction(item("agent_blocked", { ticket: null, run: "r1" }))).toEqual({
      name: "tab.new",
      args: { name: INBOX_TAB, mod: INBOX_MOD, props: {} },
    });
    expect(INBOX_TAB).toBe("Inbox");
  });
});

describe("toastFor", () => {
  test("says what happened, with the title and an action (§3.2)", () => {
    expect(toastFor(item("human_review"))).toEqual({
      title: "DASH-41 is ready for your review",
      body: "Pulse drawer",
      level: "info",
      action: openAction(item("human_review")),
    });
  });

  test("has a title for every toasted kind", () => {
    const titles = TOAST_INBOX_KINDS.map((kind) => toastFor(item(kind)).title);
    expect(titles).toEqual([
      "DASH-41 is ready for your review",
      "DASH-41: the agent is asking something",
      "DASH-41: the agent stopped",
      "DASH-41: the review rounds ran out",
      "DASH-41: due soon",
      "DASH-41: its pull request was closed without merging",
      "No account of the pool is free: runs wait",
      "DASH-41: its pull request can't merge",
      "DASH-41: changed on both the board and GitHub",
      "DASH-41: an update check failed",
      "DASH-41 asks for permission sets that need your sign-off",
    ]);
  });

  test("says which update failed, for the engine's own items (§4.6)", () => {
    const update = {
      ...item("update_failed", { reason: "v0.14.0 was refused (checksum): …" }),
      project: null,
      ticket: null,
      version: "0.14.0",
      title: null,
    };
    expect(toastFor(update)).toMatchObject({
      title: "board-engine: the update to v0.14.0 failed",
      body: "v0.14.0 was refused (checksum): …",
      level: "warning",
      action: { name: "tab.new", args: { name: "Inbox", mod: "board-inbox", props: {} } },
    });
  });

  test("uses the engine's reason where it says more", () => {
    expect(toastFor(item("due", { reason: "was due 2026-12-01" })).title).toBe(
      "DASH-41: was due 2026-12-01",
    );
    expect(toastFor(item("agent_stopped", { reason: "the run failed" })).title).toBe(
      "DASH-41: the run failed",
    );
  });

  test("warns for agents and review rounds, informs otherwise; no body without a title", () => {
    expect(toastFor(item("agent_blocked")).level).toBe("warning");
    expect(toastFor(item("review_exhausted")).level).toBe("warning");
    expect(toastFor(item("due")).level).toBe("info");
    expect(toastFor(item("human_review", { title: null }))).not.toHaveProperty("body");
  });
});

const T0 = Date.parse("2026-12-01T12:00:00Z");

describe("newToasts", () => {
  const all = INBOX_KINDS.map((kind) => item(kind, { id: `${kind}:dash:DASH-41` }));
  const ids = (seen: Seen) => Object.keys(seen).sort();

  test("only the kinds of §3.2 get a toast (D32)", () => {
    const { toast } = newToasts(all, {}, [], T0);
    expect(toast.map((i) => i.kind).sort()).toEqual([...TOAST_INBOX_KINDS].sort());
  });

  test("a first load toasts nothing and leaves the shared list as it is", () => {
    const shared = { "other:dash:DASH-1": T0 - 1000 };
    const first = newToasts(all, shared, null, T0);
    expect(first.toast).toEqual([]);
    expect(first.seen).toBe(shared);
    expect(first.baseline).toEqual(all.map((i) => i.id).sort());
    // Its baseline keeps it from toasting them later.
    expect(newToasts(all, first.seen, first.baseline, T0).toast).toEqual([]);
  });

  test("later loads merge into the shared list, never drop what others added", () => {
    const shared = { "x:dash:DASH-1": T0 };
    const next = newToasts([item("due", { id: "due:dash:DASH-2" })], shared, [], T0 + 1000);
    expect(next.seen).toEqual({ "x:dash:DASH-1": T0, "due:dash:DASH-2": T0 + 1000 });
  });

  test("toasts a new item once", () => {
    const old = [item("due", { id: "due:1" })];
    const fresh = item("human_review", { id: "hr:2" });
    const a = newToasts(old, {}, null, T0);
    const b = newToasts([...old, fresh], a.seen, a.baseline, T0);
    expect(b.toast).toEqual([fresh]);
    expect(newToasts([...old, fresh], b.seen, b.baseline, T0).toast).toEqual([]);
  });

  test("an id is kept for a grace period after its item goes, then forgotten", () => {
    const it = item("agent_blocked", { id: "ab:1" });
    const seen = newToasts([it], {}, [], T0).seen;
    const soon = newToasts([], seen, [], T0 + SEEN_GRACE_MS - 1);
    expect(ids(soon.seen)).toEqual(["ab:1"]);
    expect(newToasts([it], soon.seen, [], T0 + SEEN_GRACE_MS - 1).toast).toEqual([]);
    const later = newToasts([], seen, [], T0 + SEEN_GRACE_MS);
    expect(later.seen).toEqual({});
    expect(newToasts([it], later.seen, [], T0 + SEEN_GRACE_MS).toast).toEqual([it]);
  });

  test("the baseline forgets items that are gone, so one that comes back is new", () => {
    const it = item("agent_blocked", { id: "ab:1" });
    const first = newToasts([it], {}, null, T0);
    const gone = newToasts([], first.seen, first.baseline, T0);
    expect(gone.baseline).toEqual([]);
    expect(newToasts([it], gone.seen, gone.baseline, T0).toast).toEqual([it]);
  });
});

test("readSeen takes only a map of numbers; anything else is empty", () => {
  expect(readSeen({ a: 1, b: "x" })).toEqual({ a: 1 });
  expect(readSeen(["a", "b"])).toEqual({});
  expect(readSeen(undefined)).toEqual({});
  expect(readSeen(null)).toEqual({});
});

test("sameSeen compares seen lists", () => {
  expect(sameSeen({}, {})).toBe(true);
  expect(sameSeen({ a: 1 }, { a: 1 })).toBe(true);
  expect(sameSeen({ a: 1 }, { a: 2 })).toBe(false);
  expect(sameSeen({ a: 1 }, { a: 1, b: 1 })).toBe(false);
});

/** Mods sharing one `shared()` value, each posting into one list of toasts. */
function sharedState() {
  const state: { value: unknown; writes: number; toasts: Toast[] } = {
    value: undefined,
    writes: 0,
    toasts: [],
  };
  const toaster = (now = () => T0) =>
    new InboxToaster({
      getSeen: () => state.value,
      setSeen: (seen) => {
        state.value = seen;
        state.writes++;
      },
      notify: (toast) => state.toasts.push(toast),
      now,
    });
  return { state, toaster };
}

describe("InboxToaster in several mods", () => {
  const x = item("due", { id: "due:x", ticket: "DASH-1" });
  const y = item("human_review", { id: "hr:y", ticket: "DASH-2" });

  test("each toast goes out once, whichever mod sees it first", () => {
    const { state, toaster } = sharedState();
    const pulse = toaster();
    const inbox = toaster();
    pulse.update([x]);
    inbox.update([x]);
    pulse.update([x, y]);
    inbox.update([x, y]);
    expect(state.toasts.map((t) => t.title)).toEqual(["DASH-2 is ready for your review"]);
  });

  test("a mod opened while another is behind doesn't swallow a new item (minor 3)", () => {
    const { state, toaster } = sharedState();
    const sidebar = toaster();
    sidebar.update([x]); // first load
    sidebar.update([x]); // live
    const before = state.value;
    // y arrives; a popup opens and loads before the sidebar's feed catches up.
    const popup = toaster();
    popup.update([x, y]);
    expect(state.value).toEqual(before); // its first load claims nothing
    sidebar.update([x, y]);
    expect(state.toasts.map((t) => t.title)).toEqual(["DASH-2 is ready for your review"]);
    popup.update([x, y]);
    expect(state.toasts).toHaveLength(1);
  });

  test("writes the shared value only when it changes", () => {
    const { state, toaster } = sharedState();
    const pulse = toaster();
    pulse.update([x]);
    pulse.update([x]);
    pulse.update([x]);
    expect(state.writes).toBe(1);
  });
});

describe("inboxToastHook", () => {
  const noNetwork: ClientIo = {
    readTextFile: async () => null,
    home: () => "/home/ada",
    fetch: () => Promise.reject(new Error("no network in this test")),
    connectWebSocket: () => Promise.reject(new Error("no network in this test")),
  };
  const defaults = { path: "~/client.toml", url: "http://127.0.0.1:1", token_file: "~/token" };

  test("follows the whole inbox, reusing the client's resource", () => {
    const client = new BoardClient(noNetwork, { defaults });
    const own = client.resource("/v1/inbox");
    inboxToastHook(client, {
      getSeen: () => ({}),
      setSeen: () => {},
      notify: () => {},
      now: () => T0,
    });
    expect(client.resources).toEqual([own]);
    const pulse = new BoardClient(noNetwork, { defaults });
    pulse.resource("/v1/pulse");
    inboxToastHook(pulse, {
      getSeen: () => ({}),
      setSeen: () => {},
      notify: () => {},
      now: () => T0,
    });
    expect(pulse.resources.map((r) => r.path)).toEqual(["/v1/pulse", "/v1/inbox"]);
  });

  test("posts once per load, and logs instead of throwing", () => {
    const client = new BoardClient(noNetwork, { defaults });
    const { state } = sharedState();
    const logged: string[] = [];
    let fail = false;
    const hook = inboxToastHook(client, {
      getSeen: () => {
        if (fail) throw new Error("boom");
        return state.value;
      },
      setSeen: (seen) => {
        state.value = seen;
      },
      notify: (toast) => state.toasts.push(toast),
      now: () => T0,
      log: (message) => logged.push(message),
    });
    const inbox = client.resources[0];
    if (!inbox) throw new Error("the hook registers the inbox");
    hook(); // nothing loaded yet
    inbox.data = { items: [] };
    inbox.loadedAt = new Date(T0);
    hook(); // first load
    inbox.data = { items: [item("human_review")] };
    hook(); // same load: nothing
    expect(state.toasts).toEqual([]);
    inbox.loadedAt = new Date(T0 + 1);
    hook();
    expect(state.toasts.map((t) => t.title)).toEqual(["DASH-41 is ready for your review"]);
    fail = true;
    inbox.loadedAt = new Date(T0 + 2);
    expect(() => hook()).not.toThrow();
    expect(logged).toEqual(["board: couldn't post inbox toasts: Error: boom"]);
  });
});
