/**
 * `board` as a release ships it: compiled with `bun build --compile`, where
 * `import.meta.dir` is a virtual folder and there is no checkout to read from
 * (spec §4.6). The binary here is the real `main()`, compiled; its entry only
 * swaps what a test must: the release keys, the release server's address and
 * `herdr-app`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BOARD_CONTRACT } from "@herdr-board/core";
import { DEFAULT_RELEASE_SOURCE } from "@herdr-board/engine";
import { FakeReleaseServer } from "../../test/fake-release/release-server.ts";
import { DEFAULT_WINDOW } from "./mods/testing.ts";

const MODS = resolve(import.meta.dir, "../../mods");
const VERSION = "0.20.0";

let root: string;
let board: string;
let server: ReturnType<typeof Bun.serve>;
let health: Record<string, unknown> | undefined;
const releases = new FakeReleaseServer(DEFAULT_RELEASE_SOURCE);

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "board-compiled-"));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/health") {
        return health ? Response.json(health) : new Response("down", { status: 500 });
      }
      return releases.fetch(`${DEFAULT_RELEASE_SOURCE}${pathname}`);
    },
  });
  const entry = join(root, "entry.ts");
  const from = (path: string) => JSON.stringify(resolve(import.meta.dir, path));
  await writeFile(
    entry,
    `import { main } from ${from("main.ts")};
import { parsePublicKey } from ${from("../engine/update/minisign.ts")};
const source = ${JSON.stringify(DEFAULT_RELEASE_SOURCE)};
process.exitCode = await main(process.argv.slice(2), {
  releaseKeys: [parsePublicKey(${JSON.stringify(releases.key.publicKeyFile)})],
  fetch: ((url, init) => fetch(String(url).replace(source, process.env.BOARD_URL), init)) as typeof fetch,
  herdrApp: async () => ({ code: 1, stdout: "", stderr: "no window" }),
});
`,
  );
  board = join(root, "board");
  // In the temporary folder: bun build leaves its working files where it runs.
  const built = Bun.spawnSync(
    [process.execPath, "build", "--compile", entry, `--outfile=${board}`],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  expect(built.stderr.toString() + built.exitCode).toEndWith("0");
}, 120_000);

afterAll(async () => {
  await server?.stop(true);
  await rm(root, { recursive: true, force: true });
});

/** Runs the compiled board with a home folder of its own. */
async function run(home: string, ...args: string[]) {
  const proc = Bun.spawn([board, ...args], {
    cwd: root,
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin",
      BOARD_URL: `http://127.0.0.1:${server.port}`,
      BOARD_TOKEN: "t",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

test("installs this repository's mods from the engine's release, and takes them out again", async () => {
  const names = (await readdir(MODS)).filter((name) => name.startsWith("board-"));
  // As the release workflow packs them.
  const archive = join(root, "board-mods.tar.gz");
  const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", MODS, "keys.json", ...names]);
  expect(tar.exitCode).toBe(0);
  releases.release(VERSION, { "board-mods.tar.gz": new Uint8Array(await readFile(archive)) });
  health = { status: "ok", version: VERSION, contract: BOARD_CONTRACT, min_contract: 1 };

  const home = join(root, "home");
  const appHome = join(home, ".config", "herdr-app");
  const mods = join(appHome, "mods");
  await mkdir(mods, { recursive: true });
  // What the app has written, with a layout of the person's own shown.
  await mkdir(join(appHome, "layouts"));
  await writeFile(join(appHome, "layouts", "mine.json"), JSON.stringify(DEFAULT_WINDOW));
  await writeFile(join(appHome, "shared.json"), JSON.stringify({ layout: "mine" }));
  await writeFile(join(appHome, "keys.json"), '{ "global": {} }\n');
  const installed = await run(home, "mods", "install", "--yes", "--no-check");
  expect(installed.err).toBe("");
  expect(installed.code).toBe(0);
  expect(installed.out).toContain(`Verified the mods of v${VERSION}`);
  expect((await readdir(mods)).sort()).toEqual(names.sort());
  expect(await readFile(join(mods, "board-pulse", "main.js"), "utf8")).toBe(
    await readFile(join(MODS, "board-pulse", "main.js"), "utf8"),
  );

  health = undefined;
  const gone = await run(home, "mods", "uninstall", "--yes");
  expect(gone.err).toBe("");
  expect(gone.code).toBe(0);
  expect(await readdir(mods)).toEqual([]);
}, 60_000);

test("without an answering engine it says what to do, not where its source would be", async () => {
  health = undefined;
  const home = join(root, "other-home");
  await mkdir(home);
  const { err, code } = await run(home, "mods", "install", "--yes");
  expect(code).toBe(1);
  expect(err).toContain("can't ask the engine for its version");
  expect(err).not.toContain("ENOENT");
  expect(await readdir(home)).toEqual([]);
}, 60_000);
