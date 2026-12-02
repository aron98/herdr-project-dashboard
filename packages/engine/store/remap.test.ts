/**
 * Tickets in states their workflow no longer has (§6.4): moved at start-up
 * and after a hand edit of `workflow.toml`, with `state_removed` notices; and
 * the change feed's `inbox` entry (§13.1).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Change, InboxFile } from "@herdr-board/core";
import { git } from "./git.ts";
import { Store } from "./store.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const FIXTURE = join(import.meta.dir, "../../../test/fixtures/read-api");
/** A workflow with only `todo`, `doing` and `done`. */
const SMALL_WORKFLOW = join(FIXTURE, "projects/gateway/workflow.toml");
const AT = new Date("2026-12-01T12:00:00Z");

let dir: string;
let store: Store | undefined;
beforeEach(async () => {
  dir = await tempDir();
  await cp(FIXTURE, dir, { recursive: true });
});
afterEach(async () => {
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

async function open(): Promise<Store> {
  store = await Store.open({ dataDir: dir, commitInterval: 3_600_000, watchDebounce: 20 });
  return store;
}

async function inboxFile(): Promise<InboxFile> {
  return JSON.parse(await readFile(join(dir, "runtime/inbox.json"), "utf8")) as InboxFile;
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const until = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

test("remapRemovedStates moves tickets a workflow changed while stopped left behind", async () => {
  await cp(SMALL_WORKFLOW, join(dir, "projects/dash/workflow.toml"));
  const s = await open();
  expect(s.ticket("dash", "DASH-7")?.status).toBe("human_review");

  const moved = await s.remapRemovedStates(AT);
  expect(moved.map((m) => m.key).sort()).toEqual(
    ["DASH-10", "DASH-11", "DASH-2", "DASH-4", "DASH-5", "DASH-6", "DASH-7", "DASH-9"].sort(),
  );
  expect(s.ticket("dash", "DASH-7")).toMatchObject({ status: "todo", updated: AT.toISOString() });
  const raised = (await inboxFile()).notices?.filter((n) => n.since === AT.toISOString()) ?? [];
  expect(raised.map((n) => n.ticket).sort()).toEqual(moved.map((m) => m.key).sort());
  expect(raised.every((n) => n.kind === "state_removed" && n.status === "todo")).toBe(true);
  // Nothing is left to move.
  expect(await s.remapRemovedStates(AT)).toEqual([]);
  await s.commit();
  const message = await git(dir, ["log", "-1", "--format=%B"]);
  expect(message).toContain("DASH-7: system");
});

test("nothing moves while runtime/inbox.json is invalid", async () => {
  await cp(SMALL_WORKFLOW, join(dir, "projects/dash/workflow.toml"));
  await writeFile(join(dir, "runtime/inbox.json"), '{"dismissed": "no"}');
  const s = await open();
  expect(await s.remapRemovedStates(AT)).toEqual([]);
  expect(s.ticket("dash", "DASH-7")?.status).toBe("human_review");
  expect(await readFile(join(dir, "runtime/inbox.json"), "utf8")).toBe('{"dismissed": "no"}');
});

test("a hand edit of workflow.toml that removes states moves their tickets", async () => {
  const s = await open();
  const changes: Change[] = [];
  s.changes.subscribe((change) => changes.push(change));
  await writeFile(join(dir, "projects/dash/workflow.toml"), await readFile(SMALL_WORKFLOW, "utf8"));
  // The notices are written after the moves.
  await waitFor(
    () => s.inbox().notices?.some((n) => n.ticket === "DASH-7") === true,
    "the notices",
  );
  expect(s.ticket("dash", "DASH-7")?.status).toBe("todo");
  expect(s.ticket("dash", "DASH-4")?.status).toBe("todo");
  const notices = (await inboxFile()).notices ?? [];
  expect(notices.filter((n) => n.kind === "state_removed" && n.ticket === "DASH-7")).toHaveLength(
    1,
  );
  expect(changes).toContainEqual(expect.objectContaining({ kind: "project", project: "dash" }));
  expect(changes).toContainEqual(expect.objectContaining({ kind: "ticket", key: "DASH-7" }));
  expect(changes).toContainEqual(expect.objectContaining({ kind: "inbox" }));
  await s.commit();
  const message = await git(dir, ["log", "-1", "--format=%B"]);
  expect(message).toContain("projects/dash/workflow.toml: manual");
  expect(message).toContain("DASH-7: system");
});

test("every write of runtime/inbox.json goes to the change feed as an inbox change", async () => {
  const s = await open();
  const changes: Change[] = [];
  s.changes.subscribe((change) => changes.push(change));
  await s.updateInbox((current) => ({
    ...current,
    dismissed: [...current.dismissed, { id: "x", at: AT.toISOString() }],
  }));
  expect(changes.map((c) => c.kind)).toEqual(["inbox"]);
  // A change that writes nothing records nothing.
  await s.updateInbox(() => undefined);
  expect(changes).toHaveLength(1);
});
