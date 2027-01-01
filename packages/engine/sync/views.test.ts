/** What the views read of the issue sync (§3.1): a card's issue, and an item that waits for Accept. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Board, Card } from "@herdr-board/core";
import type { InboxEntry } from "../views/inbox.ts";
import { OUTSIDER, SyncHarness } from "./harness.test-helpers.ts";

let h: SyncHarness;
beforeEach(async () => {
  h = await SyncHarness.create();
});
afterEach(() => h.close());

async function card(key: string): Promise<Card> {
  const board = await h.ok<Board>("GET", "/v1/projects/dash/board");
  const found = board.lanes
    .flatMap((l) => Object.values(l.cells).flat())
    .find((c) => c.key === key);
  if (!found) throw new Error(`no card ${key}`);
  return found;
}

const entries = async () => (await h.ok<{ items: InboxEntry[] }>("GET", "/v1/inbox")).items;

test("a card has its issue while the project is linked, marked while a field waits", async () => {
  await h.setUp({ "DASH-1": [{ type: "task", title: "First", status: "todo" }] });
  expect((await card("DASH-1")).issue).toBeNull();
  await h.link();
  const { number } = h.issue("DASH-1");
  const issue = { number, url: `https://github.com/octo/dash/issues/${number}`, conflict: false };
  expect((await card("DASH-1")).issue).toEqual(issue);

  h.edit("DASH-1", { title: "GitHub's" });
  await h.patch("DASH-1", { title: "Board's" });
  await h.pass();
  expect((await card("DASH-1")).issue).toEqual({ ...issue, conflict: true });
  await h.ok("POST", "/v1/tickets/DASH-1/sync/resolve", { field: "title", take: "board" });
  expect((await card("DASH-1")).issue).toEqual(issue);

  await h.ok("POST", "/v1/projects/dash/sync/unlink");
  expect((await card("DASH-1")).issue).toBeNull();
});

test("an item says that its ticket waits for Accept, until the person accepts it", async () => {
  await h.setUp({ "DASH-1": [{ type: "task", title: "Mine", status: "triage" }] });
  const { number } = h.opened({ title: "Outside request", body: "Please.", author: OUTSIDER });
  await h.link();
  const key = h.ticketOf(number)?.key as string;
  const of = async (ticket: string) =>
    (await entries()).find((i) => i.kind === "triage" && i.ticket === ticket);
  expect((await of(key))?.awaits_acceptance).toBe(true);
  expect(await of("DASH-1")).toBeDefined();
  expect(await of("DASH-1")).not.toHaveProperty("awaits_acceptance");
  await h.ok("POST", `/v1/tickets/${key}/accept`);
  expect((await entries()).some((i) => i.ticket === key && i.awaits_acceptance)).toBe(false);
});

test("a link is never said to be in sync before its first import and export are done", async () => {
  await h.setUp({ "DASH-1": [{ type: "task", title: "First", status: "todo" }] });
  const states: string[] = [];
  // As a view does: it asks on every change the feed names.
  h.store.changes.subscribe(() => {
    const { linked, state, tickets } = h.sync.status("dash");
    if (linked && tickets === 0) states.push(state);
  });
  await h.link();
  expect(states.length).toBeGreaterThan(0);
  expect(new Set(states)).toEqual(new Set(["linking"]));
  expect((await h.status()).state).toBe("idle");
});
