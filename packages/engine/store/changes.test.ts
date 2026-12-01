import { describe, expect, test } from "bun:test";
import { type Change, ChangeLog, InvalidCursorError } from "./changes.ts";

const ticket = (key: string) => ({ kind: "ticket", project: "dash", key }) as const;
const keyOf = (c: Change) => (c.kind === "ticket" ? c.key : c.kind);

describe("ChangeLog", () => {
  test("numbers changes and answers the ones after a cursor", () => {
    const log = new ChangeLog(10, () => new Date("2026-01-02T03:04:05Z"));
    const start = log.cursor();
    const first = log.record(ticket("DASH-1"));
    log.record(ticket("DASH-2"));
    expect(first).toEqual({ ...ticket("DASH-1"), seq: 1, at: "2026-01-02T03:04:05.000Z" });

    const all = log.since(start);
    expect(all.reset).toBe(false);
    expect(all.changes.map(keyOf)).toEqual(["DASH-1", "DASH-2"]);
    expect(all.cursor).toBe(log.cursor());

    expect(log.since(log.cursorAfter(first)).changes.map(keyOf)).toEqual(["DASH-2"]);
    expect(log.since(all.cursor)).toEqual({ cursor: all.cursor, changes: [], reset: false });
  });

  test("without a cursor, answers the current cursor and no changes", () => {
    const log = new ChangeLog();
    log.record(ticket("DASH-1"));
    expect(log.since(undefined)).toEqual({ cursor: log.cursor(), changes: [], reset: false });
  });

  test("a malformed cursor is an error", () => {
    const log = new ChangeLog();
    for (const bad of ["", "x", "abc.1", `${log.epoch}.`, `${log.epoch}.-1`, `${log.epoch}.01`]) {
      expect(() => log.since(bad)).toThrow(InvalidCursorError);
    }
  });

  test("a cursor from another start of the engine asks for a reset", () => {
    const old = new ChangeLog();
    const log = new ChangeLog();
    log.record(ticket("DASH-1"));
    expect(log.since(old.cursor())).toEqual({ cursor: log.cursor(), changes: [], reset: true });
  });

  test("a cursor ahead of the log asks for a reset", () => {
    const log = new ChangeLog();
    expect(log.since(`${log.epoch}.5`).reset).toBe(true);
  });

  test("a cursor older than the changes kept asks for a reset", () => {
    const log = new ChangeLog(2);
    const start = log.cursor();
    const one = log.record(ticket("DASH-1"));
    log.record(ticket("DASH-2"));
    log.record(ticket("DASH-3")); // DASH-1 is dropped
    expect(log.since(start).reset).toBe(true);
    const fromOne = log.since(log.cursorAfter(one));
    expect(fromOne.reset).toBe(false);
    expect(fromOne.changes.map(keyOf)).toEqual(["DASH-2", "DASH-3"]);
  });

  test("wait answers at once when there are changes", async () => {
    const log = new ChangeLog();
    const start = log.cursor();
    log.record(ticket("DASH-1"));
    const batch = await log.wait(start, { timeoutMs: 60_000 });
    expect(batch.changes).toHaveLength(1);
    expect(log.listenerCount).toBe(0);
  });

  test("wait wakes on the next change", async () => {
    const log = new ChangeLog();
    const waiting = log.wait(log.cursor(), { timeoutMs: 60_000 });
    expect(log.listenerCount).toBe(1);
    log.record(ticket("DASH-7"));
    const batch = await waiting;
    expect(batch.changes).toMatchObject([{ kind: "ticket", key: "DASH-7" }]);
    expect(log.listenerCount).toBe(0);
  });

  test("wait gives up after the timeout with no changes", async () => {
    const log = new ChangeLog();
    const cursor = log.cursor();
    const batch = await log.wait(cursor, { timeoutMs: 20 });
    expect(batch).toEqual({ cursor, changes: [], reset: false });
    expect(log.listenerCount).toBe(0);
  });

  test("wait stops when its signal aborts", async () => {
    const log = new ChangeLog();
    const abort = new AbortController();
    const waiting = log.wait(log.cursor(), { timeoutMs: 60_000, signal: abort.signal });
    abort.abort();
    expect((await waiting).changes).toEqual([]);
    expect(log.listenerCount).toBe(0);
  });

  test("a failing listener doesn't stop the others", () => {
    const log = new ChangeLog();
    const seen: string[] = [];
    const error = console.error;
    console.error = () => {};
    try {
      log.subscribe(() => {
        throw new Error("boom");
      });
      log.subscribe((c) => seen.push(c.kind === "ticket" ? c.key : c.kind));
      log.record(ticket("DASH-1"));
    } finally {
      console.error = error;
    }
    expect(seen).toEqual(["DASH-1"]);
  });
});
