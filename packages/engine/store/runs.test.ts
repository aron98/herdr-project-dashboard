/** Run records and run tokens (§7.8, §13.2) in `runtime/runs.jsonl`. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Run } from "@herdr-board/core";
import { Store } from "./store.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const RUN: Run = {
  id: "r_1",
  kind: "implement",
  project: "dash",
  ticket: "DASH-1",
  profile: "implementer",
  node: "self",
  terminal: null,
  worktree: null,
  branch: null,
  state: "starting",
  started_at: "2026-12-01T12:00:00.000Z",
  ended_at: null,
};
const TOKEN = "run-token-0123456789abcdef";

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await tempDir();
  store = await Store.open({ dataDir: dir, watch: false });
});
afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

test("a run's token works while it is unfinished, also after a restart, and never shows in runs()", async () => {
  await store.writeRun(RUN, { token: TOKEN });
  const working = await store.updateRun("r_1", (r) => ({ ...r, terminal: "t1", state: "working" }));
  expect(store.runOfToken(TOKEN)?.id).toBe("r_1");
  expect(store.runOfToken("someone-else")).toBeUndefined();
  expect(store.runs()).toEqual([working]);
  expect(JSON.stringify(store.runs())).not.toContain(TOKEN);
  const path = join(dir, "runtime/runs.jsonl");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await readFile(path, "utf8")).trim().split("\n")).toHaveLength(2);

  await store.close();
  store = await Store.open({ dataDir: dir, watch: false });
  expect(store.runOfToken(TOKEN)).toEqual(working);
  expect(store.runs()).toEqual([working]);
});

test("a run that ends loses its token, in memory and in the file", async () => {
  await store.writeRun(RUN, { token: TOKEN });
  await store.updateRun("r_1", (r) => ({
    ...r,
    state: "failed",
    ended_at: "2026-12-01T12:01:00.000Z",
  }));
  expect(store.runOfToken(TOKEN)).toBeUndefined();
  const last = (await readFile(join(dir, "runtime/runs.jsonl"), "utf8")).trim().split("\n").at(-1);
  expect(last).not.toContain(TOKEN);

  await store.close();
  store = await Store.open({ dataDir: dir, watch: false });
  expect(store.runOfToken(TOKEN)).toBeUndefined();
});

test("a run change names its ticket in the change feed", async () => {
  const before = store.changes.cursor();
  await store.writeRun(RUN, { token: TOKEN });
  expect(store.changes.since(before).changes).toMatchObject([
    { kind: "ticket", project: "dash", key: "DASH-1" },
  ]);
});

test("updateRun refuses an unknown run and an invalid one", async () => {
  await expect(store.updateRun("r_9", (r) => r)).rejects.toThrow("no run r_9");
  await store.writeRun(RUN);
  await expect(store.updateRun("r_1", (r) => ({ ...r, state: "working" }))).rejects.toThrow(
    "a started run has a terminal",
  );
  expect(store.run("r_1")?.state).toBe("starting");
});
