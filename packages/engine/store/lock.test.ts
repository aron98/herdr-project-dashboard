import type { cc } from "bun:ffi";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { constants as os } from "node:os";
import { join } from "node:path";
import {
  acquireEngineLock,
  compileFlock,
  EngineLockError,
  EngineLockedError,
  errnoName,
} from "./lock.ts";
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

describe("lock errors", () => {
  /** A stand-in for `cc` whose `flock` always returns `errno`. */
  const failingWith = (errno: number) =>
    (() => ({ symbols: { board_flock: () => errno }, close() {} })) as unknown as typeof cc;

  test("a flock error other than 'held' names the errno", () => {
    const path = join(dir, "engine.lock");
    let error: unknown;
    try {
      acquireEngineLock(path, { compile: failingWith(os.errno.ENOLCK) });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(EngineLockError);
    expect((error as Error).message).toBe(
      `can't take the engine lock ${path}: flock failed (ENOLCK, errno ${os.errno.ENOLCK})`,
    );
  });

  test("'held' from the helper is an EngineLockedError", () => {
    const path = join(dir, "engine.lock");
    expect(() =>
      acquireEngineLock(path, { compile: failingWith(os.errno.EWOULDBLOCK ?? os.errno.EAGAIN) }),
    ).toThrow(EngineLockedError);
  });

  test("a helper that can't be built gives a readable error", () => {
    const path = join(dir, "engine.lock");
    const broken = (() => {
      throw new Error("tcc: undefined symbol 'flock'");
    }) as unknown as typeof cc;
    expect(() => acquireEngineLock(path, { compile: broken })).toThrow(
      new RegExp(
        `^can't take the engine lock .*engine\\.lock: the native flock helper couldn't be loaded on ${process.platform}-${process.arch} \\(tcc: undefined symbol 'flock'\\)$`,
      ),
    );
  });

  test("the helper's source is compiled from a temporary file it removes", () => {
    const flock = compileFlock(undefined, dir);
    expect(readdirSync(dir)).toEqual([]);
    // Still usable once its source is gone.
    expect(flock(-1, 8)).toBe(os.errno.EBADF);
  });

  test("errnoName", () => {
    expect(errnoName(os.errno.EACCES)).toBe(`EACCES, errno ${os.errno.EACCES}`);
    expect(errnoName(99999)).toBe("errno 99999");
  });
});
