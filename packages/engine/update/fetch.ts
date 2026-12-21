/**
 * Fetching release files (spec §4.6, Where releases come from): plain HTTPS
 * from the control node, honouring `HTTPS_PROXY` (Bun's `fetch` does), with
 * no credential of any kind. Every download stops at its size limit, so a
 * hostile mirror or a man in the middle can't fill the disk before the
 * checks run.
 */
import { open, rm } from "node:fs/promises";
import { ReleaseError } from "./release.ts";

/** The project's GitHub releases, without the `/releases/…` paths. */
export const DEFAULT_RELEASE_SOURCE = "https://github.com/aron98/herdr-project-dashboard";

/** A `fetch`; tests pass one that answers as a fake release server. */
export type ReleaseFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * A check that failed for a reason that says nothing about the release (the
 * network, a server error, a download that broke off): retried at the next
 * check (spec §4.6).
 */
export class TransientUpdateError extends Error {
  override name = "TransientUpdateError";
}

/** `<source>/releases/latest/download/<name>`: the latest release's file, needing no API or token. */
export function latestUrl(source: string, name: string): string {
  return `${trimSource(source)}/releases/latest/download/${encodeURIComponent(name)}`;
}

/** `<source>/releases/download/v<version>/<name>`: a release's file. */
export function releaseUrl(source: string, version: string, name: string): string {
  return `${trimSource(source)}/releases/download/v${encodeURIComponent(version)}/${encodeURIComponent(name)}`;
}

function trimSource(source: string): string {
  return source.replace(/\/+$/, "");
}

async function get(fetcher: ReleaseFetch, url: string): Promise<Response | undefined> {
  let response: Response;
  try {
    // No headers beyond fetch's own: the human token, a run token or any
    // other credential never goes to a release server (spec §4.6).
    response = await fetcher(url, { redirect: "follow", credentials: "omit" });
  } catch (error) {
    throw new TransientUpdateError(`${url}: ${error instanceof Error ? error.message : error}`);
  }
  if (response.status === 404) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new TransientUpdateError(`${url}: the server answered ${response.status}`);
  }
  return response;
}

/**
 * Reads the body chunk by chunk into `write`, stopping at `limit` bytes:
 * past it, the release is refused (`too_large`); a body that breaks off is
 * a {@link TransientUpdateError}.
 */
async function readLimited(
  response: Response,
  url: string,
  name: string,
  limit: number,
  write: (chunk: Uint8Array) => Promise<void> | void,
): Promise<number> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    throw new ReleaseError("too_large", `${name} is larger than ${limit} bytes`);
  }
  if (!response.body) return 0;
  const reader = response.body.getReader();
  let total = 0;
  for (;;) {
    let chunk: Awaited<ReturnType<typeof reader.read>>;
    try {
      chunk = await reader.read();
    } catch (error) {
      throw new TransientUpdateError(
        `${url}: the download broke off (${error instanceof Error ? error.message : error})`,
      );
    }
    if (chunk.done) return total;
    total += chunk.value.length;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new ReleaseError("too_large", `${name} is larger than ${limit} bytes`);
    }
    await write(chunk.value);
  }
}

/**
 * A small release file in memory, or `undefined` when the server has none
 * (404). Refused past `limit` bytes.
 */
export async function fetchSmall(
  fetcher: ReleaseFetch,
  url: string,
  name: string,
  limit: number,
): Promise<Uint8Array | undefined> {
  const response = await get(fetcher, url);
  if (!response) return undefined;
  const chunks: Uint8Array[] = [];
  await readLimited(response, url, name, limit, (chunk) => {
    chunks.push(chunk);
  });
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Downloads a release asset to `path` (created with `mode`, replacing what
 * was there), stopping at `limit` bytes. Resolves with `false` when the
 * server has no such file (404). On any failure the file is deleted.
 */
export async function fetchToFile(
  fetcher: ReleaseFetch,
  url: string,
  name: string,
  limit: number,
  path: string,
  mode: number,
): Promise<boolean> {
  const response = await get(fetcher, url);
  if (!response) return false;
  await rm(path, { force: true });
  const file = await open(path, "wx", mode);
  try {
    await readLimited(response, url, name, limit, async (chunk) => {
      await file.write(chunk);
    });
    await file.close();
    return true;
  } catch (error) {
    await file.close().catch(() => {});
    await rm(path, { force: true });
    throw error;
  }
}
