/**
 * `board engine update [--check]` (§4.6, §13.4), against an engine with a
 * fake release server.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type EngineServer, Store, startServer, UpdateService } from "@herdr-board/engine";
import { FakeReleaseServer, fakeEngineBinary } from "../../test/fake-release/release-server.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { type CliOptions, main } from "./main.ts";

const TOKEN = "test-token-0123456789";
const ASSET = "board-engine-linux-x64";

let dir: string;
let store: Store;
let server: EngineServer | undefined;
let releases: FakeReleaseServer;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "data/projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "data/projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n',
  );
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  releases = new FakeReleaseServer();
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  await store.close();
  await removeDir(dir);
});

async function start(channel: "stable" | "off", canSwitch = true): Promise<string> {
  const updater = await UpdateService.open({
    version: "0.13.0",
    config: () => ({ channel, source: releases.source }),
    canSwitch: canSwitch ? { ok: true } : { ok: false, reason: "not a release build" },
    platform: "linux-x64",
    binDir: join(dir, "bin"),
    stateFile: join(dir, "state/update.json"),
    keys: [releases.key.publicKey],
    fetch: releases.fetch,
    log: () => {},
  });
  server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", updater });
  return server.url.href.replace(/\/$/, "");
}

async function board(argv: string[], url: string, options: CliOptions = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    home: dir,
    configDir: join(dir, "config"),
    env: { BOARD_URL: url, BOARD_TOKEN: TOKEN },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    runtime: () => {
      throw new Error("no hc in this test");
    },
    ...options,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("--check prints the running version, the newest release and why it wouldn't install it", async () => {
  releases.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  const url = await start("off");
  const result = await board(["engine", "update", "--check"], url);
  expect(result.code).toBe(0);
  expect(result.out).toBe(
    [
      "Running: v0.13.0",
      "Newest release: v0.14.0, verified",
      "It wouldn't install it by itself: the channel is off: board engine update installs v0.14.0",
    ].join("\n"),
  );
  const json = await board(["--json", "engine", "update", "--check"], url);
  expect(JSON.parse(json.out)).toMatchObject({
    current: "0.13.0",
    latest: "0.14.0",
    verified: true,
    would_install: false,
    reason: "channel_off",
  });
});

test("--check on the stable channel downloads and verifies the release", async () => {
  releases.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  const url = await start("stable");
  const result = await board(["engine", "update", "--check"], url);
  expect(result.out).toContain("It would install it by itself.");
});

test("--check says a release was refused", async () => {
  releases.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  releases.replace("0.14.0", "SHA256SUMS.minisig", undefined);
  const url = await start("stable");
  const result = await board(["engine", "update", "--check"], url);
  expect(result.out).toContain("Newest release: refused (signature:");
});

test("board engine update says why the engine can't install", async () => {
  releases.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  const url = await start("off", false);
  const result = await board(["engine", "update"], url);
  expect(result.code).toBe(1);
  expect(result.err).toContain("not a release build");
});

test("board engine update waits for the new engine and says which version runs", async () => {
  let healthCalls = 0;
  const fetcher = (async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === "/v1/engine/update" && init?.method === "POST") {
      return Response.json({ from: "0.13.0", to: "0.14.0" }, { status: 202 });
    }
    if (path === "/v1/health") {
      healthCalls++;
      // The first asks for the result of an earlier switch.
      if (healthCalls === 2) throw new Error("connection refused");
      return Response.json({ version: healthCalls < 4 ? "0.13.0" : "0.14.0" });
    }
    return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
  }) as typeof fetch;
  const result = await board(["engine", "update"], "http://127.0.0.1:1", {
    fetch: fetcher,
    startPollMs: 1,
  });
  expect(result.code).toBe(0);
  expect(result.out).toContain("from v0.13.0 to v0.14.0");
  expect(result.out).toContain("The engine runs v0.14.0.");
});

test("board engine update reports this switch's rollback, not an earlier one's", async () => {
  let posted = false;
  let polls = 0;
  const fetcher = (async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === "/v1/engine/update" && init?.method === "POST") {
      posted = true;
      return Response.json({ from: "0.13.0", to: "0.14.0" }, { status: 202 });
    }
    // The version was rolled back before; the new result comes at the third poll.
    const done = posted && ++polls >= 3;
    return Response.json({
      version: "0.13.0",
      update: {
        last: {
          result: "rolled_back",
          from: "0.13.0",
          to: "0.14.0",
          at: done ? "2026-12-10T08:00:00.000Z" : "2026-12-09T08:00:00.000Z",
          reason: done ? "it didn't answer" : "an old reason",
        },
      },
    });
  }) as typeof fetch;
  const result = await board(["engine", "update"], "http://127.0.0.1:1", {
    fetch: fetcher,
    startPollMs: 1,
  });
  expect(result.code).toBe(1);
  expect(result.out).toContain("was rolled back: the engine runs v0.13.0 again (it didn't answer)");
});
