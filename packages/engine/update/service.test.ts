import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, type UpdateConfig } from "@herdr-board/core";
import { FakeReleaseServer, fakeEngineBinary } from "../../../test/fake-release/release-server.ts";
import type { WaitingClients } from "./contracts.ts";
import type { ReleaseFetch } from "./fetch.ts";
import { makeTestKey, signMinisign } from "./minisign.test-helpers.ts";
import { sha256Hex } from "./release.ts";
import {
  downloadPath,
  FAILED_CHECKS_FOR_ITEM,
  MAX_TIMER_MS,
  runVersion,
  type SwitchAbility,
  switchAbility,
  UPDATE_RULES_ENV,
  UpdateCheckFailedError,
  UpdateRefusedError,
  UpdateService,
  type UpdateServiceOptions,
  UpdateStoppedError,
} from "./service.ts";

const PLATFORM = "linux-x64";
const ASSET = `board-engine-${PLATFORM}`;
const NOW = new Date("2026-12-10T08:00:00Z");

let home: string;
let server: FakeReleaseServer;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "board-update-"));
  server = new FakeReleaseServer();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Waits for `condition`, however long it takes; the test's own limit ends one that never holds. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await Bun.sleep(1);
}

function binDir(): string {
  return join(home, ".local", "bin");
}

function stateFile(): string {
  return join(home, ".local", "state", "herdr-board", "update.json");
}

async function open(
  options: {
    channel?: UpdateConfig["channel"];
    canSwitch?: SwitchAbility;
    version?: string;
    now?: Date | (() => Date);
  } & Omit<Partial<UpdateServiceOptions>, "now"> = {},
): Promise<UpdateService> {
  const { channel = "stable", version = "0.13.0", now = NOW, canSwitch, ...rest } = options;
  return UpdateService.open({
    version,
    config: () => ({ channel, source: server.source }),
    canSwitch: canSwitch ?? { ok: true },
    platform: PLATFORM,
    binDir: binDir(),
    stateFile: stateFile(),
    keys: [server.key.publicKey],
    fetch: server.fetch,
    now: typeof now === "function" ? now : () => now,
    log: () => {},
    ...rest,
  });
}

function publish(version = "0.14.0", options: Parameters<FakeReleaseServer["release"]>[2] = {}) {
  return server.release(
    version,
    { [ASSET]: fakeEngineBinary(version), "board-mods.tar.gz": "mods" },
    options,
  );
}

function binaryDownloads(): string[] {
  return server.requests.map((r) => r.url).filter((url) => url.includes("/releases/download/"));
}

