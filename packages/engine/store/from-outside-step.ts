/**
 * Data format 2 to 3 (§4.6, §14.7): the tickets imported from GitHub before
 * tickets recorded whose text they are. Nothing in the data folder says who
 * wrote their issues, so each gets `from_outside: unknown` and waits: until
 * the sync has read its issue, or the person accepts it. It runs before
 * anything else of the engine, so no run starts on one in between.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { isNotFound } from "./keys.ts";
import type { DataFolder } from "./layout.ts";

export async function markImportedTickets({ folder }: { folder: DataFolder }): Promise<void> {
  for (const slug of await names(folder.projects)) {
    const exported = await exportedKeys(join(folder.runtime, "sync", `${slug}.json`));
    for (const name of await names(folder.tickets(slug))) {
      if (!name.endsWith(".md") || exported.has(name.slice(0, -3))) continue;
      const path = join(folder.tickets(slug), name);
      const text = await readFile(path, "utf8");
      const marked = markImported(text);
      if (marked !== text) await writeFileAtomic(path, marked);
    }
  }
}

/**
 * A ticket file with the mark, when its front matter has an `external`. As
 * text, so a file with a mistake in it, which the person may still fix, gets
 * it too.
 */
export function markImported(text: string): string {
  const found = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?^---[ \t]*\r?$/m.exec(text);
  if (found?.index !== 0) return text;
  const front = found[0];
  if (/^from_outside[ \t]*:/m.test(front)) return text;
  const external = /^external[ \t]*:(?![ \t]*(?:null|~)?[ \t]*(?:#.*)?\r?\n(?![ \t]))/m.exec(front);
  if (!external) return text;
  const eol = front.includes("\r\n") ? "\r\n" : "\n";
  return `${text.slice(0, external.index)}from_outside: unknown${eol}${text.slice(external.index)}`;
}

/** The tickets whose issues the project's link made: the board's own. */
async function exportedKeys(record: string): Promise<Set<string>> {
  try {
    const { link } = JSON.parse(await readFile(record, "utf8")) as {
      link?: { exported?: unknown };
    };
    return new Set(Array.isArray(link?.exported) ? link.exported.map(String) : []);
  } catch {
    // No record, or one that can't be read: none is known to be the board's.
    return new Set();
  }
}

async function names(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => !name.startsWith("."));
  } catch (error) {
    if (isNotFound(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw error;
  }
}
