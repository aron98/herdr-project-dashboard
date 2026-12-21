/**
 * Minisign's classic Ed25519 format (spec §4.6, D104), checked with Bun's
 * own crypto: no file or network I/O here, and no dependency.
 *
 * A public key is `untrusted comment: …` and one base64 line of
 * `"Ed" ‖ key id (8 bytes) ‖ Ed25519 public key (32 bytes)`. A signature is
 * four lines:
 *
 *     untrusted comment: …
 *     base64("ED" ‖ key id ‖ Ed25519 signature of BLAKE2b-512(file))
 *     trusted comment: …
 *     base64(Ed25519 signature of (the signature above ‖ trusted comment))
 *
 * Only the prehashed `ED` signature is accepted: it is what minisign writes
 * by default, and what D104 chose. The legacy `Ed` one (over the whole file)
 * and minisign 2's post-quantum algorithms are refused.
 */
import { createHash, createPublicKey, verify } from "node:crypto";

/** A pinned minisign public key. */
export interface MinisignPublicKey {
  /** The key id as minisign prints it: 16 uppercase hex digits (the 8 bytes read little-endian). */
  keyId: string;
  /** The Ed25519 public key, 32 bytes. */
  key: Uint8Array;
}

/** A parsed minisign signature, not yet checked. */
export interface MinisignSignature {
  keyId: string;
  /** The Ed25519 signature of BLAKE2b-512 of the signed file. */
  signature: Uint8Array;
  /** The trusted comment, without `trusted comment: ` and the line end. */
  trustedComment: string;
  /** The Ed25519 signature of `signature ‖ trustedComment`. */
  globalSignature: Uint8Array;
}

/** A malformed key or signature file. */
export class MinisignFormatError extends Error {
  override name = "MinisignFormatError";
}

const PUBLIC_KEY_ALGORITHM = "Ed";
const SIGNATURE_ALGORITHM = "ED";
const UNTRUSTED = "untrusted comment: ";
const TRUSTED = "trusted comment: ";

/** Strict base64 (with padding), as minisign writes it. */
function decodeBase64(line: string, what: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(line) || line.length % 4 !== 0) {
    throw new MinisignFormatError(`${what} is not base64`);
  }
  return new Uint8Array(Buffer.from(line, "base64"));
}

/** Minisign prints the 8 key id bytes as a little-endian 64-bit number in hex. */
export function formatKeyId(bytes: Uint8Array): string {
  return [...bytes]
    .reverse()
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

function ascii(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}

/** The file's lines, with one optional final line end; `\r\n` is accepted as well. */
function lines(text: string): string[] {
  const all = text.split(/\r?\n/);
  if (all.at(-1) === "") all.pop();
  return all;
}

/** Parses a minisign public key file (`minisign.pub`), or the bare base64 line. */
export function parsePublicKey(text: string): MinisignPublicKey {
  const all = lines(text);
  if (all.length === 2 && all[0]?.startsWith(UNTRUSTED)) all.shift();
  if (all.length !== 1) throw new MinisignFormatError("a public key is one base64 line");
  const bytes = decodeBase64(all[0] ?? "", "the public key");
  if (bytes.length !== 42) throw new MinisignFormatError("the public key is not 42 bytes");
  const algorithm = ascii(bytes.subarray(0, 2));
  if (algorithm !== PUBLIC_KEY_ALGORITHM) {
    throw new MinisignFormatError(
      `the public key's algorithm is ${JSON.stringify(algorithm)}, not Ed25519`,
    );
  }
  return { keyId: formatKeyId(bytes.subarray(2, 10)), key: bytes.slice(10) };
}

/** Parses a minisign signature file (`<file>.minisig`). */
export function parseSignature(text: string): MinisignSignature {
  const all = lines(text);
  if (all.length !== 4) throw new MinisignFormatError("a signature file has four lines");
  const [untrusted = "", sigLine = "", trusted = "", globalLine = ""] = all;
  if (!untrusted.startsWith(UNTRUSTED)) {
    throw new MinisignFormatError("the first line is not an untrusted comment");
  }
  if (!trusted.startsWith(TRUSTED)) {
    throw new MinisignFormatError("the third line is not a trusted comment");
  }
  const sig = decodeBase64(sigLine, "the signature");
  if (sig.length !== 74) throw new MinisignFormatError("the signature is not 74 bytes");
  const algorithm = ascii(sig.subarray(0, 2));
  if (algorithm !== SIGNATURE_ALGORITHM) {
    throw new MinisignFormatError(
      `the signature's algorithm is ${JSON.stringify(algorithm)}, not prehashed Ed25519 ("ED")`,
    );
  }
  const globalSignature = decodeBase64(globalLine, "the global signature");
  if (globalSignature.length !== 64) {
    throw new MinisignFormatError("the global signature is not 64 bytes");
  }
  return {
    keyId: formatKeyId(sig.subarray(2, 10)),
    signature: sig.slice(10),
    trustedComment: trusted.slice(TRUSTED.length),
    globalSignature,
  };
}

/** BLAKE2b-512 of a file: what a prehashed (`ED`) signature signs. */
export function blake2b512(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("blake2b512").update(data).digest());
}

function ed25519Verify(message: Uint8Array, signature: Uint8Array, key: Uint8Array): boolean {
  const publicKey = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key).toString("base64url") },
    format: "jwk",
  });
  return verify(null, message, publicKey, signature);
}

/**
 * Whether `signature` is `key`'s signature of `message`, trusted comment
 * included (minisign's signature and its global signature). A signature by
 * another key is `false`.
 */
export function verifyMinisign(
  message: Uint8Array,
  signature: MinisignSignature,
  key: MinisignPublicKey,
): boolean {
  if (signature.keyId !== key.keyId) return false;
  if (!ed25519Verify(blake2b512(message), signature.signature, key.key)) return false;
  const comment = new TextEncoder().encode(signature.trustedComment);
  const signed = new Uint8Array(signature.signature.length + comment.length);
  signed.set(signature.signature);
  signed.set(comment, signature.signature.length);
  return ed25519Verify(signed, signature.globalSignature, key.key);
}
