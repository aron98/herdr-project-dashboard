import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { isTempFile, removeTempFiles, TEMP_SUFFIX, writeFileAtomic } from "./atomic.ts";
import { removeDir, spawnUntilLine, tempDir } from "./test-support.test-helpers.ts";

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await removeDir(dir);
});

describe("writeFileAtomic", () => {
  test("creates and replaces a file and leaves no temporary file", async () => {
    const path = join(dir, "DASH-1.md");
    await writeFileAtomic(path, "first");
    await writeFileAtomic(path, "second");
    expect(await readFile(path, "utf8")).toBe("second");
    expect(await readdir(dir)).toEqual(["DASH-1.md"]);
  });

  test("leaves nothing behind when the write fails", async () => {
    await expect(writeFileAtomic(join(dir, "missing", "x.md"), "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  test("killing the writer never leaves a half-written file", async () => {
    const path = join(dir, "ticket.md");
    const script = join(import.meta.dir, "atomic.test-helper.ts");
    for (let round = 0; round < 12; round++) {
      const { child, line } = await spawnUntilLine(script, [path]);
      expect(line).toBe("ready");
      await Bun.sleep(Math.floor(Math.random() * 40));
      child.kill("SIGKILL");
      await child.exited;

      const text = await readFile(path, "utf8");
      const newline = text.indexOf("\n");
      const body = text.slice(newline + 1);
      expect(body.length).toBe(Number(text.slice(0, newline)));
      expect(JSON.parse(body).version).toBeGreaterThanOrEqual(1);
    }
    // Whatever temporary files the kills left are found and removed.
    await removeTempFiles(dir);
    expect(await readdir(dir)).toEqual(["ticket.md"]);
  }, 30_000);
});

describe("removeTempFiles", () => {
  test("removes temporary files anywhere but .git, and nothing else", async () => {
    const nested = join(dir, "projects", "dash", "tickets");
    await mkdir(nested, { recursive: true });
    await mkdir(join(dir, ".git"), { recursive: true });
    const temp = `.DASH-1.md.abc${TEMP_SUFFIX}`;
    await writeFile(join(nested, temp), "half");
    await writeFile(join(nested, "DASH-1.md"), "whole");
    await writeFile(join(dir, ".git", temp), "not ours to touch");

    const removed = await removeTempFiles(dir);
    expect(removed).toEqual([join(nested, temp)]);
    expect(await readdir(nested)).toEqual(["DASH-1.md"]);
    expect(await readdir(join(dir, ".git"))).toEqual([temp]);
  });

  test("skips .git for a relative data folder, and in nested .git folders", async () => {
    const nested = join(dir, "projects", "dash");
    await mkdir(join(dir, ".git", "objects"), { recursive: true });
    await mkdir(join(nested, ".git"), { recursive: true });
    const temp = `.pack.abc${TEMP_SUFFIX}`;
    await writeFile(join(dir, ".git", "objects", temp), "git's");
    await writeFile(join(nested, ".git", temp), "git's");
    await writeFile(join(nested, temp), "ours");

    const removed = await removeTempFiles(relative(process.cwd(), dir));
    expect(removed).toEqual([join(nested, temp)]);
    expect(await readdir(join(dir, ".git", "objects"))).toEqual([temp]);
    expect(await readdir(join(nested, ".git"))).toEqual([temp]);
  });

  test("recognises only its own temporary names", () => {
    expect(isTempFile(`.a.md.1f${TEMP_SUFFIX}`)).toBe(true);
    expect(isTempFile(`a.md${TEMP_SUFFIX}`)).toBe(false);
    expect(isTempFile(".a.md.tmp")).toBe(false);
  });
});
