/**
 * `board engine update [--check]` (§4.6, §13.4), against an engine with a
 * fake release server.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ENGINE_VERSION,
  type EngineServer,
  Store,
  startServer,
  UpdateService,
} from "@herdr-board/engine";
import { FakeReleaseServer, fakeEngineBinary } from "../../test/fake-release/release-server.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { updateLines } from "./commands/engine.ts";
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

test("board inbox lists an update item with its subject, reason and id, and --json works", async () => {
  await writeFile(
    join(dir, "data/projects/dash/tickets/DASH-1.md"),
    "---\nkey: DASH-1\ntitle: Pick me\ntype: task\nstatus: backlog\npriority: 2\n" +
      "created: 2026-12-01T08:00:00.000Z\nupdated: 2026-12-01T08:00:00.000Z\ndue: 2026-12-01\n---\n",
  );
  await store.close();
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  releases.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  const url = await start("off");
  await board(["engine", "update", "--check"], url);
  const listed = await board(["inbox"], url);
  expect(listed.err).toBe("");
  expect(listed.code).toBe(0);
  // The ticket's item is still there next to it.
  expect(listed.out).toMatch(/^due +DASH-1 +Pick me +due:dash\/DASH-1$/m);
  expect(listed.out).toMatch(
    /^update_available +board-engine +v0\.14\.0 is available; .* +update_available:v0\.14\.0$/m,
  );
  const json = await board(["--json", "inbox"], url);
  expect(json.code).toBe(0);
  const { items } = JSON.parse(json.out) as { items: { id: string; project: string | null }[] };
  expect(items.find((i) => i.project === null)?.id).toBe("update_available:v0.14.0");
  // A project's inbox leaves it out; the id it shows dismisses it.
  expect((await board(["inbox", "--project", "dash"], url)).out).not.toContain("update_available");
  expect(await board(["inbox", "dismiss", "update_available:v0.14.0"], url)).toMatchObject({
    code: 0,
    out: "Dismissed update_available:v0.14.0",
  });
  expect((await board(["inbox"], url)).out).not.toContain("update_available");
});

test("--check names a pre-release it won't install", async () => {
  releases.release("0.14.0-rc.1", { [ASSET]: fakeEngineBinary("0.14.0-rc.1") });
  const url = await start("stable");
  const result = await board(["engine", "update", "--check"], url);
  expect(result.out).toContain("v0.14.0-rc.1 is a pre-release, which engines don't install");
  const install = await board(["engine", "update"], url);
  expect(install.code).toBe(1);
  expect(install.err).toContain("pre-release");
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

test.each([
  ["the same version", undefined],
  ["an older version", "0.0.0-old"],
])(
  "against an engine without the endpoint (%s), says how to update by hand",
  async (_what, version) => {
    const fetcher = (async (input: string) => {
      const path = new URL(input).pathname;
      if (path === "/v1/health") {
        return Response.json({ status: "ok", version: version ?? ENGINE_VERSION });
      }
      return Response.json(
        { error: { code: "not_found", message: `no such endpoint: ${path}` } },
        { status: 404 },
      );
    }) as unknown as typeof fetch;
    for (const argv of [
      ["engine", "update"],
      ["engine", "update", "--check"],
    ]) {
      const result = await board(argv, "http://127.0.0.1:1", { fetch: fetcher });
      expect(result.code).toBe(1);
      expect(result.err).toContain("the engine at http://127.0.0.1:1 is too old to update itself");
      expect(result.err).toContain("board engine install --on <node> --bin <file>");
      expect(result.err).toContain("board engine start --bin <file>");
      // Not the command that just failed.
      expect(result.err).not.toContain("board engine update");
      expect(result.err).not.toContain("no such endpoint");
    }
  },
);

/** An engine whose health is `healths[n]` at the nth look, the last one from then on. */
function scripted(healths: object[]) {
  let looks = 0;
  return (async (input: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      return Response.json({ from: "0.13.0", to: "0.14.0" }, { status: 202 });
    }
    expect(new URL(input).pathname).toBe("/v1/health");
    return Response.json(healths[Math.min(looks++, healths.length - 1)]);
  }) as unknown as typeof fetch;
}

const last = (result: string, reason: string | null = null) => ({
  result,
  from: "0.13.0",
  to: "0.14.0",
  at: "2026-12-10T08:00:00.000Z",
  reason,
});

