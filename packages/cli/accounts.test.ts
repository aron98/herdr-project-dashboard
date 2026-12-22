/** `board accounts` and `board accounts clear <name>` (§7.11, §13.4) against a stand-in engine. */
import { expect, test } from "bun:test";
import { main } from "./main.ts";

const ENV = { BOARD_URL: "http://127.0.0.1:7317/", BOARD_TOKEN: "tok" };

const COMPANY = {
  name: "company",
  provider: "anthropic",
  kind: "subscription",
  harness: "claude",
  family: "anthropic",
  models: null,
  limits: ["5h"],
  use_extra_usage: false,
  mark: { until: "2026-12-18T15:00:00.000Z", reason: "session", at: "2026-12-18T12:00:00.000Z" },
  running: [],
};
const OPENAI = {
  ...COMPANY,
  name: "openai-api",
  provider: "openai",
  kind: "api",
  harness: "opencode",
  family: "openai",
  mark: null,
  running: ["r_1"],
};

function cli() {
  const out: string[] = [];
  const calls: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const method = init.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === "/v1/accounts") {
      return Response.json({ accounts: [COMPANY, OPENAI], problem: null });
    }
    if (method === "POST" && path === "/v1/accounts/company/clear") {
      return Response.json({ account: { ...COMPANY, mark: null } });
    }
    return Response.json({ error: { code: "unknown_account", message: "no" } }, { status: 404 });
  }) as unknown as typeof fetch;
  const options = {
    env: ENV,
    home: "/nowhere",
    configDir: "/nowhere/.config/herdr-board",
    cwd: "/nowhere",
    fetch: fetcher,
    out: (t: string) => out.push(t),
    err: () => {},
  };
  return { options, out, calls };
}

test("board accounts lists the pool in order with each mark", async () => {
  const t = cli();
  expect(await main(["accounts"], t.options)).toBe(0);
  expect(t.calls).toEqual(["GET /v1/accounts"]);
  expect(t.out[0]).toMatch(/^ACCOUNT\s+PROVIDER\s+KIND\s+HARNESS\s+FAMILY\s+RUNS\s+STATE$/);
  expect(t.out[1]).toContain("out until 2026-12-18T15:00:00.000Z (session limit)");
  expect(t.out[2]).toMatch(/^openai-api\s+openai\s+api\s+opencode\s+openai\s+1\s+available$/);
});

test("board accounts clear <name> clears the mark", async () => {
  const t = cli();
  expect(await main(["accounts", "clear", "company"], t.options)).toBe(0);
  expect(t.calls).toEqual(["POST /v1/accounts/company/clear"]);
  expect(t.out).toEqual(["Cleared company: it is available again"]);
  const json = cli();
  expect(await main(["--json", "accounts", "clear", "company"], json.options)).toBe(0);
  expect(JSON.parse(json.out[0] as string).account.mark).toBeNull();
});
