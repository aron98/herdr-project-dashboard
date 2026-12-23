/**
 * `/v1/engine/update`, the update items in the inbox and `update` in
 * `/v1/health` (§4.6, §13.3), against a fake release server.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BOARD_CONTRACT,
  CONTRACT_HEADER,
  HealthSchema,
  InboxItemSchema,
  type UpdateConfig,
} from "@herdr-board/core";
import { FakeReleaseServer, fakeEngineBinary } from "../../../test/fake-release/release-server.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { type SwitchAbility, UpdateService } from "../update/service.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import { apiRouter, createHandler, startServer } from "./server.ts";

const TOKEN = "test-token-0123456789";
const bare = { Authorization: `Bearer ${TOKEN}` };
const auth = { ...bare, [CONTRACT_HEADER]: String(BOARD_CONTRACT) };
const ASSET = "board-engine-linux-x64";

let dir: string;
let store: Store;
let server: FakeReleaseServer;
let config: UpdateConfig;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "data/projects/dash"), { recursive: true });
  await writeFile(
    join(dir, "data/projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@github.com:example/dash.git"\n',
  );
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  server = new FakeReleaseServer();
  config = { channel: "off", source: server.source };
});
afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

async function handler(canSwitch: SwitchAbility = { ok: true }, runToken?: string) {
  const updater = await UpdateService.open({
    version: "0.13.0",
    config: () => config,
    canSwitch,
    platform: "linux-x64",
    binDir: join(dir, "bin"),
    stateFile: join(dir, "state/update.json"),
    keys: [server.key.publicKey],
    fetch: server.fetch,
    log: () => {},
    onItemsChanged: () => store.changes.record({ kind: "inbox" }),
  });
  const run = { id: "r_1", kind: "implement", project: "dash", ticket: "DASH-1" };
  return createHandler(
    apiRouter({ store, startedAt: new Date(), feed: DEFAULT_FEED_OPTIONS, updater }),
    TOKEN,
    () => {},
    (t) => (t === runToken ? (run as never) : undefined),
  );
}

type Handle = Awaited<ReturnType<typeof handler>>;

const call = async (
  handle: Handle,
  method: string,
  path: string,
  headers: Record<string, string> = auth,
) => handle(new Request(`http://127.0.0.1${path}`, { method, headers }));

const body = async (response: Response) => (await response.json()) as Record<string, unknown>;

test("a check reports the newest release; the off channel raises update_available in the unfiltered inbox only", async () => {
  server.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  const handle = await handler();
  expect(await body(await call(handle, "GET", "/v1/engine/update"))).toMatchObject({
    current: "0.13.0",
    latest: null,
    checked_at: null,
  });
  const checked = await call(handle, "POST", "/v1/engine/update/check");
  expect(checked.status).toBe(200);
  expect(await body(checked)).toMatchObject({
    current: "0.13.0",
    latest: "0.14.0",
    verified: true,
    would_install: false,
    reason: "channel_off",
  });
  expect((await body(await call(handle, "GET", "/v1/engine/update"))).latest).toBe("0.14.0");

  const health = HealthSchema.parse(await body(await call(handle, "GET", "/v1/health")));
  expect(health.update).toEqual({
    channel: "off",
    can_switch: true,
    state: "idle",
    available: "0.14.0",
    previous: null,
    failed: [],
    last: null,
  });
  expect(health.data_format).toBeGreaterThanOrEqual(1);

  const inbox = (await body(await call(handle, "GET", "/v1/inbox"))).items as unknown[];
  expect(inbox).toHaveLength(1);
  const { title, ...rest } = inbox[0] as { title: unknown };
  const item = InboxItemSchema.parse(rest);
  expect(item).toMatchObject({
    kind: "update_available",
    project: null,
    ticket: null,
    version: "0.14.0",
  });
  expect(title).toBeNull();
  expect((await body(await call(handle, "GET", "/v1/inbox?project=dash"))).items).toEqual([]);
  expect((await body(await call(handle, "GET", "/v1/pulse"))).inbox).toBe(1);

  // A client of contract 1 breaks on an item without a project: it gets none (§4.6).
  for (const old of [bare, { ...bare, [CONTRACT_HEADER]: "1" }]) {
    expect((await body(await call(handle, "GET", "/v1/inbox", old))).items).toEqual([]);
    expect((await body(await call(handle, "GET", "/v1/pulse", old))).inbox).toBe(0);
  }

  // Dismissed, it goes; dismissing again answers the same.
  const path = `/v1/inbox/${encodeURIComponent(item.id)}/dismiss`;
  const dismissed = await body(await call(handle, "POST", path));
  expect(dismissed.id).toBe(item.id);
  expect(await body(await call(handle, "POST", path))).toEqual(dismissed);
  expect((await body(await call(handle, "GET", "/v1/inbox"))).items).toEqual([]);
});

test("a refused release raises update_failed", async () => {
  server.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  server.replace("0.14.0", ASSET, "tampered");
  config = { channel: "stable", source: server.source };
  const handle = await handler();
  expect((await body(await call(handle, "POST", "/v1/engine/update/check"))).reason).toBe(
    "checksum",
  );
  const items = (await body(await call(handle, "GET", "/v1/inbox"))).items as {
    kind: string;
    version: string;
  }[];
  expect(items.map((i) => [i.kind, i.version])).toEqual([["update_failed", "0.14.0"]]);
  const health = HealthSchema.parse(await body(await call(handle, "GET", "/v1/health")));
  expect(health.update?.failed).toEqual(["0.14.0"]);
});

test("POST /v1/engine/update answers 409s for what it can't install", async () => {
  const handle = await handler({ ok: false, reason: "not a release build" });
  const refused = await call(handle, "POST", "/v1/engine/update");
  expect(refused.status).toBe(409);
  expect(await body(refused)).toMatchObject({
    error: { code: "cannot_switch", message: "not a release build" },
  });

  server.release("0.13.0", { [ASSET]: fakeEngineBinary("0.13.0") });
  const current = await handler();
  const upToDate = await call(current, "POST", "/v1/engine/update");
  expect(upToDate.status).toBe(409);
  expect(((await body(upToDate)).error as { code: string }).code).toBe("up_to_date");

  // A verified binary with no switch to hand it to (M13.4) waits.
  server.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  const waits = await call(current, "POST", "/v1/engine/update");
  expect(waits.status).toBe(409);
  expect(((await body(waits)).error as { code: string }).code).toBe("cannot_switch");
  const health = HealthSchema.parse(await body(await call(current, "GET", "/v1/health")));
  expect(health.update?.state).toBe("ready");
});

test("a failed check on install is a 503 check_failed, not a refused release", async () => {
  server.fail(1);
  const answer = await call(await handler(), "POST", "/v1/engine/update");
  expect(answer.status).toBe(503);
  expect(((await body(answer)).error as { code: string }).code).toBe("check_failed");
});

test("both POSTs outlast the server's idle timeout (a slow download)", async () => {
  // Bun closes a silent connection about 4 s after an idle timeout of 1 s.
  const SLOW_MS = 6000;
  server.release("0.14.0", { [ASSET]: fakeEngineBinary("0.14.0") });
  config = { channel: "stable", source: server.source };
  const outcome = async (path: string) => {
    const updater = await UpdateService.open({
      version: "0.13.0",
      config: () => config,
      canSwitch: { ok: true },
      platform: "linux-x64",
      binDir: join(dir, path, "bin"),
      stateFile: join(dir, path, "update.json"),
      keys: [server.key.publicKey],
      fetch: async (url, init) => {
        if (url.endsWith(ASSET)) await Bun.sleep(SLOW_MS);
        return server.fetch(url, init);
      },
      log: () => {},
      switchTo: async () => {},
    });
    const engine = startServer({
      store,
      humanToken: TOKEN,
      bind: "127.0.0.1:0",
      updater,
      idleTimeoutS: 1,
    });
    try {
      const answer = await fetch(new URL(path, engine.url), { method: "POST", headers: auth });
      return { status: answer.status, body: await body(answer) };
    } finally {
      await updater.stop();
      await engine.stop();
    }
  };
  const [checked, installed] = await Promise.all([
    outcome("/v1/engine/update/check"),
    outcome("/v1/engine/update"),
  ]);
  expect(checked).toMatchObject({ status: 200, body: { would_install: true } });
  expect(installed).toEqual({ status: 202, body: { from: "0.13.0", to: "0.14.0" } });
}, 20_000);

test("the update endpoints are for the human token only, and skip the contract check", async () => {
  const handle = await handler({ ok: true }, "run-token");
  const run = { Authorization: "Bearer run-token" };
  expect((await call(handle, "GET", "/v1/engine/update", run)).status).toBe(403);
  expect((await call(handle, "POST", "/v1/engine/update/check", run)).status).toBe(403);
  expect((await call(handle, "POST", "/v1/engine/update", run)).status).toBe(403);
  const old = await call(handle, "GET", "/v1/engine/update", {
    ...auth,
    "Board-Contract": "999",
  });
  expect(old.status).toBe(200);
});

test("a client of contract 1 gets no accounts_exhausted item either: it has no project (§4.6)", async () => {
  const handle = await handler();
  store.accounts.setWaiting(
    [
      {
        project: "dash",
        ticket: null,
        title: null,
        run_kind: "plan",
        run: "r_1",
        handoff: true,
        until: "2099-01-01T00:00:00Z",
      },
    ],
    new Date(),
  );
  const kinds = async (headers: Record<string, string>) =>
    ((await body(await call(handle, "GET", "/v1/inbox", headers))).items as { kind: string }[]).map(
      (i) => i.kind,
    );
  expect(await kinds(auth)).toEqual(["accounts_exhausted"]);
  expect((await body(await call(handle, "GET", "/v1/pulse"))).inbox).toBe(1);
  expect(await kinds(bare)).toEqual([]);
  expect((await body(await call(handle, "GET", "/v1/pulse", bare))).inbox).toBe(0);
});