test("board engine update isn't done before the new engine is healthy", async () => {
  const fetcher = scripted([
    { version: "0.13.0", update: { last: null } },
    { version: "0.14.0", update: { last: null } },
    { version: "0.13.0", update: { last: last("rolled_back", "herdr-core doesn't answer") } },
  ]);
  const result = await board(["engine", "update"], "http://127.0.0.1:1", {
    fetch: fetcher,
    startPollMs: 1,
  });
  expect(result.code).toBe(1);
  expect(result.out).toContain("rolled back: the engine runs v0.13.0 again");
});

test("board engine update says when the switch was undone", async () => {
  const fetcher = scripted([
    { version: "0.13.0", update: { last: null } },
    { version: "0.13.0", update: { last: last("refused", "the script hung") } },
  ]);
  const result = await board(["engine", "update"], "http://127.0.0.1:1", {
    fetch: fetcher,
    startPollMs: 1,
  });
  expect(result.code).toBe(1);
  expect(result.out).toContain("didn't happen: the engine still runs v0.13.0 (the script hung)");
});

test("a change made while the engine updates is taken once it is back (§4.6)", async () => {
  const updating = () =>
    Response.json({ error: { code: "updating", message: "updating" } }, { status: 503 });
  const failing = (code: string) => () => {
    throw Object.assign(new TypeError(code), { code });
  };
  const gone = failing("ECONNREFUSED");
  const run = async (answers: (() => Response)[], argv = ["inbox", "dismiss", "x"]) => {
    let calls = 0;
    const fetcher = (async () => {
      const answer = answers[Math.min(calls++, answers.length - 1)] as () => Response;
      return answer();
    }) as unknown as typeof fetch;
    const result = await board(argv, "http://127.0.0.1:1", {
      fetch: fetcher,
      updatingRetryMs: 100,
      updatingPollMs: 1,
    });
    return { ...result, calls };
  };
  const dismissed = () => Response.json({ id: "x", dismissed_at: "2026-12-10T08:00:00.000Z" });
  const taken = await run([updating, gone, gone, updating, dismissed]);
  expect(taken).toMatchObject({ code: 0, out: "Dismissed x", calls: 5 });
  expect(taken.err).toBe("The engine is updating; waiting until it takes this…");
  // Not for ever, and not for an engine that never said it is updating.
  const never = await run([updating]);
  expect(never.code).toBe(1);
  expect(never.err).toContain("(updating)");
  expect(await run([gone, dismissed])).toMatchObject({ code: 1, calls: 1 });
  // A change the engine may have taken is never sent again, and the person is told.
  const cut = () =>
    new Response(new ReadableStream({ pull: (c) => c.error(new TypeError("cut off")) }));
  for (const broken of [failing("ECONNRESET"), failing("TimeoutError"), cut]) {
    const doubt = await run([updating, broken, dismissed]);
    expect(doubt).toMatchObject({ code: 1, calls: 2 });
    expect(doubt.err).toContain("This may have been done");
  }
  // One that only reads is.
  const items = () => Response.json({ items: [] });
  const read = await run([updating, failing("ECONNRESET"), items], ["inbox"]);
  expect(read).toMatchObject({ code: 0, calls: 3 });
  // The 409 of a second install isn't one to wait for.
  const second = () =>
    Response.json({ error: { code: "updating", message: "under way" } }, { status: 409 });
  expect(await run([second])).toMatchObject({ code: 1, calls: 1 });
});

test("engine status names the version kept, the channel and the last update's result", () => {
  const update = {
    channel: "stable",
    can_switch: true,
    state: "idle",
    available: null,
    previous: "0.13.0",
    failed: [],
    last: last("updated"),
  };
  const lines = (more: object) => updateLines({ update: { ...update, ...more } } as never);
  expect(lines({})).toEqual([
    "Update channel: stable; previous version kept: v0.13.0",
    "Last update: updated from v0.13.0 to v0.14.0 at 2026-12-10T08:00:00.000Z",
  ]);
  expect(lines({ previous: null, last: last("rolled_back", "it ended") })).toEqual([
    "Update channel: stable",
    "Last update: v0.14.0 was rolled back to v0.13.0 at 2026-12-10T08:00:00.000Z: it ended",
  ]);
  expect(lines({ state: "switching", changes_held: true, last: null })[1]).toContain(
    "changes are taken once the new engine is healthy",
  );
  expect(lines({ state: "switching", last: null })[1]).toContain("changes are taken already");
  expect(updateLines({} as never)).toEqual([]);
});
