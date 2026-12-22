/**
 * A release's mods for `board mods install` (spec §4.6, version contract):
 * `board-mods.tar.gz` of the engine's version, verified as the self-update
 * verifies a release (its `SHA256SUMS` signed by a pinned key, the trusted
 * comment naming that version, the archive's SHA-256), then unpacked into a
 * temporary folder to install from. Nothing unverified is unpacked.
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkAsset,
  fetchSmall,
  fetchToFile,
  MAX_ASSET_BYTES,
  MAX_SUMS_BYTES,
  type MinisignPublicKey,
  ReleaseError,
  type ReleaseFetch,
  releaseUrl,
  SUMS_NAME,
  TransientUpdateError,
  verifyRelease,
} from "@herdr-board/engine";

/** The mods' archive in a release (spec §4.6). */
export const MODS_ASSET = "board-mods.tar.gz";

export interface ReleaseModsOptions {
  /** The engine's version: the release whose mods match it. */
  version: string;
  /** The release server (`[update] source`, else the project's GitHub releases). */
  source: string;
  keys: readonly MinisignPublicKey[];
  fetch: ReleaseFetch;
}

/** The downloads are given up after this long, so a stalled server doesn't hang the command. */
const DOWNLOAD_DEADLINE_MS = 10 * 60_000;

/** A release's mods, unpacked; `cleanup` removes them. */
export interface ReleaseMods {
  /** The folder with the mods' folders and `keys.json`, as a checkout's `mods/`. */
  modsDir: string;
  cleanup: () => Promise<void>;
}

/** Why a release's mods couldn't be had: it says what to do instead. */
export class ReleaseModsError extends Error {
  override name = "ReleaseModsError";
}

/** Downloads, verifies and unpacks the mods of release `v<version>`. */
export async function downloadReleaseMods(options: ReleaseModsOptions): Promise<ReleaseMods> {
  const { version, source } = options;
  const folder = await mkdtemp(join(tmpdir(), "board-mods-"));
  const cleanup = () => rm(folder, { recursive: true, force: true });
  const signal = AbortSignal.timeout(DOWNLOAD_DEADLINE_MS);
  const load = (name: string) =>
    fetchSmall(options.fetch, releaseUrl(source, version, name), name, MAX_SUMS_BYTES, signal);
  try {
    const sums = await load(SUMS_NAME);
    if (!sums) throw new ReleaseModsError(`there is no release v${version} at ${source}`);
    const release = await verifyRelease({
      keys: options.keys,
      version,
      require: [MODS_ASSET],
      load: (name) => (name === SUMS_NAME ? Promise.resolve(sums) : load(name)),
    });
    const archive = join(folder, MODS_ASSET);
    const found = await fetchToFile(
      options.fetch,
      releaseUrl(source, version, MODS_ASSET),
      MODS_ASSET,
      MAX_ASSET_BYTES,
      archive,
      0o600,
      signal,
    );
    if (!found) {
      throw new ReleaseError(
        "missing_asset",
        `${releaseUrl(source, version, MODS_ASSET)}: no such file`,
      );
    }
    checkAsset(release, MODS_ASSET, new Uint8Array(await readFile(archive)));
    const modsDir = join(folder, "mods");
    await mkdir(modsDir);
    await untar(archive, modsDir);
    return { modsDir, cleanup };
  } catch (error) {
    await cleanup();
    if (error instanceof ReleaseError) {
      throw new ReleaseModsError(
        `the mods of v${version} from ${source} were refused (${error.check}): ${error.message}`,
      );
    }
    if (error instanceof TransientUpdateError) {
      throw new ReleaseModsError(`couldn't download the mods of v${version}: ${error.message}`);
    }
    throw error;
  }
}

/** Unpacks a verified `.tar.gz` with the system's `tar`, without its owners. */
async function untar(archive: string, into: string): Promise<void> {
  const child = Bun.spawn(["tar", "-xzf", archive, "-C", into, "--no-same-owner"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) {
    throw new ReleaseModsError(
      `couldn't unpack ${MODS_ASSET}: ${stderr.trim() || `tar exited ${code}`}`,
    );
  }
}
