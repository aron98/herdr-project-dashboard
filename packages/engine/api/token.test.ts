import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import {
  bearerToken,
  generateToken,
  loadOrCreateHumanToken,
  TokenFileError,
  tokensEqual,
} from "./token.ts";

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await removeDir(dir);
});

describe("loadOrCreateHumanToken", () => {
  test("creates the token file with mode 0600, and its folder", async () => {
    const path = join(dir, "config", "herdr-board", "token");
    const token = await loadOrCreateHumanToken(path);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).toBe(`${token}\n`);
    expect(await readdir(join(dir, "config", "herdr-board"))).toEqual(["token"]);
  });

  test("keeps an existing token", async () => {
    const path = join(dir, "token");
    const first = await loadOrCreateHumanToken(path);
    expect(await loadOrCreateHumanToken(path)).toBe(first);
  });

  test("tightens a token file others can read", async () => {
    const path = join(dir, "token");
    await writeFile(path, "abc\n");
    await chmod(path, 0o644);
    expect(await loadOrCreateHumanToken(path)).toBe("abc");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("refuses an empty token file instead of replacing it", async () => {
    const path = join(dir, "token");
    await writeFile(path, "\n", { mode: 0o600 });
    await expect(loadOrCreateHumanToken(path)).rejects.toBeInstanceOf(TokenFileError);
  });

  test("concurrent first starts agree on one token", async () => {
    const path = join(dir, "token");
    const tokens = await Promise.all(Array.from({ length: 8 }, () => loadOrCreateHumanToken(path)));
    expect(new Set(tokens).size).toBe(1);
    expect(await readFile(path, "utf8")).toBe(`${tokens[0]}\n`);
  });
});

test("generated tokens differ", () => {
  expect(generateToken()).not.toBe(generateToken());
});

test("tokensEqual", () => {
  expect(tokensEqual("abc", "abc")).toBe(true);
  expect(tokensEqual("abc", "abd")).toBe(false);
  expect(tokensEqual("ab", "abc")).toBe(false);
  expect(tokensEqual("", "abc")).toBe(false);
});

test("bearerToken", () => {
  const with_ = (h: string) =>
    bearerToken(new Request("http://x/", { headers: { Authorization: h } }));
  expect(with_("Bearer abc")).toBe("abc");
  expect(with_("bearer  abc ")).toBe("abc");
  expect(with_("Bearer a b")).toBeUndefined();
  expect(with_("Basic abc")).toBeUndefined();
  expect(bearerToken(new Request("http://x/"))).toBeUndefined();
});
