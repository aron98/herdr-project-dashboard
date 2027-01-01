import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../../package.json" with { type: "json" };
import playwright from "../../packages/web/playwright.config.ts";

const root = join(import.meta.dir, "..", "..");

interface Job {
  if?: string;
  needs?: string[];
  strategy?: { matrix: { browser: string[] } };
  steps: { run?: string }[];
}
interface Workflow {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const ci = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as Workflow;

function job(name: string): Job {
  const found = ci.jobs[name];
  if (!found) throw new Error(`no job ${name}`);
  return found;
}

/** The `run:` commands of a job's steps, in order. */
const runs = (name: string) => job(name).steps.flatMap((step) => step.run?.trim() ?? []);

describe("CI workflow", () => {
  test("runs on every pull request", () => {
    expect(Object.keys(ci.on)).toContain("pull_request");
  });

  test("runs lint, typecheck and tests, in that order", () => {
    const order = ["bun run lint", "bun run typecheck", "bun test"];
    expect(runs("checks").filter((command) => order.includes(command))).toEqual(order);
  });

  test("runs the Playwright suite in every browser of its config", () => {
    const browsers = job("web").strategy?.matrix.browser ?? [];
    const configured = (playwright.projects ?? []).map((p) => p.name ?? "");
    expect(configured.length).toBeGreaterThan(0);
    expect(configured.filter((name) => !browsers.some((b) => name.startsWith(`${b}-`)))).toEqual(
      [],
    );
    expect(runs("web").slice(-2)).toEqual([
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub's own syntax
      "bunx playwright install --with-deps ${{ matrix.browser }}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub's own syntax
      'bun run test:web --project "${{ matrix.browser }}-*"',
    ]);
  });

  test("the required check waits for every other job, and passes only when all did", () => {
    const others = Object.keys(ci.jobs).filter((name) => name !== "ci");
    expect([...(job("ci").needs ?? [])].sort()).toEqual(others.sort());
    expect(job("ci").if).toBe("always()");
    const [gate, ...rest] = runs("ci");
    expect(rest).toEqual([]);
    /** What the gate says when the jobs ended so. */
    const passes = (results: Record<string, string>) => {
      const command = (gate ?? "").replace(
        /\$\{\{ needs\.(\w+)\.result \}\}/g,
        (_, name: string) => results[name] ?? "",
      );
      return Bun.spawnSync(["bash", "-e", "-c", command]).exitCode === 0;
    };
    const all = Object.fromEntries(others.map((name) => [name, "success"]));
    expect(passes(all)).toBe(true);
    for (const name of others) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(passes({ ...all, [name]: result })).toBe(false);
      }
    }
  });

  test("test:web runs Playwright with the web board's config", () => {
    expect(packageJson.scripts["test:web"]).toBe(
      "playwright test -c packages/web/playwright.config.ts",
    );
  });
});
