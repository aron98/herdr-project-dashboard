/** `board token rotate` (§13.2, §13.4) against the engine's API. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type EngineServer, HumanAuth, Store, startServer } from "@herdr-board/engine";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { main } from "./main.ts";

const TOKEN = "test-token-0123456789";

let dir: string;
let store: Store;
let server: EngineServer;

beforeEach(async () => {
  dir = await tempDir();
  // The engine's token file, and this machine's copy (as on a person's
  // computer that reaches an engine on another node).
  await writeFile(join(dir, "engine-token"), `${TOKEN}\n`, { mode: 0o600 });
  await mkdir(join(dir, "config"));
  await writeFile(join(dir, "client-token"), `${TOKEN}\n`, { mode: 0o600 });
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  server = startServer({
    store,
    humanToken: new HumanAuth({ token: TOKEN, tokenFile: join(dir, "engine-token") }),
    bind: "127.0.0.1:0",
  });
  await writeFile(
    join(dir, "config", "client.toml"),
    `url = "${server.url.origin}"\ntoken_file = "~/client-token"\n`,
  );
});

afterEach(async () => {
  await server.stop();
  await store.close();
  await removeDir(dir);
});

async function board(
  argv: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env,
    home: dir,
    configDir: join(dir, "config"),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function health(token: string): Promise<Response> {
  return fetch(new URL("/v1/health", server.url), {
    headers: { Authorization: `Bearer ${token}` },
  });
}

test("rotates the token and writes the new one to this machine's token file", async () => {
  const result = await board(["token", "rotate"]);
  expect(result).toMatchObject({ code: 0, err: "" });
  const token = (await readFile(join(dir, "client-token"), "utf8")).trim();
  expect(token).not.toBe(TOKEN);
  expect(result.out).toBe(
    `Rotated the human token and ended every web session.\nThe new token is in ${join(dir, "client-token")}.`,
  );
  expect(result.out).not.toContain(token);
  expect((await stat(join(dir, "client-token"))).mode & 0o777).toBe(0o600);
  expect((await readFile(join(dir, "engine-token"), "utf8")).trim()).toBe(token);
  expect((await health(TOKEN)).status).toBe(401);
  expect((await health(token)).status).toBe(200);
  // The CLI keeps working with the new token.
  expect((await board(["inbox"])).code).toBe(0);
});

test("--json prints the engine's answer and the token file", async () => {
  const result = await board(["--json", "token", "rotate"]);
  expect(result.code).toBe(0);
  const answer = JSON.parse(result.out) as { token: string; token_file: string };
  expect(answer.token_file).toBe(join(dir, "client-token"));
  expect((await readFile(join(dir, "client-token"), "utf8")).trim()).toBe(answer.token);
});

test("refuses to run with BOARD_TOKEN, whose token it couldn't replace", async () => {
  const result = await board(["token", "rotate"], {
    BOARD_URL: server.url.origin,
    BOARD_TOKEN: TOKEN,
  });
  expect(result.code).toBe(1);
  expect(result.err).toContain("BOARD_TOKEN");
  expect((await health(TOKEN)).status).toBe(200);
});

test("without a subcommand, prints its usage", async () => {
  const result = await board(["token"]);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("Usage: board token rotate");
});
