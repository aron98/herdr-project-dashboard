import { describe, expect, test } from "bun:test";
import {
  DEFAULT_INBOX_WEIGHTS,
  DISMISSIBLE_INBOX_KINDS,
  INBOX_KINDS,
  InboxFileSchema,
  InboxItemSchema,
  InboxNoticeSchema,
  NOTICE_INBOX_KINDS,
  TOAST_INBOX_KINDS,
} from "./inbox.ts";

const item = {
  id: "human_review:DASH-42",
  kind: "human_review",
  project: "dash",
  ticket: "DASH-42",
  since: "2026-11-29T18:00:00Z",
  rank: 80,
};

describe("inbox", () => {
  test("every kind has a default weight (§11)", () => {
    expect(Object.keys(DEFAULT_INBOX_WEIGHTS).sort()).toEqual([...INBOX_KINDS].sort());
    expect(DISMISSIBLE_INBOX_KINDS).toEqual([
      "auto_done",
      "schedule_skipped",
      "state_removed",
      "sync_refused",
      "sync_unlinked",
      "update_available",
      "update_failed",
      "update_done",
    ]);
    expect(DEFAULT_INBOX_WEIGHTS.update_failed).toBe(30);
    expect(DEFAULT_INBOX_WEIGHTS.update_available).toBe(10);
    expect(DEFAULT_INBOX_WEIGHTS.update_done).toBe(1);
    expect(DEFAULT_INBOX_WEIGHTS.state_removed).toBe(70);
    expect(DEFAULT_INBOX_WEIGHTS.integration_failed).toBe(70);
  });

  test("accepts an item", () => {
    expect(InboxItemSchema.safeParse(item).success).toBe(true);
    expect(
      InboxItemSchema.safeParse({ ...item, kind: "agent_stopped", reason: "node unreachable" })
        .success,
    ).toBe(true);
  });

  test("a draft item names its draft and may have no ticket", () => {
    const draft = { ...item, kind: "draft", ticket: null };
    expect(InboxItemSchema.safeParse(draft).success).toBe(false);
    expect(InboxItemSchema.safeParse({ ...draft, draft: "2026-11-29-pulse" }).success).toBe(true);
  });

  test.each([
    ["kind", "mention"],
    ["ticket", null],
    ["since", "earlier"],
    ["extra", 1],
  ])("rejects %s = %j", (field, value) => {
    expect(InboxItemSchema.safeParse({ ...item, [field]: value }).success).toBe(false);
  });

  test("an item about a planning run names its run instead of a ticket", () => {
    const plan = { ...item, kind: "agent_blocked", ticket: null };
    expect(InboxItemSchema.safeParse(plan).success).toBe(false);
    expect(InboxItemSchema.safeParse({ ...plan, run: "run-7" }).success).toBe(true);
  });

  test("toasts only for the kinds of §3.2 (D32)", () => {
    expect([...TOAST_INBOX_KINDS].sort() as string[]).toEqual(
      [
        "accounts_exhausted",
        "agent_blocked",
        "agent_stopped",
        "due",
        "elevation",
        "human_review",
        "pr_blocked",
        "pr_closed",
        "review_exhausted",
        "sync_conflict",
        "update_failed",
      ].sort(),
    );
    for (const kind of TOAST_INBOX_KINDS) expect(INBOX_KINDS.includes(kind)).toBe(true);
  });

  const notice = {
    kind: "state_removed" as const,
    project: "dash",
    ticket: "DASH-42",
    status: "todo",
    reason: "state qa no longer exists",
    since: "2026-11-29T18:00:00Z",
  };

  test("notices", () => {
    expect(InboxNoticeSchema.parse(notice)).toEqual(notice);
    for (const kind of NOTICE_INBOX_KINDS) expect(INBOX_KINDS.includes(kind)).toBe(true);
    expect(InboxNoticeSchema.safeParse({ ...notice, kind: "human_review" }).success).toBe(false);
    expect(InboxNoticeSchema.safeParse({ ...notice, status: undefined }).success).toBe(false);
    expect(InboxNoticeSchema.safeParse({ ...notice, schedule: "weekly-deps" }).success).toBe(true);
    // schedule_skipped doesn't need the ticket's state.
    const skipped = { ...notice, kind: "schedule_skipped" as const, schedule: "weekly-deps" };
    const { status: _, ...withoutStatus } = skipped;
    expect(InboxNoticeSchema.safeParse(withoutStatus).success).toBe(true);
  });

  test("runtime/inbox.json: notices and dismissals", () => {
    const value = {
      notices: [notice],
      dismissed: [{ id: "auto_done:dash/DASH-1@2026-11-29T18:00:00Z", at: "2026-11-29T18:00:00Z" }],
    };
    expect(InboxFileSchema.parse(value)).toEqual(value);
    expect(InboxFileSchema.parse({ dismissed: [] })).toEqual({ dismissed: [] });
    expect(InboxFileSchema.safeParse({ dismissed: [{ id: "x" }] }).success).toBe(false);
  });
});
