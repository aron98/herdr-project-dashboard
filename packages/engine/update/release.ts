/**
 * Verifying a release (spec §4.6 Trust, D104): `SHA256SUMS` signed by a
 * pinned key, its trusted comment naming the release, its lines
 * well-formed, and each asset's SHA-256. How the files are fetched is the
 * caller's (a folder for `bun run verify-release`, HTTPS for self-update),
 * so this module reads nothing itself.
 */
import { createHash } from "node:crypto";
import {
  MinisignFormatError,
  type MinisignPublicKey,
  type MinisignSignature,
  parseSignature,
  verifyMinisign,
} from "./minisign.ts";

/** The signed checksums file, and its signature. */
export const SUMS_NAME = "SHA256SUMS";
export const SIGNATURE_NAME = "SHA256SUMS.minisig";
/** `SHA256SUMS` and each signature are refused above this size (spec §4.6, Trust step 3). */
export const MAX_SUMS_BYTES = 64 * 1024;
/** An asset is refused above this size (spec §4.6, Trust step 3). */
export const MAX_ASSET_BYTES = 256 * 1024 * 1024;

/** During a key rotation, the old key's signature: `SHA256SUMS.<key id>.minisig`. */
export function rotationSignatureName(keyId: string): string {
  return `SHA256SUMS.${keyId}.minisig`;
}

/** Which check refused a release. */
export type ReleaseCheck =
  | "too_large"
  | "signature_format"
  | "unknown_key"
  | "signature"
  | "trusted_comment"
  | "version"
  | "sums"
  | "missing_asset"
  | "checksum"
  | "version_try";

/** A refused release: `check` names the step, the message says why. */
export class ReleaseError extends Error {
  override name = "ReleaseError";
  constructor(
    readonly check: ReleaseCheck,
    message: string,
  ) {
    super(message);
  }
}

/** A SemVer version as tags carry it after the `v` (`build.ts`'s `versionFromTag`). */
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
/** The release's UTC time, to the second (`2026-12-01T07:00:00Z`). */
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** The trusted comment the release workflow signs: `herdr-board v<version> <date>`. */
export function trustedComment(version: string, date: string): string {
  return `herdr-board v${version} ${date}`;
}

/**
 * The version and date a trusted comment names, or `undefined` unless it is
 * exactly `herdr-board v<version> <UTC time>` with a real date.
 */
export function parseTrustedComment(
  comment: string,
): { version: string; date: string } | undefined {
  const parts = comment.split(" ");
  if (parts.length !== 3) return undefined;
  const [name, tag = "", date = ""] = parts;
  if (name !== "herdr-board" || !tag.startsWith("v")) return undefined;
  const version = tag.slice(1);
  if (!VERSION.test(version) || !DATE.test(date)) return undefined;
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().replace(".000Z", "Z") !== date) {
    return undefined;
  }
  return { version, date };
}

/** A line of `SHA256SUMS`: 64 lowercase hex digits, two spaces, a plain file name. */
const SUM_LINE = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/;

/**
 * Parses `SHA256SUMS` (`sha256sum`'s format) into name → hex digest. Every
 * line must be well-formed and no name may appear twice (spec §4.6, Trust
 * step 2).
 */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  const all = text.split("\n");
  if (all.at(-1) === "") all.pop();
  if (all.length === 0) throw new ReleaseError("sums", `${SUMS_NAME} is empty`);
  for (const [index, line] of all.entries()) {
    const match = SUM_LINE.exec(line);
    const name = match?.[2];
    if (!match || name === undefined || name === "." || name === "..") {
      throw new ReleaseError("sums", `${SUMS_NAME} line ${index + 1} is not "<sha256>  <name>"`);
    }
    if (sums.has(name)) throw new ReleaseError("sums", `${SUMS_NAME} lists ${name} twice`);
    sums.set(name, match[1] ?? "");
  }
  return sums;
}

/** A release whose `SHA256SUMS` verified. */
export interface VerifiedRelease {
  /** The version the trusted comment names, without the `v`. */
  version: string;
  /** The release's UTC time from the trusted comment. */
  date: string;
  /** The pinned key that signed it. */
  keyId: string;
  /** The signature file it was verified from. */
  signatureName: string;
  /** Asset name → SHA-256 in hex. */
  sums: ReadonlyMap<string, string>;
}

export interface VerifyReleaseOptions {
  /** Reads a release file by name, or `undefined` when the release has none. */
  load: (name: string) => Promise<Uint8Array | undefined>;
  /** The pinned keys. Nothing a release says adds to them. */
  keys: readonly MinisignPublicKey[];
  /** The version expected, when the caller knows it (a tag); otherwise any. */
  version?: string;
  /** Asset names `SHA256SUMS` must list; others are ignored (D104). */
  require?: readonly string[];
}

