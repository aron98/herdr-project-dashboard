import { describe, expect, test } from "bun:test";
import { makeTestKey, signMinisign, type TestKey } from "./minisign.test-helpers.ts";
import {
  checkAsset,
  MAX_SUMS_BYTES,
  parseSums,
  parseTrustedComment,
  ReleaseError,
  rotationSignatureName,
  sha256Hex,
  trustedComment,
  verifyRelease,
} from "./release.ts";

const enc = new TextEncoder();
const engine = enc.encode("the engine binary");
const cli = enc.encode("the board binary");

function sumsFor(files: Record<string, Uint8Array>): Uint8Array {
  return enc.encode(
    Object.entries(files)
      .map(([name, data]) => `${sha256Hex(data)}  ${name}\n`)
      .join(""),
  );
}

/** A release folder as the workflow writes it, signed by `key`. */
function release(
  key: TestKey,
  comment = trustedComment("1.2.3", "2026-12-01T07:00:00Z"),
): Map<string, Uint8Array> {
  const sums = sumsFor({ "board-engine-linux-x64": engine, "board-linux-x64": cli });
  return new Map([
    ["board-engine-linux-x64", engine],
    ["board-linux-x64", cli],
    ["SHA256SUMS", sums],
    ["SHA256SUMS.minisig", enc.encode(signMinisign(sums, key, comment))],
  ]);
}

function loader(files: Map<string, Uint8Array>) {
  return async (name: string) => files.get(name);
}

async function refusal(promise: Promise<unknown>): Promise<ReleaseError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ReleaseError) return error;
    throw error;
  }
  throw new Error("expected the release to be refused");
}

