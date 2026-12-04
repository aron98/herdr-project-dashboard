import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { constants as os } from "node:os";
import { join } from "node:path";
import {
  acquireEngineLock,
  EngineLockError,
  EngineLockedError,
  errnoName,
  isEngineLocked,
  type Libc,
  libcCandidates,
  loadLibc,
  openLibc,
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

describe("isEngineLocked", () => {
  test("tells a held lock from a free or missing one, and leaves the holder record", async () => {
    const path = join(dir, "engine.lock");
    expect(isEngineLocked(path)).toBe(false);
    await writeFile(path, '{"pid":1,"host":"homelab","since":"x"}\n');
    expect(isEngineLocked(path)).toBe(false);
    expect(await readFile(path, "utf8")).toBe('{"pid":1,"host":"homelab","since":"x"}\n');
    const lock = acquireEngineLock(path);
    try {
      const record = await readFile(path, "utf8");
      expect(isEngineLocked(path)).toBe(true);
      expect(await readFile(path, "utf8")).toBe(record);
    } finally {
      lock.release();
    }
    expect(isEngineLocked(path)).toBe(false);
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
      await store.close();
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
    await store.close();
  });

  test("can start after the first one closes", async () => {
    await (await Store.open({ dataDir: dir })).close();
    await (await Store.open({ dataDir: dir })).close();
  });
});

describe("lock errors", () => {
  /** A C library whose `flock` always fails with `errno`. */
  const failingWith = (errno: number): Libc => ({ flock: () => -1, errno: () => errno });

  test("a flock error other than 'held' names the errno", () => {
    const path = join(dir, "engine.lock");
    let error: unknown;
    try {
      acquireEngineLock(path, { libc: failingWith(os.errno.ENOLCK) });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(EngineLockError);
    expect((error as Error).message).toBe(
      `can't take the engine lock ${path}: flock failed (ENOLCK, errno ${os.errno.ENOLCK})`,
    );
  });

  test("'held' is an EngineLockedError", () => {
    const path = join(dir, "engine.lock");
    expect(() =>
      acquireEngineLock(path, { libc: failingWith(os.errno.EWOULDBLOCK ?? os.errno.EAGAIN) }),
    ).toThrow(EngineLockedError);
  });

  test("tries glibc, then musl; macOS uses its system library", () => {
    expect(libcCandidates("linux")).toEqual([
      "libc.so.6",
      "libc.musl-x86_64.so.1",
      "libc.musl-aarch64.so.1",
    ]);
    expect(libcCandidates("darwin")).toEqual(["libSystem.B.dylib"]);
  });

  test("falls back to the next library that loads", () => {
    const tried: string[] = [];
    const lib = failingWith(0);
    const loaded = loadLibc("x.lock", ["a.so", "b.so", "c.so"], (name) => {
      tried.push(name);
      if (name !== "b.so") throw new Error("not found");
      return lib;
    });
    expect(loaded).toBe(lib);
    expect(tried).toEqual(["a.so", "b.so"]);
  });

  test("no loadable C library gives a readable error naming each one tried", () => {
    expect(() =>
      loadLibc("/data/runtime/engine.lock", ["libc.so.6", "libc.musl-x86_64.so.1"], (name) => {
        throw new Error(`can't open ${name}`);
      }),
    ).toThrow(
      `can't take the engine lock /data/runtime/engine.lock: no C library with flock could be ` +
        `loaded on ${process.platform}-${process.arch} (tried libc.so.6: can't open libc.so.6; ` +
        `libc.musl-x86_64.so.1: can't open libc.musl-x86_64.so.1)`,
    );
  });

  test("a library that doesn't exist fails to open", () => {
    expect(() => openLibc("libdoes-not-exist.so.9")).toThrow();
  });

  test("the real C library loads and reports errno", () => {
    const lib = loadLibc("x.lock");
    expect(lib.flock(-1, 8)).toBe(-1);
    expect(lib.errno()).toBe(os.errno.EBADF);
  });

  test("errnoName", () => {
    expect(errnoName(os.errno.EACCES)).toBe(`EACCES, errno ${os.errno.EACCES}`);
    expect(errnoName(99999)).toBe("errno 99999");
  });
});
