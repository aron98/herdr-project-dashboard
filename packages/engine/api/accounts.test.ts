/** `GET /v1/accounts` and `POST /v1/accounts/:name/clear` (§7.11, §13.3). */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalConfigSchema } from "@herdr-board/core";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import type { AccountsView } from "./accounts.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import { apiRouter, createHandler } from "./server.ts";

const TOKEN = "test-token-0123456789";
const auth = { Authorization: `Bearer ${TOKEN}` };
const NOW = new Date("2026-12-18T12:00:00Z");

const POOL = GlobalConfigSchema.parse({
  accounts: {
    company: {
      provider: "anthropic",
      kind: "subscription",
      harness: "claude",
      env: { CLAUDE_CONFIG_DIR: "~/.claude-company" },
    },
    "openai-api": { provider: "openai", kind: "api", harness: "opencode", limits: ["1h"] },
  },
  pool: { order: ["openai-api", "company"] },
  tiers: Object.fromEntries(
    ["light", "standard", "strong"].map((tier) => [
      tier,
      { anthropic: { model: "claude-sonnet-5-5" }, openai: { model: "gpt" } },
    ]),
  ),
});

let dir: string;
let store: Store;

beforeEach(async () => {
  dir = await tempDir();
  store = await Store.open({ dataDir: dir, global: POOL, watch: false });
});
afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

function handler() {
  return createHandler(
    apiRouter({ store, startedAt: NOW, feed: DEFAULT_FEED_OPTIONS, now: () => NOW }),
    TOKEN,
  );
}

test("GET /v1/accounts lists the pool in order with marks and runs, never env values", async () => {
  await store.accounts.mark(
    {
      account: "company",
      until: "2026-12-18T15:00:00.000Z",
      reason: "session",
      message: "5-hour limit reached ∙ resets 3pm",
      run: "r_1",
      at: NOW.toISOString(),
    },
    NOW,
  );
  await store.writeRun({
    id: "r_2",
    kind: "plan",
    project: "dash",
    ticket: null,
    profile: "planner",
    node: "self",
    terminal: null,
    worktree: null,
    branch: null,
    state: "starting",
    account: "openai-api",
    started_at: NOW.toISOString(),
    ended_at: null,
  });
  const response = await handler()(new Request("http://127.0.0.1/v1/accounts", { headers: auth }));
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain("claude-company");
  const body = JSON.parse(text) as AccountsView;
  expect(body).toEqual({
    accounts: [
      {
        name: "openai-api",
        provider: "openai",
        kind: "api",
        harness: "opencode",
        family: "openai",
        models: null,
        limits: ["1h"],
        use_extra_usage: false,
        mark: null,
        running: ["r_2"],
      },
      {
        name: "company",
        provider: "anthropic",
        kind: "subscription",
        harness: "claude",
        family: "anthropic",
        models: null,
        limits: ["5h"],
        use_extra_usage: false,
        mark: {
          until: "2026-12-18T15:00:00.000Z",
          reason: "session",
          message: "5-hour limit reached ∙ resets 3pm",
          run: "r_1",
          at: NOW.toISOString(),
        },
        running: [],
      },
    ],
    problem: null,
  });
});

test("POST /v1/accounts/:name/clear clears the mark; an unknown account is a 404", async () => {
  await store.accounts.mark(
    {
      account: "company",
      until: "2026-12-18T15:00:00.000Z",
      reason: "rate",
      at: NOW.toISOString(),
    },
    NOW,
  );
  const handle = handler();
  const cleared = await handle(
    new Request("http://127.0.0.1/v1/accounts/company/clear", { method: "POST", headers: auth }),
  );
  expect(cleared.status).toBe(200);
  expect(((await cleared.json()) as { account: { mark: unknown } }).account.mark).toBeNull();
  expect(store.accounts.marks(NOW)).toEqual([]);
  const unknown = await handle(
    new Request("http://127.0.0.1/v1/accounts/nobody/clear", { method: "POST", headers: auth }),
  );
  expect(unknown.status).toBe(404);
  expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe(
    "unknown_account",
  );
  const anonymous = await handle(
    new Request("http://127.0.0.1/v1/accounts/company/clear", { method: "POST" }),
  );
  expect(anonymous.status).toBe(401);
});
