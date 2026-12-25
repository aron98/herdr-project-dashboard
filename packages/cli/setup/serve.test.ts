/** What a port of the machine serves, from `tailscale serve status --json` (§4.7). */
import { describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeDir, tempDir } from "../../engine/store/test-support.test-helpers.ts";
import { shQuote } from "../commands/engine-install.ts";
import { portState, replaceFileScript, type ServeConfig } from "./serve.ts";

const NAME = "homelab.tailnet.example";
const TARGET = "http://127.0.0.1:7317";
const web = (proxy: string, port = 443, host = NAME): ServeConfig => ({
  TCP: { [port]: { HTTPS: true } },
  Web: { [`${host}:${port}`]: { Handlers: { "/": { Proxy: proxy } } } },
});

describe("portState", () => {
  const cases: [string, ServeConfig | null, string][] = [
    ["nothing served", null, "free"],
    ["an empty config", {}, "free"],
    ["another port only", web("http://127.0.0.1:3000", 8443), "free"],
    ["the engine", web(TARGET), "ours"],
    ["the engine, as localhost", web("http://localhost:7317/"), "ours"],
    ["something else", web("http://127.0.0.1:3000"), "taken"],
    ["another path of the engine", web(`${TARGET}/v1`), "taken"],
    ["another name of the machine", web(TARGET, 443, "old.tailnet.example"), "taken"],
    ["raw TCP", { TCP: { "443": {} } }, "taken"],
    [
      "a folder under a path only",
      { TCP: { "443": { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { "/files": {} } } } },
      "taken",
    ],
    ["one in the foreground", { Foreground: { s1: web(TARGET) } }, "taken"],
    [
      "the engine through Funnel",
      { ...web(TARGET), AllowFunnel: { [`${NAME}:443`]: true } },
      "funnel",
    ],
    [
      "Funnel in the foreground",
      { Foreground: { s1: { ...web(TARGET), AllowFunnel: { [`${NAME}:443`]: true } } } },
      "funnel",
    ],
    [
      "Funnel on another port",
      { ...web(TARGET), AllowFunnel: { [`${NAME}:8443`]: true, [`${NAME}:443`]: false } },
      "ours",
    ],
  ];
  test.each(cases)("%s", (_, config, state) => {
    expect(portState(config, NAME, 443, TARGET)).toBe(state as ReturnType<typeof portState>);
  });
});

describe("replaceFileScript", () => {
  async function inTemp(test: (dir: string) => Promise<void>): Promise<void> {
    const dir = await tempDir();
    try {
      await test(dir);
    } finally {
      await removeDir(dir);
    }
  }
  const run = (script: string, path = process.env.PATH) =>
    Bun.spawnSync(["/bin/sh", "-s"], {
      stdin: new TextEncoder().encode(script),
      env: { ...process.env, PATH: path },
    }).exitCode;

  test("replaces the file links lead to, keeping them and its mode", () =>
    inTemp(async (dir) => {
      await mkdir(join(dir, "a b"));
      const target = join(dir, "a b", "it's.toml");
      await writeFile(target, "old\n");
      await chmod(target, 0o604);
      await symlink("a b/it's.toml", join(dir, "relative"));
      await symlink(join(dir, "relative"), join(dir, "config.toml"));
      const text = "new = 'a\\n%s $HOME'\n\n";
      expect(run(replaceFileScript(shQuote(join(dir, "config.toml")), "old\n", text))).toBe(0);
      expect(await readFile(target, "utf8")).toBe(text);
      expect((await stat(target)).mode & 0o777).toBe(0o604);
      expect((await readdir(dir)).sort()).toEqual(["a b", "config.toml", "relative"]);
      expect(await readdir(join(dir, "a b"))).toEqual(["it's.toml"]);
    }));

  test.each(["changed\n", "old", "old\n\n"])("leaves a file that changed as it is: %j", (text) =>
    inTemp(async (dir) => {
      const file = join(dir, "config.toml");
      await writeFile(file, text);
      expect(run(replaceFileScript(shQuote(file), "old\n", "new\n"))).toBe(75);
      expect(await readFile(file, "utf8")).toBe(text);
      expect(await readdir(dir)).toEqual(["config.toml"]);
    }),
  );

  test("needs no cmp", () =>
    inTemp(async (dir) => {
      const bin = join(dir, "bin");
      await mkdir(bin);
      for (const name of ["basename", "cat", "chmod", "dirname", "mv", "readlink", "rm", "stat"]) {
        await symlink(Bun.which(name) as string, join(bin, name));
      }
      const file = join(dir, "config.toml");
      await writeFile(file, "old\n");
      expect(run(replaceFileScript(shQuote(file), "old\n", "new\n"), bin)).toBe(0);
      expect(await readFile(file, "utf8")).toBe("new\n");
    }));
});
