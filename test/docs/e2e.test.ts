import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

const checklistFile = "docs/e2e.md";
const checklist = read(checklistFile);
const plan = read("docs/implementation-plan.md");

/** Milestones the checklist must cover: M0, M1 and M14 have no manual checks. */
const milestones = Array.from({ length: 17 }, (_, i) => i + 2).filter((n) => n !== 14);

/** Milestone titles from plan §3 headings (`### M5: Agent dispatch`). */
function planTitles(): Map<number, string> {
  const titles = new Map<number, string>();
  for (const m of plan.matchAll(/^### M(\d+): (.+)$/gm)) titles.set(Number(m[1]), m[2] ?? "");
  return titles;
}

/** The text of the checklist section `## M<n>: …`, up to the next `## ` heading. */
function section(n: number): string {
  const start = checklist.search(new RegExp(`^## M${n}: `, "m"));
  if (start < 0) return "";
  const rest = checklist.slice(start + 1);
  const end = rest.search(/^## /m);
  return end < 0 ? rest : rest.slice(0, end);
}

/** Checklist items (`- [ ] …` with their continuation lines) of a section. */
function items(text: string): string[] {
  return [...text.matchAll(/^- \[ \][\s\S]*?(?=^- \[ \]|^## |^---$|(?![\s\S]))/gm)].map(
    (m) => m[0],
  );
}

/** Clause tags such as `[M5-c]` in a piece of text. */
const tags = (text: string) => [...text.matchAll(/`\[(M\d+-[a-z])\]`/g)].map((m) => m[1] ?? "");

/** Clause ids from the first column of the Coverage table. */
function coverageClauses(): string[] {
  const coverage = checklist.slice(checklist.indexOf("## Coverage"));
  return [...coverage.matchAll(/^\| (M\d+-[a-z]) \|/gm)].map((m) => m[1] ?? "");
}

/** GitHub-style heading anchor. */
const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} -]/gu, "")
    .replace(/ /g, "-");

describe("docs/e2e.md", () => {
  test("has a section for every milestone from M2 with manual checks, titled as in plan §3", () => {
    const titles = planTitles();
    for (const n of milestones) {
      const title = titles.get(n);
      expect({ milestone: n, inPlan: title !== undefined }).toEqual({ milestone: n, inPlan: true });
      expect(checklist).toContain(`\n## M${n}: ${title}\n`);
    }
  });

  test("every milestone section has checklist items", () => {
    for (const n of milestones)
      expect({ milestone: n, items: items(section(n)).length > 0 }).toEqual({
        milestone: n,
        items: true,
      });
  });

  test("the Coverage table lists clauses for every milestone, each once", () => {
    const clauses = coverageClauses();
    expect(new Set(clauses).size).toBe(clauses.length);
    for (const n of milestones)
      expect({ milestone: n, listed: clauses.some((c) => c.startsWith(`M${n}-`)) }).toEqual({
        milestone: n,
        listed: true,
      });
  });

  test("every clause in the Coverage table is tagged on an item of its milestone", () => {
    for (const clause of coverageClauses()) {
      const n = Number(clause.slice(1, clause.indexOf("-")));
      const tagged = items(section(n)).some((item) => tags(item).includes(clause));
      expect({ clause, tagged }).toEqual({ clause, tagged: true });
    }
  });

  test("every tag on an item is a clause in the Coverage table", () => {
    const clauses = coverageClauses();
    for (const n of milestones)
      for (const item of items(section(n)))
        for (const tag of tags(item)) {
          expect({ tag, listed: clauses.includes(tag) }).toEqual({ tag, listed: true });
          expect({ tag, inOwnSection: tag.startsWith(`M${n}-`) }).toEqual({
            tag,
            inOwnSection: true,
          });
        }
  });

  test("every relative link resolves", () => {
    const anchors = new Set(
      [...checklist.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1] ?? "")),
    );
    const targets = [...checklist.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? "");
    const relative = targets.filter((t) => !/^[a-z]+:/i.test(t));
    expect(relative.length).toBeGreaterThan(0);
    for (const target of relative) {
      const [file = "", anchor] = target.split("#");
      if (file === "") {
        expect({ target, exists: anchors.has(anchor ?? "") }).toEqual({ target, exists: true });
        continue;
      }
      const path = join(root, dirname(checklistFile), file);
      expect({ target, exists: existsSync(path) }).toEqual({ target, exists: true });
    }
  });

  test("is linked from README.md and the plan's testing strategy", () => {
    expect(read("README.md")).toContain("](docs/e2e.md)");
    expect(plan).toContain("](e2e.md)");
  });
});