async function loadSmall(
  load: VerifyReleaseOptions["load"],
  name: string,
): Promise<Uint8Array | undefined> {
  const bytes = await load(name);
  if (bytes && bytes.length > MAX_SUMS_BYTES) {
    throw new ReleaseError("too_large", `${name} is larger than ${MAX_SUMS_BYTES} bytes`);
  }
  return bytes;
}

function parseSignatureFile(name: string, bytes: Uint8Array): MinisignSignature {
  try {
    return parseSignature(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    const reason = error instanceof MinisignFormatError ? error.message : "it is not UTF-8";
    throw new ReleaseError("signature_format", `${name}: ${reason}`);
  }
}

/**
 * Picks the signature to check (spec §4.6, key rotation): `SHA256SUMS.minisig`
 * when a pinned key made it, else `SHA256SUMS.<key id>.minisig` for each
 * pinned key in turn. A signature by an unknown key is refused, never
 * skipped.
 */
async function pickSignature(
  options: VerifyReleaseOptions,
): Promise<{ name: string; signature: MinisignSignature; key: MinisignPublicKey }> {
  const primary = await loadSmall(options.load, SIGNATURE_NAME);
  if (!primary) throw new ReleaseError("signature", `the release has no ${SIGNATURE_NAME}`);
  const signature = parseSignatureFile(SIGNATURE_NAME, primary);
  const key = options.keys.find((k) => k.keyId === signature.keyId);
  if (key) return { name: SIGNATURE_NAME, signature, key };
  for (const pinned of options.keys) {
    const name = rotationSignatureName(pinned.keyId);
    const bytes = await loadSmall(options.load, name);
    if (!bytes) continue;
    const rotated = parseSignatureFile(name, bytes);
    if (rotated.keyId !== pinned.keyId) {
      throw new ReleaseError("signature", `${name} is signed by key ${rotated.keyId}`);
    }
    return { name, signature: rotated, key: pinned };
  }
  throw new ReleaseError(
    "unknown_key",
    `${SIGNATURE_NAME} is signed by key ${signature.keyId}, which this build doesn't pin ` +
      `(pinned: ${options.keys.map((k) => k.keyId).join(", ") || "none"}); update by hand`,
  );
}

/**
 * Verifies a release's `SHA256SUMS` (spec §4.6, Trust steps 1 and 2): the
 * signature by a pinned key with its trusted comment, the comment's form
 * (and version, when given), and the lines of `SHA256SUMS`. Throws a
 * {@link ReleaseError} naming the check that failed.
 */
export async function verifyRelease(options: VerifyReleaseOptions): Promise<VerifiedRelease> {
  const sumsBytes = await loadSmall(options.load, SUMS_NAME);
  if (!sumsBytes) throw new ReleaseError("sums", `the release has no ${SUMS_NAME}`);
  const { name, signature, key } = await pickSignature(options);
  if (!verifyMinisign(sumsBytes, signature, key)) {
    throw new ReleaseError(
      "signature",
      `${name} is not key ${key.keyId}'s signature of this ${SUMS_NAME}`,
    );
  }
  const named = parseTrustedComment(signature.trustedComment);
  if (!named) {
    throw new ReleaseError(
      "trusted_comment",
      `the trusted comment ${JSON.stringify(signature.trustedComment)} is not "herdr-board v<version> <UTC time>"`,
    );
  }
  if (options.version !== undefined && named.version !== options.version) {
    throw new ReleaseError(
      "version",
      `the signature is for v${named.version}, not v${options.version}`,
    );
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(sumsBytes);
  } catch {
    throw new ReleaseError("sums", `${SUMS_NAME} is not UTF-8`);
  }
  const sums = parseSums(text);
  for (const required of options.require ?? []) {
    if (!sums.has(required)) {
      throw new ReleaseError("missing_asset", `${SUMS_NAME} doesn't list ${required}`);
    }
  }
  return { ...named, keyId: key.keyId, signatureName: name, sums };
}

/** SHA-256 of a file, in lowercase hex. */
export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Checks a downloaded asset against the verified `SHA256SUMS` (spec §4.6,
 * Trust step 3): listed, under the size limit, and the same SHA-256.
 */
export function checkAsset(release: VerifiedRelease, name: string, data: Uint8Array): void {
  const expected = release.sums.get(name);
  if (expected === undefined) {
    throw new ReleaseError("missing_asset", `${SUMS_NAME} doesn't list ${name}`);
  }
  if (data.length > MAX_ASSET_BYTES) {
    throw new ReleaseError("too_large", `${name} is larger than ${MAX_ASSET_BYTES} bytes`);
  }
  const actual = sha256Hex(data);
  if (actual !== expected) {
    throw new ReleaseError("checksum", `${name}'s SHA-256 is ${actual}, not ${expected}`);
  }
}