describe("verifyRelease", () => {
  const key = makeTestKey();

  test("accepts a release signed by a pinned key, and its assets", async () => {
    const files = release(key);
    const verified = await verifyRelease({
      load: loader(files),
      keys: [key.publicKey],
      version: "1.2.3",
      require: ["board-engine-linux-x64"],
    });
    expect(verified.version).toBe("1.2.3");
    expect(verified.date).toBe("2026-12-01T07:00:00Z");
    expect(verified.keyId).toBe(key.keyId);
    expect(verified.signatureName).toBe("SHA256SUMS.minisig");
    expect([...verified.sums.keys()]).toEqual(["board-engine-linux-x64", "board-linux-x64"]);
    expect(() => checkAsset(verified, "board-engine-linux-x64", engine)).not.toThrow();
    expect(() => checkAsset(verified, "board-linux-x64", cli)).not.toThrow();
  });

  test("refuses a changed binary", async () => {
    const verified = await verifyRelease({ load: loader(release(key)), keys: [key.publicKey] });
    const changed = enc.encode("the engine binary, patched");
    let error: unknown;
    try {
      checkAsset(verified, "board-engine-linux-x64", changed);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ReleaseError);
    expect((error as ReleaseError).check).toBe("checksum");
  });

  test("refuses an asset SHA256SUMS doesn't list", async () => {
    const verified = await verifyRelease({ load: loader(release(key)), keys: [key.publicKey] });
    expect(() => checkAsset(verified, "board-engine-darwin-arm64", engine)).toThrow(/doesn't list/);
  });

  test("refuses a changed SHA256SUMS", async () => {
    const files = release(key);
    const forged = sumsFor({
      "board-engine-linux-x64": enc.encode("a forged engine"),
      "board-linux-x64": cli,
    });
    files.set("SHA256SUMS", forged);
    const error = await refusal(verifyRelease({ load: loader(files), keys: [key.publicKey] }));
    expect(error.check).toBe("signature");
  });

  test("refuses a signature made with another key", async () => {
    const other = makeTestKey();
    const error = await refusal(
      verifyRelease({ load: loader(release(other)), keys: [key.publicKey] }),
    );
    expect(error.check).toBe("unknown_key");
    expect(error.message).toContain(other.keyId);
  });

  test("refuses another key's signature that claims a pinned key's id", async () => {
    const other = makeTestKey();
    const files = release(key);
    const sums = files.get("SHA256SUMS") ?? new Uint8Array();
    const comment = trustedComment("1.2.3", "2026-12-01T07:00:00Z");
    files.set(
      "SHA256SUMS.minisig",
      enc.encode(signMinisign(sums, other, comment, { idBytes: key.idBytes })),
    );
    const error = await refusal(verifyRelease({ load: loader(files), keys: [key.publicKey] }));
    expect(error.check).toBe("signature");
  });

  test("refuses a release without a signature, or without SHA256SUMS", async () => {
    const unsigned = release(key);
    unsigned.delete("SHA256SUMS.minisig");
    expect(
      (await refusal(verifyRelease({ load: loader(unsigned), keys: [key.publicKey] }))).check,
    ).toBe("signature");
    const noSums = release(key);
    noSums.delete("SHA256SUMS");
    expect(
      (await refusal(verifyRelease({ load: loader(noSums), keys: [key.publicKey] }))).check,
    ).toBe("sums");
  });

  test("refuses a trusted comment that doesn't name a release, or names another version", async () => {
    const wrong = release(key, "timestamp:1700000000 file:SHA256SUMS");
    expect(
      (await refusal(verifyRelease({ load: loader(wrong), keys: [key.publicKey] }))).check,
    ).toBe("trusted_comment");
    const older = release(key, trustedComment("1.2.2", "2026-11-01T07:00:00Z"));
    const error = await refusal(
      verifyRelease({ load: loader(older), keys: [key.publicKey], version: "1.2.3" }),
    );
    expect(error.check).toBe("version");
  });

  test("refuses a release that doesn't list an asset the caller needs", async () => {
    const error = await refusal(
      verifyRelease({
        load: loader(release(key)),
        keys: [key.publicKey],
        require: ["board-mods.tar.gz"],
      }),
    );
    expect(error.check).toBe("missing_asset");
  });

  test("refuses an oversized SHA256SUMS before checking it", async () => {
    const files = release(key);
    files.set("SHA256SUMS", new Uint8Array(MAX_SUMS_BYTES + 1));
    expect(
      (await refusal(verifyRelease({ load: loader(files), keys: [key.publicKey] }))).check,
    ).toBe("too_large");
  });

  test("refuses with no pinned keys at all", async () => {
    expect((await refusal(verifyRelease({ load: loader(release(key)), keys: [] }))).check).toBe(
      "unknown_key",
    );
  });

  describe("key rotation", () => {
    const oldKey = makeTestKey();
    const newKey = makeTestKey();
    const comment = trustedComment("2.0.0", "2027-01-01T07:00:00Z");

    function rotated(): Map<string, Uint8Array> {
      const files = release(newKey, comment);
      const sums = files.get("SHA256SUMS") ?? new Uint8Array();
      files.set(
        rotationSignatureName(oldKey.keyId),
        enc.encode(signMinisign(sums, oldKey, comment)),
      );
      return files;
    }

    test("an engine that pins only the old key verifies by the old key's signature", async () => {
      const verified = await verifyRelease({ load: loader(rotated()), keys: [oldKey.publicKey] });
      expect(verified.keyId).toBe(oldKey.keyId);
      expect(verified.signatureName).toBe(`SHA256SUMS.${oldKey.keyId}.minisig`);
    });

    test("an engine that pins both keys uses SHA256SUMS.minisig", async () => {
      const verified = await verifyRelease({
        load: loader(rotated()),
        keys: [oldKey.publicKey, newKey.publicKey],
      });
      expect(verified.keyId).toBe(newKey.keyId);
      expect(verified.signatureName).toBe("SHA256SUMS.minisig");
    });

    test("an engine that pins neither key refuses the release", async () => {
      const error = await refusal(
        verifyRelease({ load: loader(rotated()), keys: [makeTestKey().publicKey] }),
      );
      expect(error.check).toBe("unknown_key");
    });

    test("a bad signature by a pinned key isn't rescued by the rotation file", async () => {
      const files = rotated();
      files.set(
        "SHA256SUMS.minisig",
        enc.encode(signMinisign(enc.encode("something else"), newKey, comment)),
      );
      const error = await refusal(
        verifyRelease({ load: loader(files), keys: [oldKey.publicKey, newKey.publicKey] }),
      );
      expect(error.check).toBe("signature");
    });

    test("a rotation file signed by another key than its name says is refused", async () => {
      const files = rotated();
      const sums = files.get("SHA256SUMS") ?? new Uint8Array();
      files.set(
        rotationSignatureName(oldKey.keyId),
        enc.encode(signMinisign(sums, newKey, comment)),
      );
      const error = await refusal(verifyRelease({ load: loader(files), keys: [oldKey.publicKey] }));
      expect(error.check).toBe("signature");
    });
  });
});

describe("parseTrustedComment", () => {
  test("reads herdr-board v<version> <UTC time>", () => {
    expect(parseTrustedComment("herdr-board v0.13.0 2026-12-01T07:00:00Z")).toEqual({
      version: "0.13.0",
      date: "2026-12-01T07:00:00Z",
    });
    expect(parseTrustedComment("herdr-board v1.0.0-rc.1 2026-12-01T07:00:00Z")?.version).toBe(
      "1.0.0-rc.1",
    );
  });

  test.each([
    "herdr-board 0.13.0 2026-12-01T07:00:00Z",
    "herdr-board v0.13 2026-12-01T07:00:00Z",
    "herdr-board v0.13.0 2026-12-01",
    "herdr-board v0.13.0 2026-12-01T07:00:00.000Z",
    "herdr-board v0.13.0 2026-02-30T07:00:00Z",
    "herdr-board v0.13.0  2026-12-01T07:00:00Z",
    "herdr-board v0.13.0 2026-12-01T07:00:00Z extra",
    "other v0.13.0 2026-12-01T07:00:00Z",
  ])("refuses %p", (comment) => {
    expect(parseTrustedComment(comment)).toBeUndefined();
  });
});

describe("parseSums", () => {
  const hex = "a".repeat(64);

  test("reads sha256sum's lines", () => {
    expect(
      parseSums(`${hex}  board-engine-linux-x64\n${"b".repeat(64)}  board-mods.tar.gz\n`),
    ).toEqual(
      new Map([
        ["board-engine-linux-x64", hex],
        ["board-mods.tar.gz", "b".repeat(64)],
      ]),
    );
  });

  test.each([
    ["an empty file", ""],
    ["uppercase hex", `${"A".repeat(64)}  x\n`],
    ["a short digest", `${"a".repeat(63)}  x\n`],
    ["one space", `${hex} x\n`],
    ["binary mode", `${hex} *x\n`],
    ["a path", `${hex}  dir/x\n`],
    ["a parent folder", `${hex}  ..\n`],
    ["a blank line", `${hex}  x\n\n`],
    ["a carriage return", `${hex}  x\r\n`],
    ["a name twice", `${hex}  x\n${hex}  x\n`],
  ])("refuses %s", (_, text) => {
    expect(() => parseSums(text)).toThrow(ReleaseError);
  });
});
