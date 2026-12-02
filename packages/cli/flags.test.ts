/**
 * Every `boolean` option of every `board` command is in `BOOLEAN_OPTIONS`,
 * so `globalFlags` never takes the argument after it (`--json`, `--help`)
 * as its value (D55).
 */
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { BOOLEAN_OPTIONS, globalFlags } from "./main.ts";

/** The `name: "boolean"` entries of the flag specs in the CLI's source. */
async function booleanFlags(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    if (relative(dir, path).split("/").includes("node_modules")) continue;
    const text = await readFile(path, "utf8");
    for (const m of text.matchAll(/["']?([a-z][a-z0-9-]*)["']?\s*:\s*"boolean"/g)) {
      found.set(`--${m[1]}`, relative(dir, path));
    }
  }
  return found;
}

describe("BOOLEAN_OPTIONS", () => {
  test("lists every boolean option of every command, and nothing else", async () => {
    const flags = await booleanFlags(import.meta.dir);
    // The scan finds the options it should.
    expect(flags.has("--yes")).toBe(true);
    for (const [flag, file] of flags) {
      expect({ flag, file, listed: BOOLEAN_OPTIONS.has(flag) }).toEqual({
        flag,
        file,
        listed: true,
      });
    }
    expect([...BOOLEAN_OPTIONS].sort()).toEqual([...flags.keys()].sort());
  });

  test("--json and --help after any of them are still read", () => {
    for (const flag of BOOLEAN_OPTIONS) {
      expect(globalFlags(["mods", "install", flag, "--json"])).toEqual({
        rest: ["mods", "install", flag],
        json: true,
        help: false,
      });
      expect(globalFlags(["mods", "install", flag, "--help"]).help).toBe(true);
      expect(globalFlags(["mods", "install", flag, "-h"]).help).toBe(true);
    }
  });
});
