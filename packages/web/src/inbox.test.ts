import { describe, expect, test } from "bun:test";
import {
  DISMISSIBLE_INBOX_KINDS,
  INBOX_KINDS,
  inboxSubject,
  TOAST_INBOX_KINDS,
} from "@herdr-board/core";
import { specInboxGlyphs } from "../../../test/docs/inbox-glyphs.test-helpers.ts";
import {
  age,
  agentLink,
  DISMISSIBLE_KINDS,
  dismissPath,
  GLYPHS,
  type InboxEntry,
  NewItems,
  NOTIFY_KINDS,
  noticeFor,
  openPath,
  subject,
  titleWithCount,
  tone,
  why,
} from "./inbox.ts";

function item(fields: Partial<InboxEntry> = {}): InboxEntry {
  return {
    id: "human_review:dash:DASH-41",
    kind: "human_review",
    project: "dash",
    ticket: "DASH-41",
    since: "2026-12-01T08:00:00.000Z",
    rank: 1,
    title: "Add the pulse",
    ...fields,
  };
}

describe("kinds", () => {
  test("match the core's: the same notifying and dismissible kinds as the mods", () => {
    expect([...NOTIFY_KINDS].sort()).toEqual([...TOAST_INBOX_KINDS].sort());
    expect([...DISMISSIBLE_KINDS].sort()).toEqual([...DISMISSIBLE_INBOX_KINDS].sort());
  });

  test("every kind has the glyph of the spec's table (§3.1)", async () => {
    expect(Object.keys(GLYPHS).sort()).toEqual([...INBOX_KINDS].sort());
    expect(await specInboxGlyphs()).toMatchObject(GLYPHS);
    expect(GLYPHS.human_review).toBe("◐");
    expect(GLYPHS.agent_blocked).toBe("⛔");
  });

  test("tones", () => {
    expect(tone("agent_blocked")).toBe("blocked");
    expect(tone("integration_failed")).toBe("blocked");
    expect(tone("human_review")).toBe("needs");
    expect(tone("auto_done")).toBe("info");
  });
});

describe("why and age", () => {
  test("the engine's reason wins over the kind's", () => {
    expect(why(item())).toBe("waits for your review");
    expect(why(item({ kind: "agent_stopped", reason: "node unreachable" }))).toBe(
      "node unreachable",
    );
  });

  test("ages are short", () => {
    const now = new Date("2026-12-01T08:00:00.000Z");
    expect(age("2026-12-01T07:59:30.000Z", now)).toBe("now");
    expect(age("2026-12-01T07:55:00.000Z", now)).toBe("5m");
    expect(age("2026-12-01T05:00:00.000Z", now)).toBe("3h");
    expect(age("2026-11-29T08:00:00.000Z", now)).toBe("2d");
    expect(age("2026-10-01T08:00:00.000Z", now)).toBe("8w");
    expect(age("not a date", now)).toBe("");
  });
});

