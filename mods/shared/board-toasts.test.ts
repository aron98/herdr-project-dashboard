import { describe, expect, test } from "bun:test";
import { INBOX_KINDS, type InboxKind, TOAST_INBOX_KINDS } from "@herdr-board/core";
import {
  INBOX_MOD,
  type InboxEntry,
  newToasts,
  openAction,
  sameIds,
  subject,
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
        mod: INBOX_MOD,
        props: { ticket: "DASH-41", tab: "review" },
      },
    });
  });

  test("opens the inbox for an item without a ticket", () => {
    expect(openAction(item("agent_blocked", { ticket: null, run: "r1" }))).toEqual({
      name: "mod.open",
      args: { name: INBOX_MOD },
    });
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
    ]);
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

describe("newToasts", () => {
  const all = INBOX_KINDS.map((kind) => item(kind));

  test("only the kinds of §3.2 get a toast (D32)", () => {
    const { toast } = newToasts(all, [], false);
    expect(toast.map((i) => i.kind).sort()).toEqual([...TOAST_INBOX_KINDS].sort());
  });

  test("the first load only marks what is there as seen", () => {
    const first = newToasts(all, [], true);
    expect(first.toast).toEqual([]);
    expect(first.seen).toEqual(all.map((i) => i.id).sort());
    expect(newToasts(all, first.seen, false).toast).toEqual([]);
  });

  test("toasts a new item once", () => {
    const old = [item("due")];
    const seen = newToasts(old, [], true).seen;
    const fresh = item("human_review");
    const next = newToasts([...old, fresh], seen, false);
    expect(next.toast).toEqual([fresh]);
    expect(newToasts([...old, fresh], next.seen, false).toast).toEqual([]);
  });

  test("forgets items that are gone, so one that comes back is new again", () => {
    const it = item("agent_blocked");
    const seen = newToasts([it], [], true).seen;
    const gone = newToasts([], seen, false);
    expect(gone.seen).toEqual([]);
    expect(newToasts([it], gone.seen, false).toast).toEqual([it]);
  });
});

test("sameIds compares sorted id lists", () => {
  expect(sameIds([], [])).toBe(true);
  expect(sameIds(["a", "b"], ["a", "b"])).toBe(true);
  expect(sameIds(["a"], ["a", "b"])).toBe(false);
  expect(sameIds(["a", "c"], ["a", "b"])).toBe(false);
});
