import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UpdateConfig } from "@herdr-board/core";
import { FakeReleaseServer, fakeEngineBinary } from "../../../test/fake-release/release-server.ts";
import { makeTestKey, signMinisign } from "./minisign.test-helpers.ts";
import {
  downloadPath,
  FAILED_CHECKS_FOR_ITEM,
  type SwitchAbility,
  switchAbility,
  UPDATE_RULES_ENV,
  UpdateRefusedError,
  UpdateService,
  type UpdateServiceOptions,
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
    now?: Date;
  } & Partial<UpdateServiceOptions> = {},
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
    now: () => now,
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
    expect(service.readyBinary()).toEqual({ version: "0.14.0", path });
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
    await Bun.sleep(100);
    expect(service.result().latest).toBe("0.14.0");
    await service.stop();
  });
});

describe("installing on request", () => {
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

describe("which engines switch by themselves", () => {
  const bin = "/home/me/.local/bin";
  const env = { [UPDATE_RULES_ENV]: "1" };

  test("a release, started by the start script, from the installed binary", () => {
    expect(
      switchAbility({ version: "0.13.0", env, execPath: `${bin}/board-engine`, binDir: bin }),
    ).toEqual({ ok: true });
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
    expect(old.ok ? "" : old.reason).toContain("board engine install --on");
    expect(
      switchAbility({ version: "0.13.0", env, execPath: "/opt/board-engine", binDir: bin }).ok,
    ).toBe(false);
  });
});
