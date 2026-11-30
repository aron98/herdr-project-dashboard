import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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

  test("every repository path it mentions exists", () => {
    const repoPath = /`((?:packages|mods|omac|prompts|test|docs|\.github)(?:\/[\w.-]+)*\/?)`/g;
    const paths = [...new Set([...agents.matchAll(repoPath)].map((m) => m[1] ?? ""))];
    expect(paths).toContain("packages/core/");
    for (const path of paths)
      expect({ path, exists: existsSync(join(root, path)) }).toEqual({ path, exists: true });
  });

  test("its layout table covers every top-level package and folder", () => {
    const layout = agents.slice(
      agents.indexOf("## Repository layout"),
      agents.indexOf("## Commands"),
    );
    const rows = [...layout.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1] ?? "");
    const packages = readdirSync(join(root, "packages")).map((name) => `packages/${name}/`);
    const testDirs = readdirSync(join(root, "test"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `test/${entry.name}/`);
    for (const dir of [...packages, ...testDirs, "mods/", "omac/", "prompts/", "docs/"])
      expect(rows).toContain(dir);
  });

  test("is linked from README.md", () => {
    expect(relativeLinks(read("README.md"))).toContain("AGENTS.md");
  });
});