describe("the update check (spec §4.6)", () => {
  test("finds a newer release, downloads it next to the binary and verifies it", async () => {
    publish();
    const service = await open();
    const result = await service.check();
    expect(result).toMatchObject({
      current: "0.13.0",
      latest: "0.14.0",
      verified: true,
      would_install: true,
      reason: null,
    });
    const path = downloadPath(binDir(), "0.14.0");
    expect(service.readyBinary()).toEqual({
      version: "0.14.0",
      path,
      sha256: sha256Hex(new TextEncoder().encode(fakeEngineBinary("0.14.0"))),
      contract: 1,
      min_contract: 1,
    });
    expect(service.health()).toMatchObject({ state: "ready", available: "0.14.0", failed: [] });
    expect((await stat(path)).mode & 0o777).toBe(0o755);
    expect(await readFile(path, "utf8")).toBe(fakeEngineBinary("0.14.0"));
    expect(service.items()).toEqual([]);
    // It asks the latest release's signed files, then that version's binary.
    expect(server.requests.map((r) => r.url)).toEqual([
      `${server.source}/releases/latest/download/SHA256SUMS`,
      `${server.source}/releases/latest/download/SHA256SUMS.minisig`,
      `${server.source}/releases/download/v0.14.0/${ASSET}`,
    ]);
    // No credential of any kind goes to the release server.
    for (const request of server.requests) {
      expect(Object.keys(request.headers).map((h) => h.toLowerCase())).not.toContain(
        "authorization",
      );
    }
    // A second check keeps the binary it has.
    await service.check();
    expect(binaryDownloads()).toHaveLength(1);
  });

  test("refuses a release whose signature isn't by a pinned key, and raises the item", async () => {
    const files = publish();
    const other = makeTestKey();
    server.replace(
      "0.14.0",
      "SHA256SUMS.minisig",
      signMinisign(
        files.get("SHA256SUMS") as Uint8Array,
        other,
        "herdr-board v0.14.0 2026-12-01T07:00:00Z",
      ),
    );
    const service = await open();
    const result = await service.check();
    expect(result).toMatchObject({ latest: null, verified: false, reason: "unknown_key" });
    expect(binaryDownloads()).toEqual([]);
    const items = service.items();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "update_failed", version: null });
    expect(items[0]?.reason).toContain("unknown_key");
    // Checked again, the same refusal raises nothing new.
    await service.check();
    expect(service.items()).toHaveLength(1);
  });

  test("refuses a tampered SHA256SUMS", async () => {
    publish();
    server.replace("0.14.0", "SHA256SUMS", `${"0".repeat(64)}  ${ASSET}\n`);
    const service = await open();
    expect((await service.check()).reason).toBe("signature");
    expect(binaryDownloads()).toEqual([]);
    expect(service.items()[0]?.kind).toBe("update_failed");
  });

  test("a release published between the two requests is fetched again, not refused", async () => {
    publish();
    let published = false;
    const service = await open({
      fetch: async (url, init) => {
        const response = await server.fetch(url, init);
        if (!published && url.endsWith("/SHA256SUMS")) {
          published = true;
          publish("0.15.0");
        }
        return response;
      },
    });
    expect(await service.check()).toMatchObject({
      latest: "0.15.0",
      verified: true,
      would_install: true,
    });
    expect(service.items()).toEqual([]);
  });

  test("refuses a binary whose checksum doesn't match, deletes it and marks the version failed", async () => {
    publish();
    server.replace("0.14.0", ASSET, fakeEngineBinary("0.14.0", "evil"));
    const service = await open();
    const result = await service.check();
    expect(result).toMatchObject({ latest: "0.14.0", verified: true, reason: "checksum" });
    expect(service.readyBinary()).toBeUndefined();
    expect(await Bun.file(downloadPath(binDir(), "0.14.0")).exists()).toBe(false);
    expect(service.health()).toMatchObject({ state: "idle", failed: ["0.14.0"] });
    expect(service.items()).toEqual([
      expect.objectContaining({ kind: "update_failed", version: "0.14.0" }),
    ]);
    // A failed version isn't downloaded again by itself.
    const again = await service.check();
    expect(again.reason).toBe("marked_failed");
    expect(binaryDownloads()).toHaveLength(1);
    // Nor after a restart.
    await service.stop();
    const reopened = await open();
    expect((await reopened.check()).reason).toBe("marked_failed");
    expect(binaryDownloads()).toHaveLength(1);
  });

  test("refuses a binary that doesn't print the release's version", async () => {
    server.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0", "0.12.0 contract 1-1") });
    const service = await open();
    expect((await service.check()).reason).toBe("version_try");
    expect(await Bun.file(downloadPath(binDir(), "0.14.0")).exists()).toBe(false);
    expect(service.health().failed).toEqual(["0.14.0"]);
  });

  test.each([
    ["no contract range or data format", "0.14.0"],
    ["no data format", "0.14.0 contract 1-1"],
    ["no contract range", "0.14.0 data-format 1"],
    ["one contract, not a range", "0.14.0 contract 1 data-format 1"],
    ["a range that ends before it begins", "0.14.0 contract 2-1 data-format 1"],
  ])("refuses a binary that prints %s (Trust step 4)", async (_what, line) => {
    server.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0", line) });
    const service = await open();
    expect(await service.check()).toMatchObject({ reason: "version_try", would_install: false });
    expect(service.readyBinary()).toBeUndefined();
    expect(service.health().failed).toEqual(["0.14.0"]);
    expect(service.items()[0]?.kind).toBe("update_failed");
  });

  test("refuses a SHA256SUMS larger than 64 KB", async () => {
    publish();
    server.replace("0.14.0", "SHA256SUMS", "x".repeat(64 * 1024 + 1));
    const service = await open();
    expect((await service.check()).reason).toBe("too_large");
  });

  test("channel off never downloads, and raises update_available once per version", async () => {
    publish();
    const service = await open({ channel: "off" });
    const result = await service.check();
    expect(result).toMatchObject({
      latest: "0.14.0",
      verified: true,
      would_install: false,
      reason: "channel_off",
    });
    await service.check();
    expect(binaryDownloads()).toEqual([]);
    expect(service.items()).toEqual([
      expect.objectContaining({ kind: "update_available", version: "0.14.0" }),
    ]);
    // Dismissed, it stays away for that version, also after a restart.
    const id = service.items()[0]?.id as string;
    expect(await service.dismiss(id, NOW)).toBe(NOW.toISOString());
    await service.check();
    expect(service.items()).toEqual([]);
    await service.stop();
    const reopened = await open({ channel: "off" });
    await reopened.check();
    expect(reopened.items()).toEqual([]);
    // A newer version raises it again.
    publish("0.15.0");
    await reopened.check();
    expect(reopened.items()).toEqual([
      expect.objectContaining({ kind: "update_available", version: "0.15.0" }),
    ]);
    expect(binaryDownloads()).toEqual([]);
  });

  test("a config without [update] is channel off", async () => {
    publish();
    const service = await open({ config: () => ({ source: server.source }) });
    expect((await service.check()).reason).toBe("channel_off");
    expect(binaryDownloads()).toEqual([]);
  });

  test("channel off on an engine that can't switch doesn't promise board engine update", async () => {
    publish();
    const service = await open({
      channel: "off",
      canSwitch: { ok: false, reason: "do it by hand" },
    });
    const result = await service.check();
    expect(result.reason).toBe("channel_off");
    expect(result.message).toContain("do it by hand");
    expect(service.items()[0]?.reason).toContain("do it by hand");
    expect(service.items()[0]?.reason).not.toContain("board engine update");
  });

  test("an engine that can't switch says so and doesn't download", async () => {
    publish();
    const service = await open({ canSwitch: { ok: false, reason: "not a release build" } });
    expect((await service.check()).reason).toBe("cannot_switch");
    expect(binaryDownloads()).toEqual([]);
    expect(service.items()[0]).toMatchObject({ kind: "update_available", version: "0.14.0" });
    expect(service.health().can_switch).toBe(false);
  });

  test("update_available goes once an engine of that version runs", async () => {
    publish();
    const off = await open({ channel: "off" });
    await off.check();
    expect(off.items()).toHaveLength(1);
    await off.stop();
    const newer = await open({ channel: "off", version: "0.14.0" });
    expect(newer.items()).toEqual([]);
  });

  test("an engine up to date has nothing to do", async () => {
    publish("0.13.0");
    const service = await open();
    expect(await service.check()).toMatchObject({
      latest: "0.13.0",
      would_install: false,
      reason: "up_to_date",
    });
    expect(service.items()).toEqual([]);
    expect(binaryDownloads()).toEqual([]);
  });

  test("three failed checks in a row raise update_failed; a good check resets the count", async () => {
    publish();
    const service = await open({ channel: "off" });
    server.fail(2);
    expect((await service.check()).reason).toBe("check_failed");
    expect((await service.check()).reason).toBe("check_failed");
    expect((await service.check()).reason).toBe("channel_off");
    server.fail(FAILED_CHECKS_FOR_ITEM - 1);
    await service.check();
    await service.check();
    expect(service.items().filter((i) => i.kind === "update_failed")).toEqual([]);
    server.fail(FAILED_CHECKS_FOR_ITEM);
    for (let i = 0; i < FAILED_CHECKS_FOR_ITEM; i++) await service.check();
    const failed = service.items().filter((i) => i.kind === "update_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.reason).toContain("503");
  });

  test("a platform without an engine asset raises update_failed once, naming it", async () => {
    server.release("0.14.0", { "board-engine-darwin-arm64": "mac" });
    const service = await open();
    expect((await service.check()).reason).toBe("missing_asset");
    await service.check();
    const items = service.items();
    expect(items).toHaveLength(1);
    expect(items[0]?.reason).toContain(PLATFORM);
    expect(binaryDownloads()).toEqual([]);
  });

  test("a binary the server doesn't have is refused", async () => {
    publish();
    server.replace("0.14.0", ASSET, undefined);
    const service = await open();
    expect((await service.check()).reason).toBe("missing_asset");
    expect(service.health().failed).toEqual(["0.14.0"]);
  });

  test("a frozen source raises stale_release once per version, cleared by a newer release", async () => {
    publish("0.12.0");
    const service = await open();
    expect((await service.check()).reason).toBe("stale_release");
    await service.check();
    expect(service.items()).toEqual([
      expect.objectContaining({ kind: "update_failed", version: "0.12.0" }),
    ]);
    expect(service.items()[0]?.reason).toContain("stale_release");
    publish("0.14.0");
    await service.check();
    expect(service.items()).toEqual([]);
  });

  test("a release signed more than 90 days ago is a sign of a frozen source", async () => {
    publish("0.13.0", { date: "2026-08-01T07:00:00Z" });
    const service = await open();
    expect((await service.check()).reason).toBe("stale_release");
  });

  test("a pre-release engine isn't stale for an older release", async () => {
    publish("0.12.0");
    const service = await open({ version: "0.13.0-rc.1" });
    expect((await service.check()).reason).toBe("up_to_date");
    expect(service.items()).toEqual([]);
  });

  test("checks one after the other: a check under way is joined", async () => {
    publish();
    const service = await open({ channel: "off" });
    const [a, b] = await Promise.all([service.check(), service.check()]);
    expect(a).toBe(b);
    expect(server.requests.filter((r) => r.url.endsWith("/SHA256SUMS"))).toHaveLength(1);
  });

  test("checks a minute after start, then on the interval", async () => {
    publish();
    const service = await open({ channel: "off", firstCheckMs: 10 });
    service.start();
    expect(server.requests).toEqual([]);
    await until(() => service.result().latest === "0.14.0");
    await service.stop();
  });
});

