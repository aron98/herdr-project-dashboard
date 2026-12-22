import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { selfSignedCertificate } from "../api/tls.test-helpers.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { fetchSmall, fetchToFile, type ReleaseFetch, TransientUpdateError } from "./fetch.ts";

/** Plain `fetch`, trusting the test's certificate. */
const fetcher: ReleaseFetch = (url, init) =>
  fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit);

describe("redirects (spec §4.6)", () => {
  let dir: string;
  let secure: ReturnType<typeof Bun.serve>;
  let plain: ReturnType<typeof Bun.serve>;
  let plainRequests: string[];

  beforeEach(async () => {
    dir = await tempDir();
    plainRequests = [];
    const { cert, key } = await selfSignedCertificate(dir);
    plain = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        plainRequests.push(new URL(request.url).pathname);
        // Back to HTTPS, so only a check of every hop notices the detour.
        return Response.redirect(new URL("/file", secure.url).href, 302);
      },
    });
    secure = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(cert), key: Bun.file(key) },
      fetch: (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/file") return new Response("the file");
        const to: Record<string, string> = {
          "/latest": "/versioned",
          "/versioned": new URL("/file", secure.url).href,
          "/downgrade": new URL("/file", plain.url).href,
          "/loop": "/loop",
        };
        return new Response(null, { status: 302, headers: { location: to[pathname] ?? "" } });
      },
    });
  });
  afterEach(async () => {
    await secure.stop(true);
    await plain.stop(true);
    await removeDir(dir);
  });

  const url = (path: string) => new URL(path, secure.url).href;

  test("are followed to HTTPS, relative ones too", async () => {
    const got = await fetchSmall(fetcher, url("/latest"), "f", 100);
    expect(new TextDecoder().decode(got)).toBe("the file");
  });

  test("are never followed to plain HTTP: a failed check, and nothing asked over HTTP", async () => {
    const path = join(dir, "download");
    for (const attempt of [
      () => fetchSmall(fetcher, url("/downgrade"), "f", 100),
      () => fetchToFile(fetcher, url("/downgrade"), "f", 100, path, 0o600),
    ]) {
      const error = await attempt().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TransientUpdateError);
      expect((error as Error).message).toContain("isn't HTTPS");
    }
    expect(plainRequests).toEqual([]);
    expect(await Bun.file(path).exists()).toBe(false);
  });

  test("that never end are a failed check", async () => {
    await expect(fetchSmall(fetcher, url("/loop"), "f", 100)).rejects.toThrow("too many redirects");
  });
});
