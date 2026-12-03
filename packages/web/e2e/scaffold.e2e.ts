/** The web board's shell loads in every browser and viewport, under its CSP (§3.4, §15). */
import { expect, type Page, test } from "@playwright/test";

/** Collects what the browser reports as broken: CSP violations, errors, failed requests. */
function watchProblems(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("requestfailed", (request) => problems.push(`request failed: ${request.url()}`));
  return problems;
}

test("the shell renders at /, asking to sign in first", async ({ page }) => {
  const problems = watchProblems(page);
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await expect(page).toHaveTitle("Herdr Board");
  await expect(page.getByTestId("page")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
  // The session check is a 401, which the browser reports as a console error.
  expect(problems.filter((p) => !p.includes("401"))).toEqual([]);
});

test("the page is served with the strict Content-Security-Policy", async ({ page }) => {
  const response = await page.goto("/");
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("script-src 'self'");
  expect(policy).toContain("style-src 'self'");
  expect(policy).not.toContain("unsafe");
});

test("the CSP blocks inline scripts", async ({ page }) => {
  await page.goto("/");
  const violations = await page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const seen: string[] = [];
        document.addEventListener("securitypolicyviolation", (event) => {
          seen.push(event.violatedDirective);
        });
        const script = document.createElement("script");
        script.textContent = "window.__inlineRan = true;";
        document.body.append(script);
        setTimeout(() => resolve(seen), 200);
      }),
  );
  expect(violations.some((d) => d.startsWith("script-src"))).toBe(true);
  expect(await page.evaluate(() => "__inlineRan" in window)).toBe(false);
});

test("only the board's own origin is contacted", async ({ page, baseURL }) => {
  const origins = new Set<string>();
  page.on("request", (request) => origins.add(new URL(request.url()).origin));
  await page.goto("/");
  await expect(page.getByTestId("page")).toBeVisible();
  expect([...origins]).toEqual([new URL(baseURL ?? "").origin]);
});

test("an app address can be loaded directly", async ({ page }) => {
  const response = await page.goto("/settings");
  expect(response?.status()).toBe(200);
  await expect(page.getByTestId("page")).toBeVisible();
});

test("the page fits the viewport without scrolling sideways", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("page")).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
