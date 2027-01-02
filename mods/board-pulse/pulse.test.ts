import { describe, expect, test } from "bun:test";
import type { Pulse, PulseRow, UpdateHealth } from "@herdr-board/core";
import type { ClientState } from "../shared/board-client.js";
import {
  accountsAffects,
  BADGE_UNKNOWN,
  BOARD_MOD,
  badgeText,
  edgeSide,
  engineColour,
  engineNote,
  formatNextRun,
  INBOX_MOD,
  inboxOverlay,
  openAccountsCommand,
  openBoardCommand,
  rowView,
  rowViews,
  updateNote,
} from "./pulse.js";

const NOW = new Date(2026, 11, 1, 12, 0); // Tue 1 Dec 2026, local time

function row(overrides: Partial<PulseRow> = {}): PulseRow {
  return {
    project: "dash",
    progress: { done: 7, total: 12, percent: 58 },
    inbox: 3,
    running: 2,
    blocked: 1,
    next_run: null,
    state: "blocked",
    ...overrides,
  };
}

describe("rowView: the columns of §3.1", () => {
  test("dash: progress, ⚑, ●, ⛔ and the next run", () => {
    const next = new Date(2026, 11, 7, 6, 0); // Mon
    expect(rowView(row({ next_run: { schedule: "weekly", at: next.toISOString() } }), NOW)).toEqual(
      {
        project: "dash",
        state: "blocked",
        colour: "blocked",
        fill: 0.58,
        percent: "58%",
        inbox: "⚑ 3",
        running: "● 2",
        blocked: "⛔ 1",
        schedule: "⏲ Mon 06:00",
        paused: false,
        inboxCount: 3,
        runningCount: 2,
        blockedCount: 1,
      },
    );
  });

  test("gateway: idle, no ⛔, ✓ idle", () => {
    const view = rowView(
      row({
        project: "gateway",
        progress: { done: 10, total: 11, percent: 91 },
        inbox: 0,
        running: 0,
        blocked: 0,
        state: "idle",
      }),
      NOW,
    );
    expect(view).toMatchObject({
      inbox: "⚑ 0",
      running: "● 0",
      blocked: "",
      schedule: "✓ idle",
      colour: "idle",
    });
  });

  test("a project with nothing to count has no percentage", () => {
    const view = rowView(row({ progress: { done: 0, total: 0, percent: null } }), NOW);
    expect(view).toMatchObject({ fill: 0, percent: "–" });
  });

  test("row colours follow the most urgent state (§3.1)", () => {
    const colour = (state: PulseRow["state"]) => rowView(row({ state }), NOW).colour;
    expect(colour("blocked")).toBe("blocked");
    expect(colour("needs_you")).toBe("done");
    expect(colour("working")).toBe("working");
    expect(colour("idle")).toBe("idle");
  });

  test("rowViews keeps the engine's order and copes with no data", () => {
    const pulse: Pulse = { rows: [row({ project: "a" }), row({ project: "b" })], inbox: 6 };
    expect(rowViews(pulse, NOW).map((r) => r.project)).toEqual(["a", "b"]);
    expect(rowViews(undefined, NOW)).toEqual([]);
  });
});

test("formatNextRun: today, this week, later", () => {
  expect(formatNextRun(new Date(2026, 11, 1, 18, 5), NOW)).toBe("18:05");
  expect(formatNextRun(new Date(2026, 11, 2, 6, 0), NOW)).toBe("Wed 06:00");
  expect(formatNextRun(new Date(2026, 11, 7, 6, 0), NOW)).toBe("Mon 06:00");
  expect(formatNextRun(new Date(2026, 11, 8, 6, 0), NOW)).toBe("8 Dec 06:00");
  expect(formatNextRun(new Date(2027, 0, 12, 9, 30), NOW)).toBe("12 Jan 09:30");
});

test("badgeText: the open inbox items, cleared at none (§3.1)", () => {
  expect(badgeText({ rows: [], inbox: 8 }, "live")).toBe("8");
  expect(badgeText({ rows: [], inbox: 0 }, "live")).toBeNull();
  expect(badgeText(undefined, "starting")).toBeNull();
  expect(badgeText({ rows: [], inbox: 8 }, "disconnected")).toBe("8");
});

test("badgeText: no stale count while the engine can't be reached (§3.1)", () => {
  const pulse = { rows: [], inbox: 8 };
  expect(badgeText(pulse, "offline")).toBe(BADGE_UNKNOWN);
  expect(badgeText(pulse, "unauthorized")).toBe(BADGE_UNKNOWN);
  expect(badgeText(undefined, "unconfigured")).toBe(BADGE_UNKNOWN);
  expect(badgeText(pulse, "mismatched")).toBe(BADGE_UNKNOWN);
  expect(badgeText(pulse, "stopped")).toBeNull();
});

