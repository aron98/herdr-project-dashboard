import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** The glyph of each inbox kind, from the table in the spec's §3.1 (Level 1: Inbox). */
export async function specInboxGlyphs(): Promise<Record<string, string>> {
  const spec = await readFile(join(import.meta.dir, "../../docs/spec.md"), "utf8");
  const table = spec.split("| Kind | Glyph | When |")[1]?.split("\n\n")[0] ?? "";
  return Object.fromEntries(
    [...table.matchAll(/^\| `(\w+)` \| `([^`]+)` \|/gm)].map((m) => [m[1], m[2]]),
  );
}
