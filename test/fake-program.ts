/**
 * Fake programs (`hc`, `ssh`, pretend engines) for tests that run real
 * scripts. macOS checks every new executable file the first time it runs,
 * which takes a quarter of a second alone and seconds on a busy machine,
 * even when a file with the same text ran before. So each distinct text is
 * one file, kept in `node_modules/.cache` between runs, and tests get links
 * to it: a link to a file that ran before starts in a few milliseconds.
 */
import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, realpath, rename, rm, symlink } from "node:fs/promises";
import { join, sep } from "node:path";

const STORE = join(import.meta.dir, "..", "node_modules", ".cache", "board-fake-programs");

/**
 * Puts a program with `text` at `path`, in place of what is there. It is a
 * link to a read-only file: replace it with another call, never by writing to
 * it. For texts that are the same on every run (no temporary paths).
 */
export async function fakeProgram(path: string, text: string): Promise<void> {
  const stored = await store(text);
  await rm(path, { force: true });
  await symlink(stored, path);
}

/**
 * Copies `from` to `to` as `scp` does. A fake program arrives as a hard link
 * to its stored file, already executable; any other file as a plain copy,
 * which isn't.
 */
export async function copyFile(from: string, to: string): Promise<void> {
  const source = await realpath(from);
  await rm(to, { force: true });
  if (source.startsWith((await realpath(STORE).catch(() => STORE)) + sep)) {
    try {
      return await link(source, to);
    } catch (error) {
      // The temporary folder is on another disk.
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    }
  }
  await Bun.write(to, Bun.file(source));
}

/** The stored file with `text`, written unless it is there. */
async function store(text: string): Promise<string> {
  const path = join(STORE, new Bun.CryptoHasher("sha256").update(text).digest("hex"));
  if ((await readFile(path, "utf8").catch(() => undefined)) === text) return path;
  await mkdir(STORE, { recursive: true });
  // Renamed into place, so another test process never runs half a file.
  const written = `${path}.${randomUUID()}`;
  await Bun.write(written, text);
  await chmod(written, 0o555);
  await rename(written, path);
  return path;
}
