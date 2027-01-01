/**
 * Settings (§3.4): the engine's status (`/v1/health`), the nodes and their
 * reachability (`/v1/nodes`), and signing out. The e2e server has two nodes
 * on a fake runtime: `self`, and `gpu-box`, which is unreachable (`serve.ts`).
 */
import { expect, type Page, test } from "@playwright/test";
import { E2E_TOKEN } from "./token.ts";

async function signIn(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Human token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
}

async function openSettings(page: Page): Promise<void> {
  await signIn(page);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
}

test("shows the engine's status, with the unreachable node as a problem", async ({
  page,
  request,
}) => {
  const answer = await request.get("/v1/health", {
    headers: { Authorization: `Bearer ${E2E_TOKEN}` },
  });
  const health = (await answer.json()) as { version: string };
  await openSettings(page);
  const engine = page.getByTestId("engine");
  await expect(engine).toContainText(`Version${health.version}`);
  await expect(engine).toContainText(/Running since\d\d:\d\d today/);
  // The e2e engine checked the nodes before it started; the status counts
  // gpu-box (and nodes other tests add for a moment, settings-editor.e2e.ts).
  await expect(page.getByTestId("engine-status")).toHaveText(/^Running with \d+ problems?$/);
  await expect(page.getByTestId("engine-problems")).toContainText(
    "Node gpu-box: machine gpu-box is unreachable",
  );
  await expect(engine).toContainText("Nodes last checked");
});

test("lists the nodes with their roles, reachability and agents", async ({ page }) => {
  await openSettings(page);
  const self = page.getByTestId("node-self");
  await expect(self).toContainText("Connected");
  // Other specs start agent runs on `self` in parallel (agent.e2e.ts), so
  // only the form of its count is fixed here.
  await expect(self).toContainText(/control, worker · \d+ running/);
  await expect(self).toHaveClass(/tone-ok/);

  const gpu = page.getByTestId("node-gpu-box");
  await expect(gpu).toContainText("Unreachable");
  await expect(gpu).toContainText("worker · 0 of 4 running");
  await expect(gpu).toContainText("machine gpu-box is unreachable: it is switched off");
  await expect(gpu).toHaveClass(/tone-bad/);

  // Check now checks every node, and the list then reads what it found.
  const checked = page.waitForResponse((r) => r.url().endsWith("/v1/nodes/check"));
  const listed = page.waitForResponse((r) => r.url().endsWith("/v1/nodes"));
  await page.getByRole("button", { name: "Check now" }).click();
  expect((await checked).ok()).toBe(true);
  expect((await listed).ok()).toBe(true);
  await expect(page.getByTestId("node-self")).toBeVisible();
});

test("the address opens the page directly, and survives a reload", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await page.reload();
  await expect(page.getByTestId("node-self")).toBeVisible();
});

test("signing out from the page ends the session", async ({ page }) => {
  await openSettings(page);
  await page.getByRole("button", { name: "Sign out of this browser" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
});

test("on any screen the page never scrolls sideways", async ({ page }) => {
  await openSettings(page);
  await expect(page.getByTestId("node-gpu-box")).toBeVisible();
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    viewport: document.documentElement.clientWidth,
  }));
  expect(widths.page).toBeLessThanOrEqual(widths.viewport);
});
