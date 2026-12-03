import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../../package.json" with { type: "json" };

const root = join(import.meta.dir, "..", "..");
const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");

/** The `run:` commands of the workflow's steps, in order. */
function runs(workflow: string): string[] {
  return [...workflow.matchAll(/^\s+run: (.+)$/gm)].map((m) => (m[1] ?? "").trim());
}

describe("CI workflow", () => {
  test("runs on every pull request", () => {
    expect(ci).toMatch(/^on:\n(?:\s+.*\n)*?\s+pull_request:/m);
  });

  test("runs lint, typecheck, tests and the Playwright suite, in that order", () => {
    const steps = runs(ci);
    const order = [
      "bun run lint",
      "bun run typecheck",
      "bun test",
      "bunx playwright install --with-deps chromium firefox webkit",
      "bun run test:web",
    ].map((command) => steps.indexOf(command));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("test:web runs Playwright with the web board's config", () => {
    expect(packageJson.scripts["test:web"]).toBe(
      "playwright test -c packages/web/playwright.config.ts",
    );
  });
});