describe("links", () => {
  test("Open goes to the ticket on the right tab", () => {
    expect(openPath(item())).toBe("/tickets/DASH-41?tab=review");
    expect(openPath(item({ kind: "agent_blocked", run: "r1" }))).toBe("/tickets/DASH-41?tab=runs");
    expect(openPath(item({ kind: "triage" }))).toBe("/tickets/DASH-41");
  });

  test("a failed sync opens its project's Issue sync (§3.1)", () => {
    expect(openPath(item({ kind: "sync_failed", ticket: null }))).toBe(
      "/projects/dash/settings#sync",
    );
  });

  test("a draft opens its page; a planning run its project's inbox", () => {
    expect(openPath(item({ kind: "draft", ticket: null, draft: "d1" }))).toBe("/drafts/d1");
    expect(openPath(item({ kind: "agent_blocked", ticket: null, run: "r9" }))).toBe(
      "/?project=dash",
    );
  });

  test("a chat run's item opens its chat (§9.3)", () => {
    const blocked = item({ kind: "agent_blocked", ticket: null, run: "r9", chat: "c_1" });
    expect(openPath(blocked)).toBe("/projects/dash/chat?id=c_1");
  });

  test("an update item opens the Settings page, which shows the engine's update state", () => {
    const update = item({ kind: "update_available", project: null, ticket: null });
    expect(openPath(update)).toBe("/settings");
  });

  test("Go to agent only for a blocked or resting agent that names its run", () => {
    expect(agentLink(item({ kind: "agent_blocked", run: "r1" }))).toBe("/runs/r1/agent");
    expect(agentLink(item({ kind: "agent_blocked" }))).toBeNull();
    expect(agentLink(item({ kind: "agent_stopped", run: "r1" }))).toBeNull();
    // Its agent rests and may have asked something (§7.8).
    expect(agentLink(item({ kind: "agent_stopped", run: "r1", rested: true }))).toBe(
      "/runs/r1/agent",
    );
  });

  test("dismiss path is escaped", () => {
    expect(dismissPath("auto_done:dash:DASH-1")).toBe(
      "/v1/inbox/auto_done%3Adash%3ADASH-1/dismiss",
    );
  });

  test("subjects", () => {
    expect(subject(item())).toBe("DASH-41");
    expect(subject(item({ ticket: null, draft: "d1", kind: "draft" }))).toBe("dash draft");
    expect(subject(item({ ticket: null, run: "r1", kind: "agent_stopped" }))).toBe("dash planning");
    expect(subject(item({ ticket: null, project: null, kind: "update_done" }))).toBe(
      "board-engine",
    );
    expect(subject(item({ ticket: null, project: null, kind: "accounts_exhausted" }))).toBe(
      "accounts",
    );
  });

  test("subjects are the core's (inboxSubject), for every shape of item", () => {
    for (const over of [
      {},
      { ticket: null, draft: "d1" },
      { ticket: null, run: "r1" },
      { ticket: null },
      { ticket: null, project: null },
      { ticket: null, project: null, kind: "accounts_exhausted" as const },
    ]) {
      expect(subject(item(over))).toBe(inboxSubject(item(over)));
    }
  });
});

describe("noticeFor", () => {
  test("a failed update names the engine and version, and says why (§4.6)", () => {
    const update = item({
      id: "update_failed:v0.14.0:checksum",
      kind: "update_failed",
      project: null,
      ticket: null,
      title: null,
      version: "0.14.0",
      reason: "v0.14.0 was refused (checksum)",
    });
    expect(noticeFor(update)).toEqual({
      id: "update_failed:v0.14.0:checksum",
      title: "board-engine: the update to v0.14.0 failed",
      body: "v0.14.0 was refused (checksum)",
      level: "warning",
      href: "/settings",
    });
    expect(noticeFor({ ...update, version: null }).title).toBe(
      "board-engine: an update check failed",
    );
    expect(agentLink(update)).toBeNull();
  });

  test("is worded as the mods' toasts (§3.2)", () => {
    expect(noticeFor(item())).toEqual({
      id: "human_review:dash:DASH-41",
      title: "DASH-41 is ready for your review",
      body: "Add the pulse",
      level: "info",
      href: "/tickets/DASH-41?tab=review",
    });
    expect(noticeFor(item({ kind: "agent_blocked", run: "r1" })).level).toBe("warning");
    expect(noticeFor(item({ kind: "agent_stopped", reason: "the run failed" })).title).toBe(
      "DASH-41: the run failed",
    );
    expect(noticeFor(item({ kind: "due", reason: "due tomorrow" })).title).toBe(
      "DASH-41: due tomorrow",
    );
  });
});

describe("NewItems", () => {
  test("the first load is the baseline; later loads announce new items of notifying kinds", () => {
    const tracker = new NewItems();
    const old = item({ id: "a" });
    expect(tracker.update([old])).toEqual([]);
    const review = item({ id: "b" });
    const triage = item({ id: "c", kind: "triage" });
    expect(tracker.update([old, review, triage])).toEqual([review]);
    expect(tracker.update([old, review, triage])).toEqual([]);
  });

  test("an item that goes and comes back isn't announced twice", () => {
    const tracker = new NewItems();
    tracker.update([]);
    const review = item({ id: "b" });
    expect(tracker.update([review])).toEqual([review]);
    expect(tracker.update([])).toEqual([]);
    expect(tracker.update([review])).toEqual([]);
  });
});

describe("titleWithCount", () => {
  test("puts the open count first (§3.4)", () => {
    expect(titleWithCount("Herdr Board", 3)).toBe("(3) Herdr Board");
    expect(titleWithCount("Herdr Board", 0)).toBe("Herdr Board");
    expect(titleWithCount("Herdr Board", null)).toBe("Herdr Board");
  });
});
