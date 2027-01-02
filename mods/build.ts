/**
 * Builds the mods' shared files (plan §1). Mods can't import from outside
 * their folder at run time, so every mod folder (one with a `mod.json`) gets
 * a `lib/` with:
 *
 * - `contract.js`: JSDoc types and constants generated from `packages/core`;
 * - the shared modules from `mods/shared/` (the engine client and its wiring);
 * - for the mods that ask in {@link MOD_BUNDLES}, parts of `packages/core`
 *   bundled with what they import (the ticket dialog's rules for
 *   `board-ticket`, the workflow editor's model for `board-workflow`),
 *   next to a `.d.ts` that gives them their types.
 *
 * The files are committed, so a checkout's mods work as they are;
 * `mods/build.test.ts` fails when they are out of date.
 *
 *   bun run build:mods            write them
 *   bun run build:mods --check    only report what's out of date
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import * as core from "@herdr-board/core";
import { generateContract } from "@herdr-board/core/contract";

export const MODS_DIR = import.meta.dir;
export const SHARED_DIR = join(MODS_DIR, "shared");
/** Where the generated files go inside each mod. */
export const LIB = "lib";

const GENERATOR = "mods/build.ts";

/** A part of `packages/core` bundled into a mod's `lib/` (as `<name>.js` and `<name>.d.ts`). */
export interface Bundle {
  name: string;
  /** The entry, by its export of `@herdr-board/core` (`@herdr-board/core/workflow-editor`). */
  module: string;
}

const RUN_ACTIONS: Bundle = { name: "run-actions", module: "@herdr-board/core/run-actions" };

const ACCOUNT_VIEWS: Bundle = {
  name: "account-views",
  module: "@herdr-board/core/account-views",
};

const VIEW_ACTIONS: Bundle = { name: "view-actions", module: "@herdr-board/core/view-actions" };

const SETTINGS_LAYOUT: Bundle = {
  name: "settings-layout",
  module: "@herdr-board/core/settings-layout",
};

const CHAT_VIEWS: Bundle = { name: "chat-views", module: "@herdr-board/core/chat-views" };

/** The bundles each mod gets, by mod folder name. */
export const MOD_BUNDLES: Readonly<Record<string, readonly Bundle[]>> = {
  "board-inbox": [RUN_ACTIONS, ACCOUNT_VIEWS, VIEW_ACTIONS, CHAT_VIEWS],
  "board-pulse": [ACCOUNT_VIEWS],
  "board-settings": [RUN_ACTIONS, ACCOUNT_VIEWS, VIEW_ACTIONS, SETTINGS_LAYOUT],
  "board-ticket": [
    { name: "ticket-dialog", module: "@herdr-board/core/ticket-dialog" },
    VIEW_ACTIONS,
  ],
  "board-view": [VIEW_ACTIONS, CHAT_VIEWS],
  "board-workflow": [{ name: "workflow-editor", module: "@herdr-board/core/workflow-editor" }],
};

/** A bundle's files: the code, and types that point at its source for `tsc`. */
export async function bundleFiles(bundle: Bundle): Promise<Map<string, string>> {
  const result = await Bun.build({
    entrypoints: [Bun.resolveSync(bundle.module, MODS_DIR)],
    target: "browser",
    format: "esm",
    minify: true,
  });
  const output = result.outputs[0];
  if (!result.success || output === undefined) {
    throw new Error(`can't bundle ${bundle.module}: ${result.logs.join("\n")}`);
  }
  const header = `// Bundled by ${GENERATOR} from ${bundle.module}; do not edit.\n`;
  return new Map([
    [`${bundle.name}.js`, header + (await output.text())],
    [`${bundle.name}.d.ts`, `${header}export * from "${bundle.module}";\n`],
  ]);
}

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
  return [...(await staleFiles(modsDir, sharedDir)).keys()];
}

/** The generated files that are missing or differ, by path relative to `modsDir`, with their text. */
async function staleFiles(modsDir: string, sharedDir: string): Promise<Map<string, string>> {
  const files = await libFiles(sharedDir);
  const stale = new Map<string, string>();
  const contract = join(sharedDir, "contract.js");
  const contractText = files.get("contract.js") as string;
  if (!existsSync(contract) || (await readFile(contract, "utf8")) !== contractText) {
    stale.set(relative(modsDir, contract), contractText);
  }
  const bundles = new Map<string, Map<string, string>>();
  for (const mod of await modFolders(modsDir)) {
    const modFiles = new Map(files);
    for (const bundle of MOD_BUNDLES[basename(mod)] ?? []) {
      if (!bundles.has(bundle.name)) bundles.set(bundle.name, await bundleFiles(bundle));
      for (const [name, text] of bundles.get(bundle.name) ?? []) modFiles.set(name, text);
    }
    for (const [name, text] of modFiles) {
      const path = join(mod, LIB, name);
      const current = existsSync(path) ? await readFile(path, "utf8") : undefined;
      if (current !== text) stale.set(relative(modsDir, path), text);
    }
  }
  return stale;
}

/** Writes every mod's `lib/`. Returns the files it changed, relative to `modsDir`. */
export async function build(modsDir: string = MODS_DIR, sharedDir: string = SHARED_DIR) {
  const stale = await staleFiles(modsDir, sharedDir);
  for (const [path, text] of stale) {
    await mkdir(join(modsDir, path, ".."), { recursive: true });
    await writeFile(join(modsDir, path), text);
  }
  return [...stale.keys()];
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
