/** The folder watcher (§5.6): batches of changed paths, and knowing when it watches. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeTempFiles } from "./atomic.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";
import { FolderWatcher } from "./watch.ts";

let dir: string;
let watcher: FolderWatcher | undefined;
let batches: string[][];
beforeEach(async () => {
  dir = await tempDir();
  batches = [];
});
afterEach(async () => {
  await watcher?.close();
  watcher = undefined;
  await removeDir(dir);
});

function start(): FolderWatcher {
  watcher = new FolderWatcher({
    dir,
    debounce: 10,
    onChange: (paths) => {
      batches.push(paths);
    },
  });
  return watcher;
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const until = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

test("once ready, an edit made at once is reported; the probe is neither reported nor left", async () => {
  const w = start();
  expect(await w.ready()).toBe(true);
  await writeFile(join(dir, "edited.md"), "x");
  await waitFor(() => batches.length > 0, "the edit");
  await Bun.sleep(50);
  expect(batches.flat()).toEqual([join(dir, "edited.md")]);
  expect(await readdir(dir)).toEqual(["edited.md"]);
  expect(await removeTempFiles(dir)).toEqual([]);
});

test("a closed watcher is never ready, and leaves no probe behind", async () => {
  const w = start();
  await w.close();
  expect(await w.ready(1_000)).toBe(false);
  expect(await readdir(dir)).toEqual([]);
});
