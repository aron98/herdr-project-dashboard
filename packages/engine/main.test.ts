import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ENGINE_VERSION } from "./api/health.ts";
import {
  ConfigError,
  defaultConfigDir,
  type Engine,
  expandHome,
  loadGlobalConfig,
  main,
  startEngine,
} from "./main.ts";
import { removeDir, tempDir } from "./store/test-support.test-helpers.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function home(): Promise<{ home: string; configDir: string }> {
  const home = await tempDir();
  cleanups.push(() => removeDir(home));
  const configDir = defaultConfigDir(home);
  await mkdir(configDir, { recursive: true });
  return { home, configDir };
}

async function start(options: Parameters<typeof startEngine>[0]): Promise<Engine> {
  const engine = await startEngine(options);
  cleanups.push(() => engine.stop());
  return engine;
}

describe("expandHome", () => {
  test("expands a leading ~ only", () => {
    expect(expandHome("~", "/h")).toBe("/h");
    expect(expandHome("~/a/b", "/h")).toBe("/h/a/b");
    expect(expandHome("/abs/~/x", "/h")).toBe("/abs/~/x");
    expect(expandHome("~other/x", "/h")).toBe("~other/x");
  });
});

describe("loadGlobalConfig", () => {
  test("a missing config.toml is an empty config", async () => {
    const { configDir } = await home();
    expect(await loadGlobalConfig(configDir)).toEqual({});
  });

  test("an invalid config.toml names the file and the problem", async () => {
    const { configDir } = await home();
    await writeFile(join(configDir, "config.toml"), 'bind = "nope"\n');
    const error = await loadGlobalConfig(configDir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(join(configDir, "config.toml"));
    expect((error as Error).message).toContain("bind:");
  });
});

describe("startEngine", () => {
  test("opens the data folder from the config, creates the token and serves the API", async () => {
    const { home: h, configDir } = await home();
    await writeFile(
      join(configDir, "config.toml"),
      'data_dir = "~/data"\nbind = "127.0.0.1:7317"\n',
    );
    const engine = await start({ home: h, configDir, bind: "127.0.0.1:0" });

    expect(engine.store.folder.root).toBe(join(h, "data"));
    expect((await stat(join(h, "data", ".git"))).isDirectory()).toBe(true);
    const token = (await readFile(join(configDir, "token"), "utf8")).trim();
    expect(token.length).toBeGreaterThan(20);

    const unauthorised = await fetch(new URL("/v1/health", engine.server.url));
    expect(unauthorised.status).toBe(401);
    const response = await fetch(new URL("/v1/health", engine.server.url), {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { version: string }).version).toBe(ENGINE_VERSION);
  });

  test("refuses a bind address the bind rules reject, and releases the data folder", async () => {
    const { home: h, configDir } = await home();
    await writeFile(join(configDir, "config.toml"), 'data_dir = "~/data"\n');
    await expect(startEngine({ home: h, configDir, bind: "8.8.8.8:0" })).rejects.toThrow();
    // The engine lock was released: a second start succeeds.
    await start({ home: h, configDir, bind: "127.0.0.1:0" });
  });
});

describe("main", () => {
  test("--version prints the version", async () => {
    const logged: string[] = [];
    const log = console.log;
    console.log = (line: string) => logged.push(line);
    try {
      expect(await main(["--version"])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(logged).toEqual([ENGINE_VERSION]);
  });

  test("an unknown argument exits with 2", async () => {
    const error = console.error;
    console.error = () => {};
    try {
      expect(await main(["--nope"])).toBe(2);
    } finally {
      console.error = error;
    }
  });
});
