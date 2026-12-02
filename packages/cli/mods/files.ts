/**
 * Copying the mod folders into the app's `mods/` and taking them out again.
 *
 * Install copies rather than symlinks: the app reloads a mod in place when
 * one of its files is saved, but not through a symlink, so a copy that
 * install refreshes picks up an update without reopening anything.
 */
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

/** Files the app writes into a mod's folder when it loads it. */
export function isAppWritten(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? path;
  return name === "jsconfig.json" || name.endsWith(".d.ts");
}

/** Whether a file of a mod's source folder is part of the mod (not a test, type file or hidden). */
export function isModFile(path: string): boolean {
  const parts = path.split(/[\\/]/);
  if (parts.some((p) => p.startsWith(".") || p === "node_modules")) return false;
  const name = parts[parts.length - 1] ?? "";
  if (isAppWritten(name)) return false;
  return !name.endsWith(".ts") && !name.endsWith(".tsx") && !/\.test\.[cm]?js$/.test(name);
}

/** Every file under `dir`, relative to it with `/`, sorted. */
async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (sub: string) => {
    for (const entry of await readdir(join(dir, sub), { withFileTypes: true })) {
      const path = sub === "" ? entry.name : `${sub}/${entry.name}`;
      if (entry.isDirectory()) await visit(path);
      else out.push(path);
    }
  };
  await visit("");
  return out.sort();
}

/** The mods to install from `modsDir`: folders named `board-*` with a `mod.json`. */
export async function sourceMods(modsDir: string): Promise<string[]> {
  const entries = await readdir(modsDir, { withFileTypes: true });
  return entries
    .filter(
      (e) =>
        e.isDirectory() &&
        e.name.startsWith("board-") &&
        existsSync(join(modsDir, e.name, "mod.json")),
    )
    .map((e) => e.name)
    .sort();
}

/** A mod's files, by path relative to its folder. */
export async function modFiles(source: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const path of await walk(source)) {
    if (isModFile(path)) files.set(path, await readFile(join(source, path)));
  }
  return files;
}

/** What is at `path`: nothing, a symlink (and where it points), a folder or a file. */
export async function entryAt(
  path: string,
): Promise<
  { kind: "none" } | { kind: "symlink"; target: string } | { kind: "dir" } | { kind: "file" }
> {
  const stat = await lstat(path).catch(() => null);
  if (stat === null) return { kind: "none" };
  if (stat.isSymbolicLink()) return { kind: "symlink", target: await readlink(path) };
  return stat.isDirectory() ? { kind: "dir" } : { kind: "file" };
}

/**
 * Writes `files` into `target`, only those missing or different (so the app
 * reloads only on a real change), and removes `stale` paths that an earlier
 * install wrote and the mod no longer has. Returns the paths written.
 */
export async function syncFolder(
  target: string,
  files: ReadonlyMap<string, Buffer>,
  stale: readonly string[],
): Promise<string[]> {
  const written: string[] = [];
  for (const [path, data] of files) {
    const file = join(target, path);
    const current = await readFile(file).catch(() => null);
    if (current?.equals(data)) continue;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    written.push(path);
  }
  for (const path of stale) {
    if (files.has(path)) continue;
    await rm(join(target, path), { force: true });
    await removeEmptyDirs(target, dirname(join(target, path)));
  }
  return written;
}

/** Removes `from` and its parents up to (not including) `root` while they are empty. */
async function removeEmptyDirs(root: string, from: string): Promise<void> {
  let dir = from;
  while (dir.startsWith(root + sep) || dir === root) {
    if (dir === root) return;
    const left = await readdir(dir).catch(() => null);
    if (left === null || left.length > 0) return;
    await rmdir(dir);
    dir = dirname(dir);
  }
}

/**
 * Takes an installed mod out: the files install wrote and the ones the app
 * wrote beside them, then the folders left empty, the mod's own included.
 * Returns the files left behind (someone else's), relative to the folder.
 */
export async function removeFolder(target: string, files: readonly string[]): Promise<string[]> {
  if ((await entryAt(target)).kind !== "dir") return [];
  for (const path of files) await rm(join(target, path), { force: true });
  for (const path of await walk(target)) {
    if (isAppWritten(path)) await rm(join(target, path), { force: true });
  }
  // Empty folders, deepest first, then the mod's own.
  const dirs: string[] = [];
  const visit = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        await visit(join(dir, entry.name));
        dirs.push(join(dir, entry.name));
      }
    }
  };
  await visit(target);
  for (const dir of dirs) {
    if ((await readdir(dir)).length === 0) await rmdir(dir);
  }
  const left = await walk(target);
  if (left.length === 0) await rmdir(target);
  return left.map((p) => relative(target, join(target, p)).split(sep).join("/"));
}