/** A server that begins to answer a file and then sends nothing more, whatever the signal says. */
function stallOn(name: string): { fetch: ReleaseFetch; stalled: Promise<void> } {
  let reached = () => {};
  const stalled = new Promise<void>((resolve) => {
    reached = resolve;
  });
  return {
    stalled,
    fetch: async (url, init) => {
      if (!url.endsWith(`/${name}`)) return server.fetch(url, init);
      reached();
      return new Response(
        new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(10)) }),
      );
    },
  };
}

describe("timers and deadlines", () => {
  test("an interval longer than a timer takes (30d) doesn't check in a loop", async () => {
    publish();
    const service = await open({
      config: () => ({ channel: "off", source: server.source, interval: "30d" }),
      firstCheckMs: 1,
    });
    const timers = spyOn(globalThis, "setTimeout");
    try {
      service.start();
      await until(() => service.result().latest === "0.14.0");
      // A timer asked for more than it takes fires at once: the wait is asked for in parts.
      const waits = timers.mock.calls.map(([, ms]) => ms ?? 0);
      expect(Math.max(...waits)).toBe(MAX_TIMER_MS);
    } finally {
      timers.mockRestore();
    }
    await service.stop();
    // One check: SHA256SUMS and its signature.
    expect(server.requests).toHaveLength(2);
  });

  test("a changed interval applies at once, counted from the last check", async () => {
    publish();
    let interval = "30d";
    const service = await open({
      config: () => ({ channel: "off", source: server.source, interval }),
      firstCheckMs: 1,
    });
    // Before the first check there is no interval to change.
    service.start();
    service.configChanged();
    expect(service.nextCheckInMs()).toBeUndefined();
    await until(() => service.result().latest === "0.14.0");
    expect(server.requests).toHaveLength(2);
    const checked = performance.now();
    expect(service.nextCheckInMs()).toBeGreaterThan(29 * 86_400_000);
    // The same interval moves nothing; a longer one waits longer.
    interval = "60d";
    service.configChanged();
    expect(service.nextCheckInMs()).toBeGreaterThan(59 * 86_400_000);
    interval = "500ms";
    await until(() => performance.now() - checked >= 20);
    service.configChanged();
    // What has passed since the check counts.
    expect(service.nextCheckInMs()).toBeLessThanOrEqual(480);
    await until(() => server.requests.length >= 4);
    await service.stop();
    service.configChanged();
    expect(service.nextCheckInMs()).toBeUndefined();
  });

  test("dismissing during a check answers at once, and what the check then finds keeps it", async () => {
    publish();
    let fetcher: ReleaseFetch = server.fetch;
    const service = await open({ channel: "off", fetch: (url, init) => fetcher(url, init) });
    await service.check();
    const id = service.items()[0]?.id as string;
    publish("0.15.0");
    let go = () => {};
    const held = new Promise<void>((resolve) => {
      go = resolve;
    });
    fetcher = async (url, init) => {
      await held;
      return server.fetch(url, init);
    };
    const check = service.check();
    expect(await Promise.race([service.dismiss(id, NOW), Bun.sleep(1000)])).toBe(NOW.toISOString());
    go();
    await check;
    await service.stop();
    const stored = JSON.parse(await readFile(stateFile(), "utf8"));
    expect(
      stored.items.map((i: { version: string; dismissed_at?: string }) => [
        i.version,
        i.dismissed_at,
      ]),
    ).toEqual([
      ["0.14.0", NOW.toISOString()],
      ["0.15.0", undefined],
    ]);
  });

  test("stop() gives up a stalled download at once, and says nothing about the release", async () => {
    publish();
    const { fetch, stalled } = stallOn(ASSET);
    const service = await open({ fetch });
    const check = service.check();
    check.catch(() => {});
    await stalled;
    const before = performance.now();
    await service.stop();
    expect(performance.now() - before).toBeLessThan(1000);
    await expect(check).rejects.toBeInstanceOf(UpdateStoppedError);
    expect(service.items()).toEqual([]);
    expect(service.health().failed).toEqual([]);
    expect(await Bun.file(downloadPath(binDir(), "0.14.0")).exists()).toBe(false);
    await expect(service.check()).rejects.toBeInstanceOf(UpdateStoppedError);
  });

  test("stop() doesn't wait for a binary that won't print its version, nor marks it failed", async () => {
    publish();
    let tried = () => {};
    const trying = new Promise<void>((resolve) => {
      tried = resolve;
    });
    const service = await open({
      runVersion: () => {
        tried();
        return new Promise(() => {});
      },
    });
    service.check().catch(() => {});
    await trying;
    await service.stop();
    expect(service.health().failed).toEqual([]);
  });

  test("the version try is killed with its signal", async () => {
    const path = join(home, "slow");
    await writeFile(path, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const abort = new AbortController();
    const run = runVersion(path, abort.signal);
    abort.abort();
    await expect(run).rejects.toThrow();
  });

  test("a check past its deadline is a failed check, and the next one runs", async () => {
    publish();
    const { fetch } = stallOn(ASSET);
    let slow = true;
    const service = await open({
      // The second check really runs within it, also on a slow machine.
      checkDeadlineMs: 1500,
      fetch: (url, init) => (slow ? fetch : server.fetch)(url, init),
    });
    const result = await service.check();
    expect(result.reason).toBe("check_failed");
    expect(result.message).toContain("took longer than");
    expect(service.health()).toMatchObject({ state: "idle", failed: [] });
    slow = false;
    expect((await service.check()).would_install).toBe(true);
  });
});

describe("errors on this machine", () => {
  test("an unwritable bin folder is a failed check: the status shows it, three raise the item", async () => {
    publish();
    await mkdir(join(home, ".local"), { recursive: true });
    await writeFile(binDir(), "a file, not a folder");
    const service = await open();
    const result = await service.check();
    expect(result).toMatchObject({ reason: "check_failed", would_install: false });
    expect(result.message).toMatch(/ENOTDIR|EEXIST/);
    expect(service.result()).toEqual(result);
    expect(service.health().failed).toEqual([]);
    await service.check();
    await service.check();
    expect(service.items()).toEqual([
      expect.objectContaining({ kind: "update_failed", version: null }),
    ]);
  });

  test("an unwritable update.json loses neither the item nor the result", async () => {
    publish();
    await writeFile(join(home, "file"), "");
    const log: string[] = [];
    const service = await open({
      channel: "off",
      stateFile: join(home, "file", "update.json"),
      log: (message) => log.push(message),
    });
    expect((await service.check()).reason).toBe("channel_off");
    expect(service.items()).toHaveLength(1);
    expect(log.join("\n")).toContain("can't write");
    const id = service.items()[0]?.id as string;
    await expect(service.dismiss(id, NOW)).rejects.toThrow();
    expect(service.items()).toHaveLength(1);
  });
});

describe("a later update succeeds: update_failed goes (spec §4.6)", () => {
  async function failedThen(version: string) {
    const service = await open();
    for (let i = 0; i < FAILED_CHECKS_FOR_ITEM; i++) await service.check();
    expect(service.items().map((i) => i.kind)).toEqual(["update_failed"]);
    await service.stop();
    return open({ version });
  }

  test("a refused release, once an engine of that version or newer runs", async () => {
    publish();
    server.replace("0.14.0", ASSET, "tampered");
    expect((await failedThen("0.13.0")).items()).toHaveLength(1);
    expect((await open({ version: "0.15.0" })).items()).toEqual([]);
  });

  test("failed checks and a refused SHA256SUMS, once a newer engine runs", async () => {
    server.fail(FAILED_CHECKS_FOR_ITEM);
    expect((await failedThen("0.13.0")).items()).toHaveLength(1);
    expect((await open({ version: "0.13.1" })).items()).toEqual([]);
    await rm(stateFile());
    publish();
    server.replace("0.14.0", "SHA256SUMS", "tampered");
    expect((await failedThen("0.13.1")).items()).toEqual([]);
  });

  test("stale_release, without raising the same one again", async () => {
    publish("0.12.0");
    const newer = await failedThen("0.15.0");
    expect(newer.items()).toEqual([]);
    await newer.check();
    expect(newer.items()).toEqual([]);
  });
});

describe("which items each kind of engine raises (spec §4.6)", () => {
  const RULES = { [UPDATE_RULES_ENV]: "1" };
  const installed = () => join(binDir(), "board-engine");

  /** Every kind of engine, told apart as main.ts does it: by `switchAbility`. */
  const engines: {
    name: string;
    switches: boolean;
    version: string;
    env: Record<string, string>;
    execPath: () => string;
  }[] = [
    {
      name: "installed",
      switches: true,
      version: "0.13.0",
      env: RULES,
      execPath: installed,
    },
    {
      name: "installed, with an old start script",
      switches: false,
      version: "0.13.0",
      env: {},
      execPath: installed,
    },
    {
      name: "board engine start on the person's computer",
      switches: false,
      version: "0.13.0",
      env: {},
      execPath: () => join(home, "bin", "board-engine"),
    },
    {
      name: "another binary than the installed one",
      switches: false,
      version: "0.13.0",
      env: RULES,
      execPath: () => "/opt/board-engine",
    },
    {
      name: "a checkout's build",
      switches: false,
      version: "0.0.0",
      env: RULES,
      execPath: installed,
    },
  ];

  /**
   * Every kind of failure. `stable` and `off` are what an engine that
   * switches raises on each channel; `latest` is the release that verifies,
   * if one does, for what an engine that never switches may raise.
   */
  const failures: {
    name: string;
    set: () => void | Promise<void>;
    fetch?: () => ReleaseFetch;
    deadline?: number;
    latest?: string;
    stable: string[];
    off: string[];
  }[] = [
    {
      name: "no release published yet",
      set: () => {},
      stable: [],
      off: [],
    },
    {
      name: "the network",
      set: () => {},
      fetch: () => async () => {
        throw new Error("connection refused");
      },
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a server error",
      set: () => server.fail(1000),
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a redirect to plain HTTP",
      set: () => {},
      fetch: () => async () =>
        new Response(null, { status: 302, headers: { location: "http://releases.test/" } }),
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a check past its deadline",
      set: () => {},
      fetch: () => () => new Promise(() => {}),
      deadline: 5,
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a captive portal's page",
      set: () => {},
      fetch: () => async () => new Response("<html>Sign in</html>"),
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "an unknown key",
      set: () => {
        publish("0.14.0", { key: makeTestKey() });
      },
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a tampered SHA256SUMS",
      set: () => {
        publish();
        server.replace("0.14.0", "SHA256SUMS", `${"0".repeat(64)}  ${ASSET}\n`);
      },
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a SHA256SUMS without a signature",
      set: () => {
        publish();
        server.replace("0.14.0", "SHA256SUMS.minisig", undefined);
      },
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a SHA256SUMS over the limit",
      set: () => {
        publish();
        server.replace("0.14.0", "SHA256SUMS", "x".repeat(64 * 1024 + 1));
      },
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a release older than the engine",
      set: () => {
        publish("0.12.0");
      },
      latest: "0.12.0",
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "the running release, signed long ago",
      set: () => {
        publish("0.13.0", { date: "2026-08-01T07:00:00Z" });
      },
      latest: "0.13.0",
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a newer release, signed long ago",
      set: () => {
        publish("0.14.0", { date: "2026-08-01T07:00:00Z" });
      },
      latest: "0.14.0",
      stable: ["update_failed"],
      off: ["update_failed", "update_available"],
    },
    {
      name: "a pre-release, signed long ago",
      set: () => {
        publish("0.14.0-rc.1", { date: "2026-08-01T07:00:00Z" });
      },
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "no engine for the platform",
      set: () => {
        server.release("0.14.0", { "board-engine-darwin-arm64": "mac" });
      },
      latest: "0.14.0",
      stable: ["update_failed"],
      off: ["update_failed"],
    },
    {
      name: "a binary the server doesn't have",
      set: () => {
        publish();
        server.replace("0.14.0", ASSET, undefined);
      },
      latest: "0.14.0",
      stable: ["update_failed"],
      off: ["update_available"],
    },
    {
      name: "a binary with another checksum",
      set: () => {
        publish();
        server.replace("0.14.0", ASSET, "tampered");
      },
      latest: "0.14.0",
      stable: ["update_failed"],
      off: ["update_available"],
    },
    {
      name: "a binary that prints another version",
      set: () => {
        server.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0", "0.12.0") });
      },
      latest: "0.14.0",
      stable: ["update_failed"],
      off: ["update_available"],
    },
    {
      name: "an unwritable bin folder",
      set: async () => {
        publish();
        await mkdir(join(home, ".local"), { recursive: true });
        await writeFile(binDir(), "a file, not a folder");
      },
      latest: "0.14.0",
      stable: ["update_failed"],
      off: ["update_available"],
    },
  ];

  const table = engines.flatMap((engine) =>
    (["stable", "off"] as const).flatMap((channel) =>
      failures.map((failure) => ({
        title: `${engine.name}, ${channel}: ${failure.name}`,
        engine,
        channel,
        failure,
      })),
    ),
  );

  test.each(table)("$title", async ({ engine, channel, failure }) => {
    await failure.set();
    const log: string[] = [];
    const canSwitch = switchAbility({
      version: engine.version,
      env: engine.env,
      execPath: engine.execPath(),
      binDir: binDir(),
    });
    expect(canSwitch.ok).toBe(engine.switches);
    const start = () =>
      open({
        version: engine.version,
        channel,
        canSwitch,
        log: (message) => log.push(message),
        ...(failure.fetch ? { fetch: failure.fetch() } : {}),
        ...(failure.deadline === undefined ? {} : { checkDeadlineMs: failure.deadline }),
      });
    const newer =
      failure.latest !== undefined && compareVersions(failure.latest, engine.version) > 0;
    const expected = engine.switches ? failure[channel] : newer ? ["update_available"] : [];
    // As many again after a restart: nothing piles up.
    for (let run = 0; run < 2; run++) {
      const service = await start();
      for (let i = 0; i <= FAILED_CHECKS_FOR_ITEM; i++) await service.check();
      expect(service.items().map((item) => item.kind) as string[]).toEqual(expected);
      // What went wrong, or why it doesn't install, is still told.
      const { would_install, message } = service.result();
      if (!would_install) expect(message).toBeTruthy();
      await service.stop();
    }
    if (failure[channel].includes("update_failed") && !newer) {
      expect(log.length).toBeGreaterThan(0);
    }
  });

  test("an update_failed that an engine which switches left isn't an engine's that never does", async () => {
    publish();
    server.replace("0.14.0", ASSET, "tampered");
    const first = await open();
    await first.check();
    const id = first.items()[0]?.id as string;
    await first.stop();
    const never = await open({ canSwitch: { ok: false, reason: "by hand" } });
    expect(never.items()).toEqual([]);
    expect(never.has(id)).toBe(false);
    expect(await never.dismiss(id, NOW)).toBeUndefined();
    // The failed mark is about switching: the release is still named.
    expect((await never.check()).reason).toBe("cannot_switch");
    expect(never.items().map((i) => i.kind)).toEqual(["update_available"]);
    await never.stop();
    // The engine that raised it still has it.
    expect((await open()).has(id)).toBe(true);
  });
});

describe("one failed-checks item per outage (spec §4.6)", () => {
  const failing = async (service: UpdateService, checks = FAILED_CHECKS_FOR_ITEM) => {
    server.fail(checks);
    for (let i = 0; i < checks; i++) {
      expect((await service.check()).reason).toBe("check_failed");
    }
  };
  const restart = async (service: UpdateService) => {
    await service.stop();
    return open();
  };

  test("the same one across restarts, gone when a check succeeds, and new for the next outage", async () => {
    publish("0.13.0");
    let service = await open();
    await failing(service);
    const [item] = service.items();
    expect(item?.kind).toBe("update_failed");
    for (let i = 0; i < 2; i++) {
      service = await restart(service);
      await failing(service, 2 * FAILED_CHECKS_FOR_ITEM);
      expect(service.items()).toEqual([item as NonNullable<typeof item>]);
    }
    service = await restart(service);
    expect((await service.check()).verified).toBe(true);
    expect(service.items()).toEqual([]);
    expect(JSON.parse(await readFile(stateFile(), "utf8")).items).toEqual([]);
    await failing(service);
    expect(service.items()).toHaveLength(1);
  });

  test("dismissed, it stays away for that outage, also after restarts, and the next one raises it", async () => {
    publish("0.13.0");
    let service = await open();
    await failing(service);
    await service.dismiss(service.items()[0]?.id as string, NOW);
    for (let i = 0; i < 2; i++) {
      service = await restart(service);
      await failing(service, 2 * FAILED_CHECKS_FOR_ITEM);
      expect(service.items()).toEqual([]);
    }
    await service.check();
    await failing(service);
    expect(service.items()).toHaveLength(1);
  });

  test("a refused SHA256SUMS in between isn't a check that succeeded: the dismissal holds", async () => {
    publish();
    server.replace("0.14.0", "SHA256SUMS", "tampered");
    const service = await open();
    await failing(service);
    await service.dismiss(service.items()[0]?.id as string, NOW);
    expect((await service.check()).verified).toBe(false);
    const refused = service.items();
    expect(refused).toHaveLength(1);
    await failing(service);
    expect(service.items()).toEqual(refused);
  });

  test("a source that answers without a release ends it, and is never counted", async () => {
    const service = await open();
    await failing(service);
    expect(service.items()).toHaveLength(1);
    const result = await service.check();
    expect(result.reason).toBe("check_failed");
    expect(result.message).toContain("no release published yet");
    expect(service.items()).toEqual([]);
    await failing(service, FAILED_CHECKS_FOR_ITEM - 1);
    await service.check();
    expect(service.items()).toEqual([]);
  });

  test("the views are told when it goes", async () => {
    publish("0.13.0");
    let changes = 0;
    const service = await open({ onItemsChanged: () => changes++ });
    await failing(service);
    const raised = changes;
    await service.check();
    expect(changes).toBe(raised + 1);
  });
});

describe("downloads across a restart", () => {
  test("a verified binary is verified again and kept, not downloaded again", async () => {
    publish();
    const first = await open();
    await first.check();
    await first.stop();
    const second = await open();
    expect(second.readyBinary()).toBeUndefined();
    expect((await second.check()).would_install).toBe(true);
    expect(second.readyBinary()?.version).toBe("0.14.0");
    expect(binaryDownloads()).toHaveLength(1);
  });

  test("a leftover that isn't the release's binary is never run, and is downloaded again", async () => {
    publish();
    await mkdir(binDir(), { recursive: true });
    const path = downloadPath(binDir(), "0.14.0");
    await writeFile(path, `#!/bin/sh\ntouch ${join(home, "ran")}\n`, { mode: 0o755 });
    const service = await open();
    expect((await service.check()).would_install).toBe(true);
    expect(await Bun.file(join(home, "ran")).exists()).toBe(false);
    expect(await readFile(path, "utf8")).toBe(fakeEngineBinary("0.14.0"));
  });

  test("downloads of superseded and reached versions are deleted; other files stay", async () => {
    await mkdir(binDir(), { recursive: true });
    for (const v of ["0.12.0", "0.13.0", "0.13.5"]) await writeFile(downloadPath(binDir(), v), v);
    await writeFile(join(binDir(), "board-engine"), "running");
    publish();
    const service = await open({ channel: "off" });
    await service.check();
    for (const v of ["0.12.0", "0.13.0", "0.13.5"]) {
      expect(await Bun.file(downloadPath(binDir(), v)).exists()).toBe(false);
    }
    expect(await readFile(join(binDir(), "board-engine"), "utf8")).toBe("running");
  });
});

describe("installing on request", () => {
  test("a failed check is that, not a refused release", async () => {
    server.fail(1);
    const service = await open();
    await expect(service.prepareInstall()).rejects.toBeInstanceOf(UpdateCheckFailedError);
  });

  test("ignores the channel and a failed mark", async () => {
    publish();
    server.replace("0.14.0", ASSET, "bad");
    const service = await open({ channel: "off" });
    await service.check();
    expect(binaryDownloads()).toEqual([]);
    try {
      await service.prepareInstall();
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(UpdateRefusedError);
      expect((error as UpdateRefusedError).code).toBe("update_refused");
      expect((error as UpdateRefusedError).details.step).toBe("checksum");
    }
    expect(service.health().failed).toEqual(["0.14.0"]);
    publish();
    const ready = await service.prepareInstall();
    expect(ready.version).toBe("0.14.0");
  });

  test("refuses when nothing is newer, or the engine can't switch", async () => {
    publish("0.13.0");
    const service = await open();
    await expect(service.prepareInstall()).rejects.toMatchObject({ code: "up_to_date" });
    const stuck = await open({ canSwitch: { ok: false, reason: "no" } });
    await expect(stuck.prepareInstall()).rejects.toMatchObject({ code: "cannot_switch" });
  });
});

describe("pre-releases (spec §4.6)", () => {
  test.each(["stable", "off"] as const)("are never offered or installed on %s", async (channel) => {
    publish("0.14.0-rc.1");
    const service = await open({ channel });
    expect(await service.check()).toMatchObject({
      latest: "0.14.0-rc.1",
      verified: true,
      would_install: false,
      reason: "pre_release",
    });
    expect(service.items()).toEqual([]);
    expect(service.health()).toMatchObject({ state: "idle", available: null });
    // Nor on request.
    await expect(service.prepareInstall()).rejects.toMatchObject({
      code: "up_to_date",
      message: expect.stringContaining("pre-release"),
    });
    expect(binaryDownloads()).toEqual([]);
    // Its release is.
    publish("0.14.0");
    await service.check();
    expect(service.health().available).toBe("0.14.0");
  });

  test("one leaves a release that already waits alone", async () => {
    publish("0.14.0");
    const service = await open();
    await service.check();
    publish("0.15.0-rc.1");
    expect((await service.check()).reason).toBe("pre_release");
    expect(service.readyBinary()?.version).toBe("0.14.0");
    expect(await Bun.file(downloadPath(binDir(), "0.14.0")).exists()).toBe(true);
  });

  test("one signed long ago is still a sign of a frozen source", async () => {
    publish("0.14.0-rc.1", { date: "2026-08-01T07:00:00Z" });
    const service = await open();
    await service.check();
    expect(service.items()[0]?.reason).toContain("stale_release");
  });
});

describe("a refusal before the version is known", () => {
  /** A captive portal: every request gets a page that differs. */
  const portal = () => {
    let n = 0;
    const fetch: ReleaseFetch = async () => new Response(`<html>Sign in ${n++}</html>`);
    return fetch;
  };

  test("is raised once per source and step, however the page changes, and across a restart", async () => {
    const fetch = portal();
    const service = await open({ fetch });
    for (let i = 0; i < 5; i++) expect((await service.check()).verified).toBe(false);
    expect(service.items()).toHaveLength(1);
    const size = (await stat(stateFile())).size;
    await service.dismiss(service.items()[0]?.id as string, NOW);
    for (let i = 0; i < 5; i++) await service.check();
    expect(service.items()).toEqual([]);
    await service.stop();
    const reopened = await open({ fetch });
    await reopened.check();
    expect(reopened.items()).toEqual([]);
    expect(JSON.parse(await readFile(stateFile(), "utf8")).items).toHaveLength(1);
    expect((await stat(stateFile())).size).toBeLessThan(size + 100);
  });

  test("another source's is its own item", async () => {
    let source = "https://one.test/r";
    const service = await open({ fetch: portal(), config: () => ({ source }) });
    await service.check();
    source = "https://two.test/r";
    await service.check();
    expect(service.items()).toHaveLength(2);
  });

  test("dismissed, it is raised again only after a release verified in between", async () => {
    let through = false;
    const page = portal();
    const fetch: ReleaseFetch = (url, init) =>
      through ? server.fetch(url, init) : page(url, init);
    publish("0.13.0");
    const service = await open({ fetch });
    await service.check();
    await service.dismiss(service.items()[0]?.id as string, NOW);
    through = true;
    expect((await service.check()).verified).toBe(true);
    through = false;
    await service.check();
    expect(service.items()).toHaveLength(1);
  });

  test("still refused after an update, it is raised for the new engine", async () => {
    const fetch = portal();
    const old = await open({ fetch });
    await old.check();
    await old.stop();
    const newer = await open({ fetch, version: "0.14.0" });
    expect(newer.items()).toEqual([]);
    await newer.check();
    expect(newer.items()).toHaveLength(1);
  });
});

describe("a switch under way", () => {
  /** An engine whose switch lasts until `end` is called. */
  async function switching() {
    publish();
    let end: (error?: Error) => void = () => {};
    let began = () => {};
    const begun = new Promise<void>((resolve) => {
      began = resolve;
    });
    const switches: string[] = [];
    const service = await open({
      switchTo: (ready) => {
        switches.push(ready.version);
        began();
        return new Promise<void>((resolve, reject) => {
          end = (error) => (error ? reject(error) : resolve());
        });
      },
    });
    return { service, begun, switches, end: (error?: Error) => end(error) };
  }

  test("isn't overwritten by a check, which touches neither its state nor its binary", async () => {
    const { service, begun, end } = await switching();
    const install = service.install();
    await begun;
    const asked = server.requests.length;
    // A newer release would supersede, and delete, the binary being installed.
    publish("0.15.0");
    expect(await service.check()).toMatchObject({ latest: "0.14.0" });
    expect(server.requests).toHaveLength(asked);
    expect(service.health().state).toBe("switching");
    expect(await Bun.file(downloadPath(binDir(), "0.14.0")).exists()).toBe(true);
    await expect(service.prepareInstall()).rejects.toMatchObject({ code: "updating" });
    end();
    expect(await install).toEqual({ from: "0.13.0", to: "0.14.0" });
    expect(service.health().state).toBe("switching");
  });

  test("a check queued behind the install's own doesn't run into the switch", async () => {
    const { service, begun, end } = await switching();
    const install = service.install();
    while (server.requests.length === 0) await Bun.sleep(0);
    const check = service.check();
    await begun;
    await check;
    expect(service.health().state).toBe("switching");
    expect(server.requests.filter((r) => r.url.endsWith("/SHA256SUMS"))).toHaveLength(1);
    end();
    await install;
  });

  test("of two installs at once one switches, the other is told so", async () => {
    const { service, begun, switches, end } = await switching();
    const first = service.install();
    const second = service.install();
    await expect(second).rejects.toMatchObject({ code: "updating" });
    await begun;
    end();
    await first;
    expect(switches).toEqual(["0.14.0"]);
  });

  test("that fails leaves the binary ready, and checks run again", async () => {
    const { service, begun, end } = await switching();
    const install = service.install();
    await begun;
    end(new Error("no quiet moment"));
    await expect(install).rejects.toThrow("no quiet moment");
    expect(service.health().state).toBe("ready");
    publish("0.15.0");
    expect((await service.check()).latest).toBe("0.15.0");
  });
});

describe("a binary that agents' clients can't talk to (Workers' board first)", () => {
  const waiting: WaitingClients = {
    workers: [{ node: "gpu-box", client: "board", contract: 1, fix: "update it" }],
    runs: [],
  };

  /** An engine whose `gpu-box` holds the switch back until `blocked` is `false`. */
  async function blocked(channel: "stable" | "off" = "stable") {
    publish();
    const world = { blocked: true, switches: [] as string[] };
    const service = await open({
      channel,
      waitingFor: () => (world.blocked ? waiting : undefined),
      switchTo: async (ready) => void world.switches.push(ready.version),
    });
    return { service, world };
  }

  test("waits, says for whom, and switches by itself once they are in range", async () => {
    const { service, world } = await blocked();
    expect(await service.check()).toMatchObject({
      latest: "0.14.0",
      verified: true,
      would_install: false,
      reason: "contract_blocked",
      workers: waiting.workers,
      runs: [],
    });
    expect(service.health()).toMatchObject({ state: "blocked", available: "0.14.0", failed: [] });
    expect(service.items()).toMatchObject([{ kind: "update_available", version: "0.14.0" }]);
    expect(service.items()[0]?.reason).toContain("board on gpu-box (contract 1): update it");
    // On request neither.
    await expect(service.install()).rejects.toMatchObject({
      code: "contract_blocked",
      details: { workers: waiting.workers },
    });
    await service.reconsider();
    expect(world.switches).toEqual([]);

    // The request changed nothing about the channel wanting it.
    world.blocked = false;
    await service.reconsider();
    await Bun.sleep(0);
    expect(world.switches).toEqual(["0.14.0"]);
    expect(service.items()).toEqual([]);
  });

  test("with the channel off a request that was blocked must be made again", async () => {
    const { service, world } = await blocked("off");
    await expect(service.install()).rejects.toMatchObject({ code: "contract_blocked" });
    world.blocked = false;
    await service.reconsider();
    expect(world.switches).toEqual([]);
    expect(service.result()).toMatchObject({ reason: "channel_off" });
    expect(await service.install()).toEqual({ from: "0.13.0", to: "0.14.0" });
  });
});

describe("a switch that was undone", () => {
  const record = {
    from: "0.13.0",
    to: "0.14.0",
    at: "2026-12-10T07:59:00.000Z",
    data_dir: "/data",
    head: null,
  };
  const onDisk = async () => JSON.parse(await readFile(stateFile(), "utf8"));

  test("is shown as refused only once update.json says so", async () => {
    const service = await open();
    await service.recordSwitch(record);
    const undoing = service.switchUndone().then(() => service.switchFailed("0.14.0", "no script"));
    let looks = 0;
    while (service.health().last === null) {
      looks++;
      await Bun.sleep(0);
    }
    const file = await onDisk();
    expect(looks).toBeGreaterThan(0);
    expect(file.switching).toBeUndefined();
    expect(file.last).toMatchObject({ result: "refused", reason: "no script" });
    await undoing;
  });

  test("fails again: another reason is a new item, the same one isn't", async () => {
    let now = NOW;
    const service = await open({ now: () => now });
    const fail = async (reason: string) => {
      now = new Date(now.getTime() + 60_000);
      await service.switchFailed("0.14.0", reason);
      return service.items().map((item) => item.reason);
    };
    expect(await fail("no script")).toEqual(["the switch to v0.14.0 didn't happen: no script"]);
    // Open: the new reason takes its place.
    const full = "the switch to v0.14.0 didn't happen: the disk is full";
    expect(await fail("the disk is full")).toEqual([full]);
    const dismissed = service.items()[0]?.id as string;
    await service.dismiss(dismissed, now);
    expect(await fail("the disk is full")).toEqual([]);
    expect(await fail("no script")).toEqual(["the switch to v0.14.0 didn't happen: no script"]);
    // Views that remember the ones they showed take it for another one.
    expect(service.items()[0]?.id).not.toBe(dismissed);
  });

  test("holds when update.json can't be written, and is written later", async () => {
    const service = await open({ saveRetryMs: 20 });
    await service.recordSwitch(record);
    // A folder in its place: nothing can be renamed over it.
    await rm(stateFile());
    await mkdir(join(stateFile(), "in-the-way"), { recursive: true });
    await service.switchUndone();
    await service.switchFailed("0.14.0", "no script");
    expect(service.health()).toMatchObject({ previous: null, last: { result: "refused" } });
    await expect(service.recordSwitch(record)).rejects.toThrow();
    expect(service.health().last?.result).toBe("refused");
    await rm(stateFile(), { recursive: true });
    while (!(await Bun.file(stateFile()).exists())) await Bun.sleep(5);
    const file = await onDisk();
    expect(file.switching).toBeUndefined();
    expect(file.last.result).toBe("refused");
    await service.stop();
  });
});

describe("the engine a switch started", () => {
  const at = "2026-12-10T07:59:00.000Z";
  const id = `0.13.0 0.14.0 ${at}`;

  async function switched(more: object = {}): Promise<void> {
    await mkdir(join(stateFile(), ".."), { recursive: true });
    await writeFile(
      stateFile(),
      JSON.stringify({
        failed: [{ version: "0.14.0", reason: "an earlier try", at, rolled_back: true }],
        items: [
          {
            id: "update_failed:v0.14.0:x",
            kind: "update_failed",
            version: "0.14.0",
            reason: "an earlier try",
            since: at,
            running: "0.13.0",
          },
        ],
        previous: "0.13.0",
        switch: { id, from: "0.13.0", to: "0.14.0", at, data_dir: "/data", head: null },
        switching: id,
        ...more,
      }),
    );
  }

  test("is on probation until it records that it is healthy; then the mark and item go", async () => {
    await switched();
    const service = await open({ version: "0.14.0" });
    expect(service.probation()?.id).toBe(id);
    expect(service.health()).toMatchObject({ state: "switching", previous: "0.13.0", last: null });
    // A way back that begins without the start script's word knows that it ran.
    expect(JSON.parse(await readFile(stateFile(), "utf8")).switch).toMatchObject({ id, ran: true });
    await service.healthy();
    const state = JSON.parse(await readFile(stateFile(), "utf8"));
    expect(state.switched).toBe(id);
    expect(state.switching).toBeUndefined();
    expect(service.probation()).toBeUndefined();
    expect(service.health()).toMatchObject({
      state: "idle",
      failed: [],
      last: { result: "updated", from: "0.13.0", to: "0.14.0", at: NOW.toISOString() },
    });
    expect(service.items().map((i) => i.kind)).toEqual(["update_done"]);
  });

  test("raises update_done for 24 h", async () => {
    await switched();
    let now = NOW;
    const clocked = await open({ version: "0.14.0", now: () => now });
    await clocked.healthy();
    now = new Date(NOW.getTime() + 23 * 3_600_000);
    expect(clocked.items()).toHaveLength(1);
    now = new Date(NOW.getTime() + 25 * 3_600_000);
    expect(clocked.items()).toEqual([]);
  });

  test("another version than the switch's isn't on probation", async () => {
    await switched();
    expect((await open({ version: "0.13.0" })).probation()).toBeUndefined();
    expect((await open({ version: "0.15.0" })).probation()).toBeUndefined();
  });
});

describe("failed marks", () => {
  async function marked(rolled_back?: true): Promise<UpdateService> {
    publish();
    await mkdir(join(stateFile(), ".."), { recursive: true });
    const mark = { version: "0.14.0", reason: "version: it printed nothing", at: NOW };
    await writeFile(
      stateFile(),
      JSON.stringify({ failed: [{ ...mark, ...(rolled_back && { rolled_back }) }], items: [] }),
    );
    return open({ channel: "off" });
  }

  test("a refusal's goes once the binary verifies on request", async () => {
    const service = await marked();
    await service.prepareInstall();
    expect(service.health().failed).toEqual([]);
  });

  test("a rollback's stays until the version runs", async () => {
    const service = await marked(true);
    await service.prepareInstall();
    expect(service.health().failed).toEqual(["0.14.0"]);
    await service.stop();
    expect((await open({ version: "0.14.0" })).health().failed).toEqual([]);
  });
});

describe("which engines switch by themselves", () => {
  const bin = "/home/me/.local/bin";
  const env = { [UPDATE_RULES_ENV]: "1" };

  test("a release, started by the start script, from the installed binary", () => {
    expect(
      switchAbility({ version: "0.13.0", env, execPath: `${bin}/board-engine`, binDir: bin }),
    ).toEqual({ ok: true });
  });

  test("also when the install folder is reached through a symlink", async () => {
    const real = join(await realpath(home), "disk");
    await mkdir(join(real, "bin"), { recursive: true });
    await writeFile(join(real, "bin", "board-engine"), "");
    await symlink(real, join(home, ".local"));
    // Bun reports the resolved path of the binary it runs.
    const execPath = join(real, "bin", "board-engine");
    expect(switchAbility({ version: "0.13.0", env, execPath, binDir: binDir() })).toEqual({
      ok: true,
    });
    const other = join(real, "board-engine");
    expect(switchAbility({ version: "0.13.0", env, execPath: other, binDir: binDir() }).ok).toBe(
      false,
    );
  });

  test("not a checkout build, an old start script or another binary", () => {
    expect(
      switchAbility({ version: "0.0.0", env, execPath: `${bin}/board-engine`, binDir: bin }).ok,
    ).toBe(false);
    const old = switchAbility({
      version: "0.13.0",
      env: {},
      execPath: `${bin}/board-engine`,
      binDir: bin,
    });
    expect(old).toMatchObject({ ok: false });
    expect(old.ok ? "" : old.reason).toContain("To update by hand: download board-engine-");
    expect(old.ok ? "" : old.reason).toContain("board engine install --on <node> --bin <file>");
    expect(
      switchAbility({ version: "0.13.0", env, execPath: "/opt/board-engine", binDir: bin }).ok,
    ).toBe(false);
  });
});
