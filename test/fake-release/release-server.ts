/**
 * A fake release server (README.md): GitHub's release download paths, in
 * process, for the self-update (spec §4.6) and `board mods install`.
 */
import {
  makeTestKey,
  signMinisign,
  type TestKey,
} from "../../packages/engine/update/minisign.test-helpers.ts";
import { sha256Hex, trustedComment } from "../../packages/engine/update/release.ts";

export interface FakeReleaseOptions {
  key?: TestKey;
  /** The release's UTC time, for the trusted comment. */
  date?: string;
  /** Leave assets out of `SHA256SUMS` (they are still served). */
  unlisted?: readonly string[];
}

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
}

const enc = new TextEncoder();

export class FakeReleaseServer {
  readonly source: string;
  readonly key: TestKey;
  readonly requests: RecordedRequest[] = [];
  private readonly releases = new Map<string, Map<string, Uint8Array>>();
  private latestVersion: string | undefined;
  private failing = 0;

  constructor(source = "https://releases.test/herdr-board", key: TestKey = makeTestKey()) {
    this.source = source;
    this.key = key;
  }

  /** Adds a signed release and makes it the latest. Returns its files. */
  release(
    version: string,
    assets: Record<string, Uint8Array | string>,
    options: FakeReleaseOptions = {},
  ): Map<string, Uint8Array> {
    const files = new Map<string, Uint8Array>();
    for (const [name, data] of Object.entries(assets)) {
      files.set(name, typeof data === "string" ? enc.encode(data) : data);
    }
    const unlisted = new Set(options.unlisted ?? []);
    const sums = enc.encode(
      [...files]
        .filter(([name]) => !unlisted.has(name))
        .map(([name, data]) => `${sha256Hex(data)}  ${name}\n`)
        .join(""),
    );
    const comment = trustedComment(version, options.date ?? "2026-12-01T07:00:00Z");
    files.set("SHA256SUMS", sums);
    files.set(
      "SHA256SUMS.minisig",
      enc.encode(signMinisign(sums, options.key ?? this.key, comment)),
    );
    this.releases.set(version, files);
    this.latestVersion = version;
    return files;
  }

  /** Serves other bytes for a release's file (after signing), or none when `data` is undefined. */
  replace(version: string, name: string, data: Uint8Array | string | undefined): void {
    const files = this.releases.get(version);
    if (!files) throw new Error(`no release v${version}`);
    if (data === undefined) files.delete(name);
    else files.set(name, typeof data === "string" ? enc.encode(data) : data);
  }

  /** Answers the next `count` requests with a 503. */
  fail(count: number): void {
    this.failing = count;
  }

  /** The `fetch` to pass to the code under test. */
  readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    this.requests.push({ url, headers });
    if (this.failing > 0) {
      this.failing--;
      return new Response("unavailable", { status: 503 });
    }
    if (!url.startsWith(`${this.source}/releases/`)) return notFound();
    const rest = url.slice(this.source.length + "/releases/".length).split("/");
    let version: string | undefined;
    let name: string | undefined;
    if (rest[0] === "latest" && rest[1] === "download" && rest.length === 3) {
      version = this.latestVersion;
      name = rest[2];
    } else if (rest[0] === "download" && rest.length === 3 && rest[1]?.startsWith("v")) {
      version = decodeURIComponent(rest[1].slice(1));
      name = rest[2];
    }
    const data =
      version === undefined || name === undefined
        ? undefined
        : this.releases.get(version)?.get(decodeURIComponent(name));
    if (!data) return notFound();
    return new Response(data, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
  };
}

function notFound(): Response {
  return new Response("Not Found", { status: 404 });
}

/** A fake engine binary: a shell script that prints a `--version` line. */
export function fakeEngineBinary(version: string, line?: string): string {
  return `#!/bin/sh\necho "${line ?? `${version} contract 1-1 data-format 1`}"\n`;
}
