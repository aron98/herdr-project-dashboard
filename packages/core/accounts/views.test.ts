import { describe, expect, test } from "bun:test";
import type { AccountWait } from "../model/inbox.ts";
import {
  type AccountsView,
  type AccountView,
  accountRows,
  clearAccountPath,
  earliestReset,
  exhaustedReason,
  markedAccounts,
  poolOrderWith,
  poolOrderWithout,
  resetText,
  waitLines,
} from "./views.ts";

/** Friday 18 December 2026, 12:00, local time. */
const NOW = new Date(2026, 11, 18, 12, 0);
const local = (day: number, hour: number, month = 11) =>
  new Date(2026, month, day, hour, 0).toISOString();

function account(name: string, extra: Partial<AccountView> = {}): AccountView {
  return {
    name,
    provider: "anthropic",
    kind: "subscription",
    harness: "claude",
    family: "anthropic",
    models: null,
    limits: ["5h"],
    use_extra_usage: false,
    mark: null,
    running: [],
    ...extra,
  };
}

const mark = (until: string) => ({ until, reason: "session" as const, at: local(18, 11) });
const view = (...accounts: AccountView[]): AccountsView => ({ accounts, problem: null });

test("resetText: today, this week, later, and no weekday for the past", () => {
  expect(resetText(local(18, 15), NOW)).toBe("15:00");
  expect(resetText(local(21, 9), NOW)).toBe("Mon 09:00");
  expect(resetText(local(30, 9), NOW)).toBe("30 Dec 09:00");
  expect(resetText(local(17, 9), NOW)).toBe("17 Dec 09:00");
  expect(resetText("soon", NOW)).toBe("soon");
});

describe("the pulse's Accounts row (§3.1)", () => {
  test("lists the marked accounts in pool order; none hides it", () => {
    const pool = view(
      account("company", { mark: mark(local(18, 15)) }),
      account("api"),
      account("personal", { mark: mark(local(21, 9)) }),
    );
    expect(markedAccounts(pool, NOW).map((m) => m.text)).toEqual([
      "⏸ company 15:00",
      "⏸ personal Mon 09:00",
    ]);
    expect(markedAccounts(view(account("company")), NOW)).toEqual([]);
    expect(markedAccounts(null, NOW)).toEqual([]);
  });

  test("a mark whose time has passed since the answer came is gone", () => {
    const pool = view(account("company", { mark: mark(local(18, 15)) }));
    expect(markedAccounts(pool, new Date(local(18, 15)))).toEqual([]);
    expect(accountRows(pool, new Date(local(18, 15)))[0]?.mark).toBeNull();
  });
});

test("the Accounts page's rows: what it is, its runs, its mark and why", () => {
  const rows = accountRows(
    view(
      account("company", {
        running: ["r_2"],
        mark: { ...mark(local(18, 15)), reason: "weekly", run: "r_1", message: "Limit reached" },
      }),
      account("api", { kind: "api", harness: "opencode", running: ["r_3", "r_4"] }),
    ),
    NOW,
  );
  expect(rows).toEqual([
    {
      name: "company",
      about: "anthropic · subscription · claude · family anthropic",
      running: "1 run",
      mark: "out until 15:00: weekly limit, seen by run r_1",
      message: "Limit reached",
    },
    {
      name: "api",
      about: "anthropic · api · opencode · family anthropic",
      running: "2 runs",
      mark: null,
      message: null,
    },
  ]);
  expect(clearAccountPath("company")).toBe("/v1/accounts/company/clear");
});

test("what an accounts_exhausted item lists, and which run it can cancel", () => {
  const wait = (extra: Partial<AccountWait>): AccountWait => ({
    project: "dash",
    ticket: "DASH-1",
    title: "One",
    run_kind: "implement",
    run: null,
    handoff: false,
    until: local(18, 15),
    since: local(18, 11),
    ...extra,
  });
  const waiting = [
    wait({}),
    wait({ run_kind: "review", run: "r_1", handoff: true }),
    wait({ ticket: null, title: null, run_kind: "plan", run: "r_2", handoff: true }),
  ];
  const item = { until: local(18, 15), waiting };
  const lines = waitLines(item, NOW);
  expect(lines.map((l) => [l.subject, l.tab, l.text, l.cancel])).toEqual([
    ["DASH-1", "details", "implementation waits to start, until 15:00", null],
    ["DASH-1", "runs", "review waits for a hand-off, until 15:00", null],
    ["dash planning", "runs", "planning waits for a hand-off, until 15:00", "r_2"],
  ]);
  expect(new Set(lines.map((l) => l.id)).size).toBe(3);
  expect(earliestReset(item, NOW)).toBe("Earliest reset: 15:00");
  expect(exhaustedReason(item, NOW)).toBe("3 runs wait for an account until 15:00");
  expect([waitLines({}, NOW), earliestReset({}, NOW), exhaustedReason({}, NOW)]).toEqual([
    [],
    null,
    null,
  ]);
});

test("[pool] order follows accounts added and removed; one put back keeps its place", () => {
  expect(poolOrderWith(undefined, "a")).toEqual(["a"]);
  expect(poolOrderWith(["a"], "b")).toEqual(["a", "b"]);
  expect(poolOrderWithout(["a", "b", "c"], "b")).toEqual(["a", "c"]);
  expect(poolOrderWith(["a", "c"], "b", ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  expect(poolOrderWith(["a", "b"], "c", ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  expect(poolOrderWithout(["a"], "a")).toBeUndefined();
  expect(poolOrderWithout(undefined, "a")).toBeUndefined();
});
