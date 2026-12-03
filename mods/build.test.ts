import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, libFiles, modFolders, outdated } from "./build.ts";

describe("the committed mods", () => {
  test("have up-to-date lib/ folders and contract (run: bun run build:mods)", async () => {
    expect(await outdated()).toEqual([]);
  });

  test("every mod gets the contract and the shared modules", async () => {
    const names = [...(await libFiles()).keys()].sort();
    expect(names).toEqual([
      "board-agent.js",
      "board-client.js",
      "board-io.js",
      "board-toasts.js",
      "contract.js",
    ]);
    expect((await modFolders()).length).toBeGreaterThan(0);
  });
});

describe("build", () => {
  let mods: string;
  beforeEach(async () => {
    mods = await mkdtemp(join(tmpdir(), "herdr-board-mods-"));
    await mkdir(join(mods, "shared"));
    await writeFile(join(mods, "shared", "a.js"), "export const a = 1;\n");
    await writeFile(join(mods, "shared", "a.test.js"), "test\n");
    await mkdir(join(mods, "board-x"));
    await writeFile(join(mods, "board-x", "mod.json"), "{}");
    await mkdir(join(mods, "not-a-mod"));
  });
  afterEach(() => rm(mods, { recursive: true, force: true }));

  test("writes lib/ into mod folders only, then has nothing left to do", async () => {
    const shared = join(mods, "shared");
    expect(await build(mods, shared)).toEqual([
      "shared/contract.js",
      "board-x/lib/contract.js",
      "board-x/lib/a.js",
    ]);
    const copy = await readFile(join(mods, "board-x/lib/a.js"), "utf8");
    expect(copy).toBe(
      "// Copied by mods/build.ts from mods/shared/a.js; do not edit.\nexport const a = 1;\n",
    );
    expect(await readFile(join(mods, "board-x/lib/contract.js"), "utf8")).toContain(
      "@typedef {object} Ticket",
    );
    expect(await outdated(mods, shared)).toEqual([]);

    await writeFile(join(shared, "a.js"), "export const a = 2;\n");
    expect(await outdated(mods, shared)).toEqual(["board-x/lib/a.js"]);
  });
});
