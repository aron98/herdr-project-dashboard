/**
 * Atomic writes (§5.6): a file is written to a temporary file in the same
 * folder, flushed to disk, then renamed over the target. Readers, and the
 * engine after a crash, see either the old file or the new one, never a part.
 */
import { randomBytes } from "node:crypto";
import { copyFile, lstat, open, readdir, readlink, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Suffix of temporary files; a crash can leave them behind, so start-up removes them. */
export const TEMP_SUFFIX = ".board-tmp";

/** Whether a file name is one of {@link writeFileAtomic}'s temporary files. */
export function isTempFile(name: string): boolean {
  return name.startsWith(".") && name.endsWith(TEMP_SUFFIX);
}

/**
 * Writes `data` to `path` atomically. The folder must exist. The file gets
 * `0644` less the umask, or exactly `mode` when it is given (`0600` for secrets).
 */
export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  mode?: number,
): Promise<void> {
  const dir = dirname(path);
  const temp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}${TEMP_SUFFIX}`);
  try {
    const file = await open(temp, "wx", mode ?? 0o644);
    try {
      if (mode !== undefined) await file.chmod(mode);
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  await syncDir(dir);
}

/** Flushes a folder's entries, so a rename survives a power cut. Not every system allows it. */
async function syncDir(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } catch {
    // Some systems can't open or flush a folder; the rename is still atomic.
  } finally {
    await handle?.close();
  }
}

/**
 * Removes temporary files left by an interrupted write anywhere under `root`.
 * `.git` folders aren't entered. Returns the paths removed.
 */
export async function removeTempFiles(root: string): Promise<string[]> {
  const removed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".git") await walk(path);
      } else if (entry.isFile() && isTempFile(entry.name)) {
        await rm(path, { force: true });
        removed.push(path);
      }
    }
  };
  await walk(resolve(root));
  return removed;
}

/**
 * Removes the temporary files an interrupted {@link writeFileAtomic} of
 * `path` can leave next to it (`.<name>.*.board-tmp`). Returns the paths removed.
 */
export async function removeTempFilesOf(path: string): Promise<string[]> {
  const dir = dirname(path);
  const prefix = `.${basename(path)}.`;
  const removed: string[] = [];
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return removed;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !isTempFile(name)) continue;
    await rm(join(dir, name), { force: true });
    removed.push(join(dir, name));
  }
  return removed;
}

/**
 * The file a write to `path` should replace: `path` itself, or the file its
 * symbolic links lead to (even one not there yet), so a write keeps the link.
 */
export async function linkTarget(path: string): Promise<string> {
  let current = resolve(path);
  for (let hops = 0; hops < 40; hops++) {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return current;
      throw error;
    }
    if (!info.isSymbolicLink()) return current;
    current = resolve(dirname(current), await readlink(current));
  }
  throw new Error(`${path}: too many levels of symbolic links`);
}

/** The permission bits of the file at `path`, or `undefined` when there is none. */
export async function fileMode(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mode & 0o7777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Copies `source` to `target` through a temporary file next to it, flushed
 * to disk, so a copy cut short is never taken for a whole one.
 */
export async function copyFileWhole(source: string, target: string): Promise<void> {
  const dir = dirname(target);
  const temp = join(dir, `.${basename(target)}.${randomBytes(6).toString("hex")}${TEMP_SUFFIX}`);
  try {
    await copyFile(source, temp);
    const file = await open(temp, "r");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  await syncDir(dir);
}
