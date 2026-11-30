import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

/** Relative Markdown link targets, without anchors. */
function relativeLinks(markdown: string): string[] {
  const targets = [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? "");
  return targets
    .filter((t) => !/^[a-z]+:/i.test(t) && !t.startsWith("#"))
    .map((t) => t.split("#")[0] ?? "");
}

describe("AGENTS.md", () => {
  const agents = read("AGENTS.md");

  test("every relative link points to an existing file", () => {
    const links = relativeLinks(agents);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links)
      expect({ link, exists: existsSync(join(root, link)) }).toEqual({ link, exists: true });
  });

  test("every `bun run` script it names exists in package.json", () => {
    const scripts = Object.keys(JSON.parse(read("package.json")).scripts ?? {});
    const named = [...agents.matchAll(/bun run ([a-z:-]+)/g)].map((m) => m[1] ?? "");
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) expect(scripts).toContain(name);
  });

  test("names every documented layout path that exists", () => {
    for (const dir of [
      "packages/core",
      "packages/engine",
      "packages/cli",
      "packages/web",
      "mods",
      "omac",
      "prompts",
      "test/fixtures",
      "test/fake-runtime",
    ]) {
      expect(agents).toContain(`\`${dir}/\``);
      expect(existsSync(join(root, dir))).toBe(true);
    }
  });

  test("is linked from README.md", () => {
    expect(relativeLinks(read("README.md"))).toContain("AGENTS.md");
  });
});
