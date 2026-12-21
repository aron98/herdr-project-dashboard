/**
 * The verifier against signatures made by the real minisign CLI (0.11, as
 * the release workflow installs it), not by `minisign.test-helpers.ts`. The
 * fixture's key is a throwaway test key; see fixtures/minisign-cli/README.md.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PINNED_KEYS } from "./keys.ts";
import { parsePublicKey, parseSignature, verifyMinisign } from "./minisign.ts";
import { ReleaseError } from "./release.ts";
import { verifyFolder } from "./verify-release.ts";

const fixture = join(import.meta.dir, "fixtures", "minisign-cli");
/** TEST-ONLY.key's password. A throwaway test key; the tests only verify with its public key. */
const TEST_KEY_PASSWORD = "test-only-password";
const testKey = parsePublicKey(readFileSync(join(fixture, "TEST-ONLY.pub"), "utf8"));
const sums = new Uint8Array(readFileSync(join(fixture, "SHA256SUMS")));
const sigText = readFileSync(join(fixture, "SHA256SUMS.minisig"), "utf8");

async function refusal(promise: Promise<unknown>): Promise<ReleaseError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ReleaseError);
    return error as ReleaseError;
  }
  throw new Error("verification passed");
}

describe("signatures made by the minisign CLI", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "minisign-cli-"));
    await cp(fixture, folder, { recursive: true });
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  test("the fixture's key is a classic Ed25519 test key, never a pinned one", () => {
    expect(testKey.keyId).toBe("A5E3BDBC4E3F850B");
    expect(PINNED_KEYS.map((k) => k.keyId)).not.toContain(testKey.keyId);
    expect(readFileSync(join(fixture, "TEST-ONLY.key"), "utf8")).toStartWith(
      "untrusted comment: minisign encrypted secret key\n",
    );
    expect(readFileSync(join(fixture, "README.md"), "utf8")).toContain(`\`${TEST_KEY_PASSWORD}\``);
  });

  test("reads minisign's prehashed signature and its trusted comment", () => {
    const signature = parseSignature(sigText);
    expect(signature.keyId).toBe(testKey.keyId);
    expect(signature.trustedComment).toBe("herdr-board v0.13.0 2026-12-21T10:00:00Z");
    expect(verifyMinisign(sums, signature, testKey)).toBe(true);
  });

  test("verifies the release folder with the test key", async () => {
    const result = await verifyFolder({ folder, tag: "v0.13.0", all: true, keys: [testKey] });
    expect(result.release).toMatchObject({
      version: "0.13.0",
      date: "2026-12-21T10:00:00Z",
      keyId: testKey.keyId,
      signatureName: "SHA256SUMS.minisig",
    });
    expect(result.checked).toEqual(["board-engine-linux-x64", "board-linux-x64"]);
  });

  test("refuses it with the pinned keys: the test key is unknown", async () => {
    expect((await refusal(verifyFolder({ folder }))).check).toBe("unknown_key");
  });

  test("refuses a changed SHA256SUMS", async () => {
    const changed = Buffer.from(sums);
    changed[0] = changed[0] === 0x30 ? 0x31 : 0x30;
    await writeFile(join(folder, "SHA256SUMS"), changed);
    expect((await refusal(verifyFolder({ folder, keys: [testKey] }))).check).toBe("signature");
  });

  test("refuses a changed trusted comment", async () => {
    await writeFile(
      join(folder, "SHA256SUMS.minisig"),
      sigText.replace("v0.13.0 2026-12-21T10:00:00Z", "v0.13.0 2026-12-22T10:00:00Z"),
    );
    expect((await refusal(verifyFolder({ folder, keys: [testKey] }))).check).toBe("signature");
  });

  test("refuses a changed signature", async () => {
    const lines = sigText.split("\n");
    const raw = Buffer.from(lines[1] ?? "", "base64");
    raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 1;
    lines[1] = raw.toString("base64");
    await writeFile(join(folder, "SHA256SUMS.minisig"), lines.join("\n"));
    expect((await refusal(verifyFolder({ folder, keys: [testKey] }))).check).toBe("signature");
  });

  test("refuses a changed asset", async () => {
    const path = join(folder, "board-linux-x64");
    await writeFile(path, `${await readFile(path, "utf8")}changed\n`);
    expect((await refusal(verifyFolder({ folder, keys: [testKey] }))).check).toBe("checksum");
  });

  test("refuses another tag", async () => {
    expect((await refusal(verifyFolder({ folder, tag: "v0.13.1", keys: [testKey] }))).check).toBe(
      "version",
    );
  });
});
