/**
 * Tickets in states their workflow no longer has (§6.4): moved at start-up
 * and after a hand edit of `workflow.toml`, with `state_removed` notices; and
 * the change feed's `inbox` entry (§13.1).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Change, InboxFile } from "@herdr-board/core";
import { pruneStoredInbox } from "../views/inbox.ts";
import { git } from "./git.ts";
import { Store, type StoreOptions } from "./store.ts";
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

async function open(options: Partial<StoreOptions> = {}): Promise<Store> {
  store = await Store.open({
    dataDir: dir,
    commitInterval: 3_600_000,
    watchDebounce: 20,
    ...options,
  });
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

test("the inbox is pruned right after a hand edit moved tickets", async () => {
  let calls = 0;
  const s = await open({
    onRemapped: async (opened, at) => {
      calls++;
      await pruneStoredInbox(opened, at);
    },
  });
  // DASH-99's ticket doesn't exist; only a prune drops its notice.
  expect(s.inbox().notices?.some((n) => n.ticket === "DASH-99")).toBe(true);
  await writeFile(join(dir, "projects/dash/workflow.toml"), await readFile(SMALL_WORKFLOW, "utf8"));
  await waitFor(
    () => s.inbox().notices?.some((n) => n.ticket === "DASH-99") === false,
    "the prune",
  );
  expect(s.inbox().notices?.some((n) => n.ticket === "DASH-7")).toBe(true);
  expect((await inboxFile()).notices?.some((n) => n.ticket === "DASH-99")).toBe(false);
  expect(calls).toBe(1);
  // An edit that moves nothing doesn't call it.
  await writeFile(
    join(dir, "projects/dash/workflow.toml"),
    `${await readFile(SMALL_WORKFLOW, "utf8")}\n`,
  );
  await Bun.sleep(300);
  expect(calls).toBe(1);
});

test("moves that waited for an invalid inbox.json run once a hand fix is picked up", async () => {
  await cp(SMALL_WORKFLOW, join(dir, "projects/dash/workflow.toml"));
  const inboxPath = join(dir, "runtime/inbox.json");
  await writeFile(inboxPath, '{"dismissed": "no"}');
  let remapped: Date | undefined;
  const s = await open({
    now: () => AT,
    onRemapped: (_, at) => {
      remapped = at;
    },
  });
  expect(await s.remapRemovedStates(AT)).toEqual([]);
  expect(s.problemsWith("runtime/inbox.json").length).toBeGreaterThan(0);
  const changes: Change[] = [];
  s.changes.subscribe((change) => changes.push(change));

  // Still invalid: nothing happens.
  await writeFile(inboxPath, '{"dismissed": 1}');
  await Bun.sleep(200);
  expect(s.ticket("dash", "DASH-7")?.status).toBe("human_review");

  await writeFile(inboxPath, '{"notices": [], "dismissed": []}\n');
  await waitFor(() => remapped !== undefined, "the waiting moves");
  expect(remapped).toEqual(AT);
  expect(s.ticket("dash", "DASH-7")).toMatchObject({ status: "todo", updated: AT.toISOString() });
  expect(s.problemsWith("runtime/inbox.json")).toEqual([]);
  expect((await inboxFile()).notices?.map((n) => n.ticket)).toContain("DASH-7");
  expect(changes).toContainEqual(expect.objectContaining({ kind: "inbox" }));
  // Once valid, the engine's own writes don't read it again.
  expect(await s.reloadInbox()).toEqual([]);
});
