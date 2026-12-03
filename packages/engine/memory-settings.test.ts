import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { environmentWithSettings, MEMORY_SETTINGS, restartArguments } from "./memory-settings.ts";
import { removeDir, tempDir } from "./store/test-support.test-helpers.ts";

describe("environmentWithSettings", () => {
  test("adds every setting that isn't set and keeps the rest of the environment", () => {
    expect(environmentWithSettings({ HOME: "/home/a", UNSET: undefined })).toEqual({
      HOME: "/home/a",
      ...MEMORY_SETTINGS,
    });
  });

  test("keeps a setting that is already set, to any value", () => {
    expect(environmentWithSettings({ BUN_JSC_useFTLJIT: "1" })).toEqual({
      ...MEMORY_SETTINGS,
      BUN_JSC_useFTLJIT: "1",
    });
  });

  test("is undefined once every setting is set, so the engine restarts only once", () => {
    expect(environmentWithSettings({ ...MEMORY_SETTINGS, HOME: "/home/a" })).toBeUndefined();
  });
});

describe("restartArguments", () => {
  test("under bun: Bun's flags, the script and its arguments", () => {
    expect(
      restartArguments({
        main: "/repo/packages/engine/bin.ts",
        argv: ["/usr/bin/bun", "/repo/packages/engine/bin.ts", "--version"],
        execArgv: ["--smol"],
      }),
    ).toEqual(["--smol", "/repo/packages/engine/bin.ts", "--version"]);
  });

  test("in a compiled binary: only its arguments", () => {
    expect(
      restartArguments({
        main: "/$bunfs/root/board-engine",
        argv: ["bun", "/$bunfs/root/board-engine", "--version"],
        execArgv: [],
      }),
    ).toEqual(["--version"]);
  });
});

describe("applyMemorySettings", () => {
  let dir: string;
  let script: string;

  beforeAll(async () => {
    dir = await tempDir();
    script = join(dir, "start.ts");
    // Prints its process id and settings before and after the restart.
    await writeFile(
      script,
      [
        `import { applyMemorySettings } from ${JSON.stringify(join(import.meta.dir, "memory-settings.ts"))};`,
        "const names = ['BUN_JSC_useFTLJIT', 'MIMALLOC_PURGE_DELAY'];",
        "const line = () => JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: names.map((n) => process.env[n] ?? null) });",
        "console.log(line());",
        "applyMemorySettings();",
        "console.log(line());",
      ].join("\n"),
    );
  });

  afterAll(async () => {
    await removeDir(dir);
  });

  async function run(env: Record<string, string>) {
    const base = { ...process.env };
    for (const name of Object.keys(MEMORY_SETTINGS)) delete base[name];
    const child = Bun.spawn([process.execPath, script, "a", "b c"], {
      env: { ...base, ...env },
      stdout: "pipe",
      stderr: "inherit",
    });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { pid: number; args: string[]; env: (string | null)[] });
  }

  test("restarts the same process once with the settings and the same arguments", async () => {
    const [before, restarted, after, ...more] = await run({});
    expect(before).toEqual({ pid: before?.pid as number, args: ["a", "b c"], env: [null, null] });
    // The restarted process prints its first line again, then returns from applyMemorySettings.
    expect(restarted).toEqual({ pid: before?.pid as number, args: ["a", "b c"], env: ["0", "0"] });
    expect(after).toEqual(restarted);
    expect(more).toEqual([]);
  });

  test("doesn't restart when the settings are set", async () => {
    const lines = await run({ BUN_JSC_useFTLJIT: "1", MIMALLOC_PURGE_DELAY: "5" });
    expect(lines.map((l) => l.env)).toEqual([
      ["1", "5"],
      ["1", "5"],
    ]);
  });
});
