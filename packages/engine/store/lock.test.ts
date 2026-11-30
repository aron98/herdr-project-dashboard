import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireEngineLock, EngineLockedError } from "./lock.ts";
import { Store } from "./store.ts";
import { removeDir, spawnUntilLine, tempDir } from "./test-support.test-helpers.ts";

const HOLDER = join(import.meta.dir, "lock.test-helper.ts");

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await removeDir(dir);
});

describe("acquireEngineLock", () => {
  test("refuses a second lock on the same file and names the holder", () => {
    const path = join(dir, "engine.lock");
    const lock = acquireEngineLock(path);
    try {
      let error: unknown;
      try {
        acquireEngineLock(path);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(EngineLockedError);
      expect((error as EngineLockedError).holder?.pid).toBe(process.pid);
      expect((error as EngineLockedError).message).toContain(`pid ${process.pid}`);
    } finally {
      lock.release();
    }
  });

  test("can be taken again once released; release is idempotent", async () => {
    const path = join(dir, "engine.lock");
    const first = acquireEngineLock(path);
    first.release();
    first.release();
    const second = acquireEngineLock(path);
    expect(JSON.parse(await readFile(path, "utf8")).pid).toBe(process.pid);
    second.release();
  });
});

describe("a second engine on the same folder", () => {
  test("refuses to start while this one runs", async () => {
    const store = await Store.open({ dataDir: dir });
    try {
      const { child, line } = await spawnUntilLine(HOLDER, [dir]);
      expect(line).toBe("refused: EngineLockedError");
      expect(await child.exited).toBe(3);
    } finally {
      store.close();
    }
  });

  test("refuses while another process holds it, and starts once that process is killed", async () => {
    const { child, line } = await spawnUntilLine(HOLDER, [dir]);
    try {
      expect(line).toBe("locked");
      const refused = Store.open({ dataDir: dir });
      await expect(refused).rejects.toBeInstanceOf(EngineLockedError);
      await expect(refused).rejects.toThrow(`pid ${child.pid}`);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    // A killed engine leaves the file behind but not the lock.
    const store = await Store.open({ dataDir: dir });
    store.close();
  });

  test("can start after the first one closes", async () => {
    (await Store.open({ dataDir: dir })).close();
    (await Store.open({ dataDir: dir })).close();
  });
});
