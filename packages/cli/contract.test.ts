/**
 * The version contract in the CLI (§4.6): `board` names its contract on
 * every request, and says plainly which side is older, and how to update it,
 * when the engine speaks another one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BOARD_CONTRACT } from "@herdr-board/core";
import {
  ENGINE_VERSION,
  type EngineContract,
  type EngineServer,
  Store,
  startServer,
} from "@herdr-board/engine";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { type CliOptions, main } from "./main.ts";

const TOKEN = "test-token-0123456789";

let dir: string;
let store: Store;
let server: EngineServer | undefined;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "data/projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "data/projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n',
  );
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  await store.close();
  await removeDir(dir);
});

function start(contract?: EngineContract): string {
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    ...(contract ? { contract } : {}),
  });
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

test("board --version prints the version and the contract", async () => {
  const result = await board(["--version"], "http://127.0.0.1:1");
  expect(result.out).toBe(`${ENGINE_VERSION} contract ${BOARD_CONTRACT}`);
});

test("board sends its contract with every request", async () => {
  const seen: (string | null)[] = [];
  const url = start();
  const fetcher = ((input: string, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("Board-Contract"));
    return fetch(input, init);
  }) as typeof fetch;
  const result = await board(["ticket", "list", "dash"], url, { fetch: fetcher });
  expect(result.code).toBe(0);
  expect(seen).toEqual([String(BOARD_CONTRACT)]);
});

describe("an engine of another contract", () => {
  test("too new for this board: says board is older and how to update it", async () => {
    const url = start({
      version: "99.0.0",
      contract: BOARD_CONTRACT + 2,
      min_contract: BOARD_CONTRACT + 1,
    });
    const result = await board(["ticket", "list", "dash"], url);
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      `board ${ENGINE_VERSION} (contract ${BOARD_CONTRACT}) is older than the engine at ${url} (version 99.0.0`,
    );
    expect(result.err).toContain("Update board to 99.0.0");
    expect(result.err).toContain("releases/tag/v99.0.0");
    expect(result.err).toContain("bun run build:binaries");
  });

  test("older than this board: says the engine is older and to run board engine update", async () => {
    const url = start({ version: "0.0.1", contract: 0, min_contract: 0 });
    const result = await board(["ticket", "list", "dash"], url);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`the engine at ${url} (version 0.0.1, contract 0) is older than`);
    expect(result.err).toContain("Update the engine: board engine update");
    expect(result.err).toContain("until then, start a newer board-engine");
  });

  test("board engine status still works and shows both versions and what to do", async () => {
    const url = start({ version: "0.0.1", contract: 0, min_contract: 0 });
    const result = await board(["engine", "status"], url);
    expect(result.code).toBe(0);
    expect(result.out).toContain("version 0.0.1 (contract 0)");
    expect(result.out).toContain(
      `This board: version ${ENGINE_VERSION} (contract ${BOARD_CONTRACT})`,
    );
    expect(result.out).toContain("board engine update");
    const json = JSON.parse((await board(["--json", "engine", "status"], url)).out);
    expect(json).toMatchObject({
      board: { version: ENGINE_VERSION, contract: BOARD_CONTRACT },
      contract_skew: "engine_old",
    });
  });

  test("a matching engine: engine status names no skew", async () => {
    const url = start();
    const json = JSON.parse((await board(["--json", "engine", "status"], url)).out);
    expect(json.contract_skew).toBeNull();
    expect((await board(["engine", "status"], url)).out).not.toContain("is older than");
  });
});

test("an endpoint an older engine of the same contract lacks: says the engine is older", async () => {
  // The older engine has no /v1/projects/:slug/tickets yet; /v1/health answers as usual.
  const fetcher = (async (input: string) => {
    if (input.endsWith("/v1/health")) {
      return Response.json({ status: "ok", version: "0.0.0-old", contract: BOARD_CONTRACT });
    }
    return Response.json(
      { error: { code: "not_found", message: "no such endpoint: /v1/projects/dash/tickets" } },
      { status: 404 },
    );
  }) as unknown as typeof fetch;
  const result = await board(["ticket", "list", "dash"], "http://127.0.0.1:1", { fetch: fetcher });
  expect(result.code).toBe(1);
  expect(result.err).toContain(
    `the engine at http://127.0.0.1:1 (version 0.0.0-old) is older than this board (${ENGINE_VERSION}) and doesn't have /v1/projects/dash/tickets yet`,
  );
  expect(result.err).toContain("board engine update");
});
