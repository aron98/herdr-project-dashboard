import { describe, expect, test } from "bun:test";
import { makeTestKey, signMinisign } from "./minisign.test-helpers.ts";
import {
  blake2b512,
  formatKeyId,
  MinisignFormatError,
  parsePublicKey,
  parseSignature,
  verifyMinisign,
} from "./minisign.ts";

const message = new TextEncoder().encode("abc  board-engine-linux-x64\n");

describe("parsePublicKey", () => {
  test("reads minisign's public key file and prints the key id as minisign does", () => {
    const key = parsePublicKey(
      "untrusted comment: minisign public key A1D24FCCE303B245\n" +
        "RWRFsgPjzE/SoXp0LBm8I4w7ptwrfk0wqe/mHEyakItY54pO0uk1Jjkd\n",
    );
    expect(key.keyId).toBe("A1D24FCCE303B245");
    expect(key.key.length).toBe(32);
  });

  test("accepts the bare base64 line", () => {
    expect(parsePublicKey("RWRFsgPjzE/SoXp0LBm8I4w7ptwrfk0wqe/mHEyakItY54pO0uk1Jjkd").keyId).toBe(
      "A1D24FCCE303B245",
    );
  });

  test("refuses another algorithm, a wrong length and junk", () => {
    const other = Buffer.concat([Buffer.from("PQ"), Buffer.alloc(40)]).toString("base64");
    expect(() => parsePublicKey(other)).toThrow(MinisignFormatError);
    expect(() => parsePublicKey(Buffer.from("Ed1234").toString("base64"))).toThrow(
      MinisignFormatError,
    );
    expect(() => parsePublicKey("not base64!")).toThrow(MinisignFormatError);
    expect(() => parsePublicKey("a\nb\nc")).toThrow(MinisignFormatError);
  });
});

describe("formatKeyId", () => {
  test("is the 8 bytes read little-endian, in uppercase hex", () => {
    expect(formatKeyId(new Uint8Array([0x45, 0xb2, 0x03, 0xe3, 0xcc, 0x4f, 0xd2, 0xa1]))).toBe(
      "A1D24FCCE303B245",
    );
  });
});

describe("blake2b512", () => {
  test("is BLAKE2b-512 (RFC 7693's test vector)", () => {
    expect(Buffer.from(blake2b512(new TextEncoder().encode("abc"))).toString("hex")).toBe(
      "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d1" +
        "7d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
    );
  });
});

describe("verifyMinisign", () => {
  const key = makeTestKey();

  test("accepts the key's prehashed signature with its trusted comment", () => {
    const sig = parseSignature(
      signMinisign(message, key, "herdr-board v1.2.3 2026-12-01T07:00:00Z"),
    );
    expect(sig.keyId).toBe(key.keyId);
    expect(sig.trustedComment).toBe("herdr-board v1.2.3 2026-12-01T07:00:00Z");
    expect(verifyMinisign(message, sig, key.publicKey)).toBe(true);
  });

  test("refuses a changed message", () => {
    const sig = parseSignature(signMinisign(message, key, "c"));
    const changed = new Uint8Array(message);
    changed[0] = (changed[0] ?? 0) ^ 1;
    expect(verifyMinisign(changed, sig, key.publicKey)).toBe(false);
  });

  test("refuses a changed trusted comment", () => {
    const text = signMinisign(message, key, "herdr-board v1.2.3 2026-12-01T07:00:00Z");
    const sig = parseSignature(text.replace("v1.2.3", "v9.2.3"));
    expect(verifyMinisign(message, sig, key.publicKey)).toBe(false);
  });

  test("refuses another key's signature, even one that names this key's id", () => {
    const other = makeTestKey();
    expect(
      verifyMinisign(message, parseSignature(signMinisign(message, other, "c")), key.publicKey),
    ).toBe(false);
    const forged = parseSignature(signMinisign(message, other, "c", { idBytes: key.idBytes }));
    expect(forged.keyId).toBe(key.keyId);
    expect(verifyMinisign(message, forged, key.publicKey)).toBe(false);
  });

  test("refuses the legacy Ed algorithm and others", () => {
    expect(() => parseSignature(signMinisign(message, key, "c", { algorithm: "Ed" }))).toThrow(
      /not prehashed Ed25519/,
    );
  });

  test("refuses malformed signature files", () => {
    const good = signMinisign(message, key, "c").split("\n");
    expect(() => parseSignature(good.slice(0, 3).join("\n"))).toThrow(MinisignFormatError);
    expect(() => parseSignature(["x", ...good.slice(1)].join("\n"))).toThrow(/untrusted comment/);
    const noTrusted = [...good];
    noTrusted[2] = "comment: c";
    expect(() => parseSignature(noTrusted.join("\n"))).toThrow(/trusted comment/);
    const shortGlobal = [...good];
    shortGlobal[3] = Buffer.alloc(10).toString("base64");
    expect(() => parseSignature(shortGlobal.join("\n"))).toThrow(/global signature/);
  });
});
