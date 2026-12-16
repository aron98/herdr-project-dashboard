/**
 * `POST /v1/forges/check` and `problems.forges` in `/v1/health` (§8.6,
 * §13.3), against a fake GitHub.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitHubConfig } from "@herdr-board/core";
import { appKeyPair, FakeGitHub } from "../../../test/fake-github/github.ts";
import type { ForgesCheckResponse } from "../forge/github/check.ts";
import { GitHubAppService, HEALTH_STATE_MS } from "../forge/github/credentials.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import type { Health } from "./health.ts";
import { apiRouter, createHandler } from "./server.ts";

const TOKEN = "test-token-0123456789";
const auth = { Authorization: `Bearer ${TOKEN}` };
const keys = appKeyPair();

let dir: string;
let store: Store;
let keyFile: string;
let github: FakeGitHub;
let config: GitHubConfig | undefined;
let clock: Date;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "data/projects/dash"), { recursive: true });
  await writeFile(
    join(dir, "data/projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@github.com:example/dash.git"\n[integrate]\nmode = "push"\n',
  );
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  keyFile = join(dir, "github-app.pem");
  await writeFile(keyFile, keys.privateKey, { mode: 0o600 });
  clock = new Date("2026-12-16T10:00:00Z");
  github = new FakeGitHub({ appId: 42, publicKey: keys.publicKey, now: () => clock });
  github.repo("example/dash", { rules: { main: [{ type: "pull_request" }] } });
  config = { app_id: 42, private_key_file: keyFile };
});
afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

function handler(withGitHub = true, runToken?: string) {
  const service = new GitHubAppService({
    config: () => config,
    home: dir,
    apiUrl: github.url,
    fetch: github.fetch,
    now: () => clock,
  });
  const run = { id: "r_1", kind: "implement", project: "dash", ticket: "DASH-1" };
  return createHandler(
    apiRouter({
      store,
      startedAt: new Date(),
      feed: DEFAULT_FEED_OPTIONS,
      ...(withGitHub ? { github: service } : {}),
    }),
    TOKEN,
    () => {},
    (t) => (t === runToken ? (run as never) : undefined),
  );
}

const check = async (handle: ReturnType<typeof handler>, headers: Record<string, string> = auth) =>
  handle(new Request("http://127.0.0.1/v1/forges/check", { method: "POST", headers }));

test("POST /v1/forges/check reports the App's installation and permissions on each project's repository", async () => {
  github.install({
    id: 7,
    account: "example",
    permissions: { contents: "write", checks: "write", metadata: "read" },
  });
  const response = await check(handler());
  expect(response.status).toBe(200);
  const body = (await response.json()) as ForgesCheckResponse;
  expect(body.checks.map((c) => c.level)).toEqual(["ok", "problem", "warning", "warning"]);
  expect(body.checks[1]?.message).toContain("lacks Pull requests (read and write)");
  // Nothing of the key or the tokens is in the answer.
  expect(JSON.stringify(body)).not.toContain("ghs_");
  expect(JSON.stringify(body)).not.toContain("PRIVATE KEY");
});

test("POST /v1/forges/check answers no checks without the App, and isn't for run tokens", async () => {
  expect(await (await check(handler(false))).json()).toEqual({ checks: [] });
  const refused = await check(handler(true, "run-token"), { Authorization: "Bearer run-token" });
  expect(refused.status).toBe(403);
});

test("/v1/health lists [github] settings the engine can't use, looking at the key files every few seconds at most", async () => {
  const handle = handler();
  const health = async () =>
    (await (
      await handle(new Request("http://127.0.0.1/v1/health", { headers: auth }))
    ).json()) as Health;
  expect((await health()).problems.forges).toEqual([]);
  expect((await health()).status).toBe("ok");

  await chmod(keyFile, 0o644);
  // Within the window, health takes the latest look at the key file.
  clock = new Date(clock.getTime() + HEALTH_STATE_MS - 1);
  expect((await health()).status).toBe("ok");
  clock = new Date(clock.getTime() + 1);
  const broken = await health();
  expect(broken.status).toBe("degraded");
  expect(broken.problems.forges).toEqual([
    {
      forge: "github",
      message: `[github] private_key_file ${keyFile} can be read by others than its owner (mode 0644): chmod 600 ${keyFile}`,
    },
  ]);

  // A [github] edit is seen at once.
  config = undefined;
  expect((await health()).problems.forges).toEqual([]);
});
