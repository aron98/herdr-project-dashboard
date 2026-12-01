/**
 * Builds the mods' shared files (plan §1). Mods can't import from outside
 * their folder at run time, so every mod folder (one with a `mod.json`) gets
 * a `lib/` with:
 *
 * - `contract.js`: JSDoc types and constants generated from `packages/core`;
 * - the shared modules from `mods/shared/` (the engine client and its wiring).
 *
 * The files are committed, so a checkout's mods work as they are;
 * `mods/build.test.ts` fails when they are out of date.
 *
 *   bun run build:mods            write them
 *   bun run build:mods --check    only report what's out of date
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import * as core from "@herdr-board/core";
import { generateContract } from "@herdr-board/core/contract";

export const MODS_DIR = import.meta.dir;
export const SHARED_DIR = join(MODS_DIR, "shared");
/** Where the generated files go inside each mod. */
export const LIB = "lib";

const GENERATOR = "mods/build.ts";

/** The mod folders: those with a `mod.json`. */
export async function modFolders(modsDir: string = MODS_DIR): Promise<string[]> {
  const entries = await readdir(modsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && existsSync(join(modsDir, entry.name, "mod.json")))
    .map((entry) => join(modsDir, entry.name))
    .sort();
}

/** Every file of a mod's `lib/`, by name, as the build writes it. */
export async function libFiles(sharedDir: string = SHARED_DIR): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  files.set("contract.js", generateContract(core, { generator: GENERATOR }));
  for (const name of (await readdir(sharedDir)).sort()) {
    if (!name.endsWith(".js") || name.endsWith(".test.js") || name === "contract.js") continue;
    const text = await readFile(join(sharedDir, name), "utf8");
    files.set(name, `// Copied by ${GENERATOR} from mods/shared/${name}; do not edit.\n${text}`);
  }
  return files;
}

/**
 * The generated files that are missing or differ, relative to `modsDir`:
 * each mod's `lib/` files, and the shared folder's own `contract.js`, which
 * the shared modules' types refer to.
 */
export async function outdated(modsDir: string = MODS_DIR, sharedDir: string = SHARED_DIR) {
  const files = await libFiles(sharedDir);
  const stale: string[] = [];
  const contract = join(sharedDir, "contract.js");
  if (!existsSync(contract) || (await readFile(contract, "utf8")) !== files.get("contract.js")) {
    stale.push(relative(modsDir, contract));
  }
  for (const mod of await modFolders(modsDir)) {
    for (const [name, text] of files) {
      const path = join(mod, LIB, name);
      const current = existsSync(path) ? await readFile(path, "utf8") : undefined;
      if (current !== text) stale.push(relative(modsDir, path));
    }
  }
  return stale;
}

/** Writes every mod's `lib/`. Returns the files it changed, relative to `modsDir`. */
export async function build(modsDir: string = MODS_DIR, sharedDir: string = SHARED_DIR) {
  const files = await libFiles(sharedDir);
  const stale = await outdated(modsDir, sharedDir);
  for (const path of stale) {
    const name = path.split("/").at(-1) as string;
    await mkdir(join(modsDir, path, ".."), { recursive: true });
    await writeFile(join(modsDir, path), files.get(name) as string);
  }
  return stale;
}

if (import.meta.main) {
  if (process.argv.includes("--check")) {
    const stale = await outdated();
    for (const path of stale) console.log(`out of date: mods/${path}`);
    if (stale.length > 0) {
      console.log("run: bun run build:mods");
      process.exit(1);
    }
  } else {
    const changed = await build();
    for (const path of changed) console.log(`wrote mods/${path}`);
    if (changed.length === 0) console.log("the mods' lib/ folders are up to date");
  }
}
