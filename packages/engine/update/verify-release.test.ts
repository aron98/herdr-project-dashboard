import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestKey, signMinisign } from "./minisign.test-helpers.ts";
import { ReleaseError, sha256Hex, trustedComment } from "./release.ts";
import { main, parseArgs, verifyFolder } from "./verify-release.ts";

const enc = new TextEncoder();
const key = makeTestKey();
const assets: Record<string, Uint8Array> = {
  "board-engine-linux-x64": enc.encode("engine"),
  "board-linux-x64": enc.encode("cli"),
};
let folder: string;

/** Writes a release into the folder, as the workflow builds it, signed by `signer`. */
async function writeRelease(signer = key, tag = "v0.13.0"): Promise<void> {
  const sums = Object.entries(assets)
    .map(([name, data]) => `${sha256Hex(data)}  ${name}\n`)
    .join("");
  for (const [name, data] of Object.entries(assets)) await writeFile(join(folder, name), data);
  await writeFile(join(folder, "SHA256SUMS"), sums);
  await writeFile(
    join(folder, "SHA256SUMS.minisig"),
    signMinisign(enc.encode(sums), signer, trustedComment(tag.slice(1), "2026-12-01T07:00:00Z")),
  );
}

async function check(...args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  // main() pins the real keys; the tests go through verifyFolder for the test key.
  const code = await main(
    args,
    (l) => out.push(l),
    (l) => err.push(l),
  );
  return { code, out, err };
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "verify-release-"));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe("verifyFolder", () => {
  test("verifies a release folder and each asset in it", async () => {
    await writeRelease();
    const result = await verifyFolder({ folder, tag: "v0.13.0", all: true, keys: [key.publicKey] });
    expect(result.release.version).toBe("0.13.0");
    expect(result.checked).toEqual(["board-engine-linux-x64", "board-linux-x64"]);
    expect(result.absent).toEqual([]);
  });

  test("checks only the assets downloaded, unless --all", async () => {
    await writeRelease();
    await rm(join(folder, "board-linux-x64"));
    const result = await verifyFolder({ folder, keys: [key.publicKey] });
    expect(result.checked).toEqual(["board-engine-linux-x64"]);
    expect(result.absent).toEqual(["board-linux-x64"]);
    await expect(verifyFolder({ folder, all: true, keys: [key.publicKey] })).rejects.toThrow(
      ReleaseError,
    );
  });

  test("refuses a changed binary", async () => {
    await writeRelease();
    await writeFile(join(folder, "board-engine-linux-x64"), "patched engine");
    await expect(verifyFolder({ folder, keys: [key.publicKey] })).rejects.toThrow(/SHA-256/);
  });

  test("refuses a changed SHA256SUMS", async () => {
    await writeRelease();
    await writeFile(
      join(folder, "SHA256SUMS"),
      `${sha256Hex(enc.encode("x"))}  board-engine-linux-x64\n`,
    );
    await expect(verifyFolder({ folder, keys: [key.publicKey] })).rejects.toThrow(/signature/);
  });

  test("refuses a signature made with another key", async () => {
    await writeRelease(makeTestKey());
    await expect(verifyFolder({ folder, keys: [key.publicKey] })).rejects.toThrow(/doesn't pin/);
  });

  test("refuses a release signed for another tag", async () => {
    await writeRelease(key, "v0.12.0");
    await expect(verifyFolder({ folder, tag: "v0.13.0", keys: [key.publicKey] })).rejects.toThrow(
      /not v0.13.0/,
    );
  });
});

describe("bun run verify-release", () => {
  test("refuses a release not signed by the pinned key, exit 1", async () => {
    await writeRelease();
    const { code, err } = await check(folder);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("Refused (unknown_key)");
    expect(err.join("\n")).toContain("A1D24FCCE303B245");
  });

  test("prints usage without a folder, exit 2", async () => {
    expect((await check()).code).toBe(2);
    expect((await check(folder, "--bogus")).code).toBe(2);
  });

  test("parses its options", () => {
    expect(parseArgs(["dist", "--tag", "v1.0.0", "--all"])).toEqual({
      folder: "dist",
      tag: "v1.0.0",
      all: true,
    });
  });
});
