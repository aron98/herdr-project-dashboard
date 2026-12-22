/**
 * Fetching release files (spec §4.6, Where releases come from): plain HTTPS
 * from the control node, honouring `HTTPS_PROXY` (Bun's `fetch` does), with
 * no credential of any kind and no redirect to anything but HTTPS. Every
 * download stops at its size limit, so a hostile mirror or a man in the
 * middle can't fill the disk before the checks run.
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

/**
 * `work`, or a rejection with the signal's reason as soon as it aborts, even
 * when `work` doesn't heed the signal itself (a stalled body, a child that
 * won't end).
 */
export async function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([aborted, work]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The most redirects one download follows (GitHub's take two). */
const MAX_REDIRECTS = 10;

/** One request, without following a redirect. */
async function request(
  fetcher: ReleaseFetch,
  url: string,
  signal: AbortSignal | undefined,
): Promise<Response> {
  try {
    // No headers beyond fetch's own: the human token, a run token or any
    // other credential never goes to a release server (spec §4.6).
    return await abortable(
      fetcher(url, { redirect: "manual", credentials: "omit", ...(signal ? { signal } : {}) }),
      signal,
    );
  } catch (error) {
    throw new TransientUpdateError(`${url}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Requests `url`, following redirects one by one so that each is checked
 * before anything is asked of it: only HTTPS, never plain HTTP (spec §4.6).
 */
async function get(
  fetcher: ReleaseFetch,
  url: string,
  signal: AbortSignal | undefined,
): Promise<Response | undefined> {
  let at = url;
  let response = await request(fetcher, at, signal);
  for (let hops = 0; [301, 302, 303, 307, 308].includes(response.status); hops++) {
    const location = response.headers.get("location");
    drop(response.body);
    const next = location === null ? null : URL.parse(location, at);
    if (!next) throw new TransientUpdateError(`${url}: a redirect without a usable address`);
    if (next.protocol !== "https:") {
      throw new TransientUpdateError(
        `${url}: redirected to ${next.protocol}//${next.host}, which isn't HTTPS; not followed`,
      );
    }
    if (hops >= MAX_REDIRECTS) throw new TransientUpdateError(`${url}: too many redirects`);
    at = next.href;
    response = await request(fetcher, at, signal);
  }
  if (response.status === 404) {
    drop(response.body);
    return undefined;
  }
  if (!response.ok) {
    drop(response.body);
    throw new TransientUpdateError(`${url}: the server answered ${response.status}`);
  }
  return response;
}

/** Ends a body nobody reads on, without waiting for the server. */
function drop(body: { cancel(): Promise<void> } | null): void {
  body?.cancel().catch(() => {});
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
  signal: AbortSignal | undefined,
  write: (chunk: Uint8Array) => Promise<void> | void,
): Promise<number> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    drop(response.body);
    throw new ReleaseError("too_large", `${name} is larger than ${limit} bytes`);
  }
  if (!response.body) return 0;
  const reader = response.body.getReader();
  let total = 0;
  for (;;) {
    let chunk: Awaited<ReturnType<typeof reader.read>>;
    try {
      chunk = await abortable(reader.read(), signal);
    } catch (error) {
      drop(reader);
      throw new TransientUpdateError(
        `${url}: the download broke off (${error instanceof Error ? error.message : error})`,
      );
    }
    if (chunk.done) return total;
    total += chunk.value.length;
    if (total > limit) {
      drop(reader);
      throw new ReleaseError("too_large", `${name} is larger than ${limit} bytes`);
    }
    await write(chunk.value);
  }
}

/**
 * A small release file in memory, or `undefined` when the server has none
 * (404). Refused past `limit` bytes; given up when `signal` aborts.
 */
export async function fetchSmall(
  fetcher: ReleaseFetch,
  url: string,
  name: string,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  const response = await get(fetcher, url, signal);
  if (!response) return undefined;
  const chunks: Uint8Array[] = [];
  await readLimited(response, url, name, limit, signal, (chunk) => {
    chunks.push(chunk);
  });
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Downloads a release asset to `path` (created with `mode`, replacing what
 * was there), stopping at `limit` bytes or when `signal` aborts. Resolves
 * with `false` when the server has no such file (404). On any failure the file is deleted.
 */
export async function fetchToFile(
  fetcher: ReleaseFetch,
  url: string,
  name: string,
  limit: number,
  path: string,
  mode: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const response = await get(fetcher, url, signal);
  if (!response) return false;
  let file: Awaited<ReturnType<typeof open>>;
  try {
    await rm(path, { force: true });
    file = await open(path, "wx", mode);
  } catch (error) {
    drop(response.body);
    throw error;
  }
  try {
    await readLimited(response, url, name, limit, signal, async (chunk) => {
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