test("the Inbox row says when the mods or the engine are too old, and what to run (§4.6)", () => {
  const mismatched = (side: "mods_old" | "engine_old"): ClientState => ({
    status: "mismatched",
    transport: null,
    error: null,
    url: "http://127.0.0.1:7317",
    cursor: null,
    recentChanges: [],
    skew: { side, version: "0.14.0", contract: 2, min_contract: 2, mods_contract: 1 },
  });
  expect(engineNote(mismatched("mods_old"), true)).toBe(
    "Board mods too old for engine 0.14.0: run board mods install",
  );
  expect(engineNote(mismatched("engine_old"), true)).toBe(
    "Board engine 0.14.0 older than the mods: run board engine update",
  );
  expect(engineNote({ ...mismatched("mods_old"), skew: null }, true)).toMatch(/don't match/);
  expect(engineColour("mismatched")).toBe("blocked");
});

test("the Inbox row names the engine's update state (§4.6)", () => {
  const note = (update: Partial<UpdateHealth> | undefined) =>
    updateNote(
      {
        update: update && {
          channel: "stable",
          can_switch: true,
          state: "idle",
          available: null,
          previous: null,
          failed: [],
          last: null,
          ...update,
        },
      } as unknown as Parameters<typeof updateNote>[0],
      NOW,
    )?.text ?? null;
  const last = (result: "updated" | "rolled_back", hoursAgo: number) => ({
    result,
    from: "0.13.0",
    to: "0.14.0",
    at: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(),
    reason: null,
  });
  expect(updateNote(undefined, NOW)).toBeNull();
  expect(note(undefined)).toBeNull();
  expect(note({})).toBeNull();
  expect(note({ available: "0.14.0" })).toBe("Update 0.14.0 available");
  expect(note({ available: "0.14.0", state: "switching" })).toBe("Engine updating…");
  // An engine that can't switch never tried: old marks say nothing.
  const old = { can_switch: false, failed: ["0.14.0"] };
  expect(note({ ...old, available: "0.14.0" })).toBe("Update 0.14.0 available");
  expect(note({ ...old, last: last("rolled_back", 1) })).toBeNull();
  expect(note({ available: "0.14.0", state: "blocked" })).toBe(
    "Update 0.14.0 waits for workers' board",
  );
  expect(note({ available: "0.14.0", failed: ["0.14.0"] })).toBe("Update to 0.14.0 failed");
  expect(note({ available: "0.15.0", failed: ["0.14.0"] })).toBe("Update 0.15.0 available");
  expect(note({ failed: ["0.14.0"], last: last("rolled_back", 1) })).toBe(
    "Update to 0.14.0 failed",
  );
  expect(note({ last: last("updated", 23) })).toBe("Updated to 0.14.0");
  expect(note({ last: last("updated", 25) })).toBeNull();
});

test("edgeSide mirrors rows on the right edge (spike S5)", () => {
  expect(edgeSide({ edge: "right", vertical: true })).toBe("right");
  expect(edgeSide({ edge: "left", vertical: true })).toBe("left");
  expect(edgeSide({ edge: "top", vertical: false })).toBe("none");
  expect(edgeSide(null)).toBe("right");
});

test("the Accounts row opens the settings' Accounts page and follows marks and settings (§3.1)", () => {
  expect(openAccountsCommand()).toEqual({
    name: "tab.new",
    args: { mod: "board-settings", props: { page: "accounts" } },
  });
  const kinds = ["accounts", "settings", "ticket", "inbox"] as const;
  expect(kinds.filter((kind) => accountsAffects({ kind } as never))).toEqual([
    "accounts",
    "settings",
  ]);
});

test("clicks open the project's board, or the inbox", () => {
  expect(openBoardCommand("dash")).toEqual({
    name: "tab.new",
    args: { mod: BOARD_MOD, props: { project: "dash" } },
  });
  expect(inboxOverlay("dash")).toMatchObject({
    mod: INBOX_MOD,
    kind: "dialog",
    props: { project: "dash" },
  });
  expect(inboxOverlay(null).props).toEqual({});
});

test("the header says when the engine can't be reached (§12.4)", () => {
  const state = (status: ClientState["status"], url: string | null = null): ClientState => ({
    status,
    transport: null,
    error: null,
    url,
    cursor: null,
    recentChanges: [],
    skew: null,
  });
  expect(engineNote(state("live"), true)).toBeNull();
  expect(engineNote(state("starting"), false)).toMatch(/Connecting/);
  expect(engineNote(state("starting"), true)).toBeNull();
  expect(engineNote(state("disconnected"), true)).toMatch(/Reconnecting/);
  expect(engineNote(state("offline"), true)).toMatch(/unreachable/);
  // Where it looked, so an engine moved to another node (§4.5) shows at once.
  expect(engineNote(state("offline", "http://100.64.0.5:7317"), true)).toBe(
    "Board engine unreachable at 100.64.0.5:7317",
  );
  expect(engineNote(state("unauthorized"), true)).toMatch(/token/);
  expect(engineNote(state("unconfigured"), true)).toMatch(/not set up/);
  // Grey, but not the faintest grey: `dim` hid the dot in the open drawer.
  expect(engineColour("live")).toBe("muted");
  expect(engineColour("disconnected")).toBe("idle");
  expect(engineColour("offline")).toBe("blocked");
});

describe("the drawer's mod", () => {
  // main.js imports Herdr's modules, so it can't load under `bun test`; its
  // source must at least wire the shared toasts into the client it starts.
  test("posts the inbox toasts (§3.2), so they don't need an open inbox view", async () => {
    const main = await Bun.file(new URL("./main.js", import.meta.url)).text();
    expect(main).toMatch(/import \{[^}]*\bfollowInboxToasts\b[^}]*\} from "\.\/lib\/board-io\.js"/);
    expect(main).toContain("startBoardClient(this.client, cx, followInboxToasts(this.client))");
  });
});
