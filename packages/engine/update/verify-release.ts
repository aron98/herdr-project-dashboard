/**
 * Verifies a release downloaded by hand, with the keys this checkout pins
 * (spec §4.6 Trust, docs/release-signing.md). The release workflow runs it
 * too, before it publishes.
 *
 *   bun run verify-release <folder> [--tag v0.13.0] [--all]
 *
 * The folder holds `SHA256SUMS`, `SHA256SUMS.minisig` (and, during a key
 * rotation, `SHA256SUMS.<key id>.minisig`) and any of the release's assets.
 * Each asset `SHA256SUMS` lists that is in the folder must match; with
 * `--all`, every one it lists must be there. Exits 0 only when everything
 * checked holds.
 */
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PINNED_KEYS } from "./keys.ts";
import type { MinisignPublicKey } from "./minisign.ts";
import {
  checkAsset,
  MAX_ASSET_BYTES,
  ReleaseError,
  type VerifiedRelease,
  verifyRelease,
} from "./release.ts";

export interface VerifyFolderOptions {
  folder: string;
  /** The release tag expected (`v0.13.0`), if any. */
  tag?: string;
  /** Require every asset `SHA256SUMS` lists to be in the folder. */
  all?: boolean;
  keys?: readonly MinisignPublicKey[];
}

export interface VerifyFolderResult {
  release: VerifiedRelease;
  /** The assets checked, in `SHA256SUMS` order. */
  checked: string[];
  /** The assets `SHA256SUMS` lists that the folder doesn't have. */
  absent: string[];
}

async function readRegular(path: string, limit: number): Promise<Uint8Array | undefined> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isFile()) throw new ReleaseError("missing_asset", `${path} is not a regular file`);
  if (info.size > limit)
    throw new ReleaseError("too_large", `${path} is larger than ${limit} bytes`);
  return new Uint8Array(await readFile(path));
}

/** Verifies the release files in a folder; throws a {@link ReleaseError} when one fails. */
export async function verifyFolder(options: VerifyFolderOptions): Promise<VerifyFolderResult> {
  const folder = resolve(options.folder);
  let version: string | undefined;
  if (options.tag !== undefined) {
    if (!options.tag.startsWith("v")) throw new Error(`not a release tag: ${options.tag}`);
    version = options.tag.slice(1);
  }
  const release = await verifyRelease({
    // verifyRelease applies the smaller limit to SHA256SUMS and its signatures.
    load: (name) => readRegular(join(folder, name), MAX_ASSET_BYTES),
    keys: options.keys ?? PINNED_KEYS,
    ...(version !== undefined ? { version } : {}),
  });
  const checked: string[] = [];
  const absent: string[] = [];
  for (const name of release.sums.keys()) {
    const data = await readRegular(join(folder, name), MAX_ASSET_BYTES);
    if (!data) {
      absent.push(name);
      continue;
    }
    checkAsset(release, name, data);
    checked.push(name);
  }
  if (options.all && absent.length > 0) {
    throw new ReleaseError("missing_asset", `the folder has no ${absent.join(", ")}`);
  }
  return { release, checked, absent };
}

export function parseArgs(argv: readonly string[]): VerifyFolderOptions {
  let folder: string | undefined;
  let tag: string | undefined;
  let all = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--all") all = true;
    else if (arg === "--tag") {
      tag = argv[++i];
      if (tag === undefined) throw new Error("--tag needs a value");
    } else if (arg?.startsWith("-")) throw new Error(`unknown option ${arg}`);
    else if (folder === undefined) folder = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (folder === undefined) {
    throw new Error("usage: bun run verify-release <folder> [--tag v<version>] [--all]");
  }
  return { folder, all, ...(tag !== undefined ? { tag } : {}) };
}

/** Runs the command; returns its exit code. */
export async function main(
  argv: readonly string[],
  out: (line: string) => void = console.log,
  err: (line: string) => void = console.error,
): Promise<number> {
  let options: VerifyFolderOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    err((error as Error).message);
    return 2;
  }
  try {
    const { release, checked, absent } = await verifyFolder(options);
    out(
      `SHA256SUMS: signed by key ${release.keyId} (${release.signatureName}) ` +
        `for v${release.version}, ${release.date}`,
    );
    for (const name of checked) out(`${name}: OK`);
    for (const name of absent) out(`${name}: not in the folder, not checked`);
    if (checked.length === 0) out("No asset in the folder was checked.");
    return 0;
  } catch (error) {
    if (error instanceof ReleaseError) {
      err(`Refused (${error.check}): ${error.message}`);
      return 1;
    }
    err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
