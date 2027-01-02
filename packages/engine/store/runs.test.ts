/** Run records and run tokens (§7.8, §13.2) in `runtime/runs.jsonl`. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, readFile, stat } from "node:fs/promises";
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
const HASH = createHash("sha256").update(TOKEN).digest("hex");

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
  // Only the token's SHA-256 is stored, never the token itself.
  const lines = (await readFile(path, "utf8")).trim().split("\n");
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    expect(line).not.toContain(TOKEN);
    expect(JSON.parse(line)).toMatchObject({ id: "r_1", token_sha256: HASH });
    expect(JSON.parse(line)).not.toHaveProperty("token");
  }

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
  expect(JSON.parse(last as string)).not.toHaveProperty("token_sha256");

  await store.close();
  store = await Store.open({ dataDir: dir, watch: false });
  expect(store.runOfToken(TOKEN)).toBeUndefined();
});

test("a run only the stop grace ended keeps its token's hash, refused until it goes on (§7.8)", async () => {
  const file = join(dir, "runtime/runs.jsonl");
  const last = async () =>
    JSON.parse((await readFile(file, "utf8")).trim().split("\n").at(-1) as string);
  await store.writeRun({ ...RUN, terminal: "t1", state: "working" }, { token: TOKEN });
  const ended_at = "2026-12-01T12:01:00.000Z";
  await store.updateRun("r_1", (r) => ({ ...r, state: "stopped", ended_at, rested: true }));
  expect(store.runOfToken(TOKEN)).toBeUndefined();
  await store.close();
  store = await Store.open({ dataDir: dir, watch: false });
  expect(store.runOfToken(TOKEN)).toBeUndefined();
  await store.updateRun("r_1", ({ rested: _, ...r }) => ({
    ...r,
    state: "working",
    ended_at: null,
  }));
  expect(store.runOfToken(TOKEN)?.id).toBe("r_1");

  // Cancelled after it stopped, it loses the token for good.
  await store.updateRun("r_1", (r) => ({ ...r, state: "stopped", ended_at, rested: true }));
  await store.updateRun("r_1", ({ rested: _, ...r }) => ({ ...r, state: "cancelled" }));
  expect(await last()).not.toHaveProperty("token_sha256");
  await store.updateRun("r_1", (r) => ({ ...r, state: "working", ended_at: null }));
  expect(store.runOfToken(TOKEN)).toBeUndefined();
});

test("a planning run's inbox item comes and goes in the change feed", async () => {
  const plan: Run = { ...RUN, kind: "plan", ticket: null, terminal: "t1", state: "working" };
  await store.writeRun(plan);
  const before = store.changes.cursor();
  const ended_at = "2026-12-01T12:01:00.000Z";
  await store.updateRun("r_1", (r) => ({ ...r, state: "stopped", ended_at, rested: true }));
  expect(store.changes.since(before).changes).toMatchObject([{ kind: "inbox" }]);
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

test("a plain token in a run's line is neither kept nor accepted; a hash that isn't one is ignored", async () => {
  await store.writeRun({ ...RUN, token: TOKEN } as Run);
  expect(store.runOfToken(TOKEN)).toBeUndefined();
  expect(await readFile(join(dir, "runtime/runs.jsonl"), "utf8")).not.toContain(TOKEN);

  const other = { ...RUN, id: "r_2", token: TOKEN, token_sha256: "not-a-hash" };
  await appendFile(join(dir, "runtime/runs.jsonl"), `${JSON.stringify(other)}\n`);
  await store.close();
  store = await Store.open({ dataDir: dir, watch: false });
  expect(store.runOfToken(TOKEN)).toBeUndefined();
  expect(store.runOfToken("not-a-hash")).toBeUndefined();
  expect(store.run("r_2")).not.toHaveProperty("token");
});
