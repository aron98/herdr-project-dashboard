import { describe, expect, test } from "bun:test";
import {
  DEFAULT_INBOX_WEIGHTS,
  DISMISSIBLE_INBOX_KINDS,
  INBOX_KINDS,
  InboxDismissalsSchema,
  InboxItemSchema,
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
    expect(DISMISSIBLE_INBOX_KINDS).toEqual(["auto_done", "schedule_skipped", "state_removed"]);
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

  test("dismissals", () => {
    const value = { dismissed: [{ id: "auto_done:DASH-1", at: "2026-11-29T18:00:00Z" }] };
    expect(InboxDismissalsSchema.parse(value)).toEqual(value);
    expect(InboxDismissalsSchema.safeParse({ dismissed: [{ id: "x" }] }).success).toBe(false);
  });
});
