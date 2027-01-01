/**
 * Helpers for the web board's Playwright specs: signing in, a project of the
 * test's own (every test shares one engine), the engine's API with the human
 * token, and the e2e server's seed endpoint (`seed.ts`).
 */
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { E2E_TOKEN, seedPort } from "./token.ts";

export const AUTH = { Authorization: `Bearer ${E2E_TOKEN}` };

/** Signs in on Home. */
export async function signIn(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Human token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
}

/** Whether the test runs in a phone viewport (narrower than 640 px). */
export function isPhone(page: Page): boolean {
  return (page.viewportSize()?.width ?? 0) < 640;
}

/**
 * Gives the page an empty inbox. Every test shares one engine, so items that
 * other tests running at once add (a ticket in `human_review`, a decision)
 * would toast here: they crowd out a toast a test looks for, and on a phone,
 * where toasts sit at the bottom, they cover the buttons a test clicks.
 */
export async function quietInbox(page: Page): Promise<void> {
  await page.route("**/v1/inbox", (route) => route.fulfill({ json: { items: [] } }));
}

/** Opens an address of the board; the session cookie keeps the page signed in. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
}

/** A slug and key prefix no other test (or browser project) uses. */
export function uniqueProject(): { slug: string; prefix: string } {
  const id = `${test.info().project.name}${test.info().testId}${Date.now()}${Math.random()}`;
  const hash = shortHash(id);
  return { slug: `p${hash}`, prefix: `P${hash.toUpperCase()}` };
}

/** A short hash, without Bun's APIs (Playwright runs on Node). */
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export async function createProject(request: APIRequestContext): Promise<string> {
  const { slug, prefix } = uniqueProject();
  const response = await request.post("/v1/projects", {
    headers: AUTH,
    data: { slug, name: slug, key_prefix: prefix, repo: `git@example.com:x/${slug}.git` },
  });
  expect(response.status()).toBe(201);
  return slug;
}

export async function createTicket(
  request: APIRequestContext,
  slug: string,
  fields: Record<string, unknown>,
): Promise<string> {
  const response = await request.post(`/v1/projects/${slug}/tickets`, {
    headers: AUTH,
    data: { type: "task", ...fields },
  });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { ticket: { key: string } };
  return body.ticket.key;
}

/** `GET` on the API with the human token. */
export async function read<T>(request: APIRequestContext, path: string): Promise<T> {
  const response = await request.get(path, { headers: AUTH });
  expect(response.status()).toBe(200);
  return (await response.json()) as T;
}

/** Calls the e2e server's seed endpoint (`seed.ts`). */
export async function seed(
  request: APIRequestContext,
  what: "review" | "draft" | "run" | "pr" | "chat" | "repo" | "issue" | "sync-pass",
  body: Record<string, unknown>,
): Promise<unknown> {
  const base = new URL(test.info().project.use.baseURL ?? "http://127.0.0.1:7399");
  base.port = String(seedPort(Number(base.port)));
  base.pathname = `/${what}`;
  const response = await request.post(base.href, { data: body });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

/** The page doesn't scroll sideways (N8: phones from 360 px). */
export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  // As text: this file is type-checked without the DOM's types.
  const overflow = await page.evaluate<number>(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

/**
 * Records every dialog the browser opens for the page (a `beforeunload`
 * prompt among them) and accepts it, so a test can check none came.
 */
export function browserDialogs(page: Page): string[] {
  const seen: string[] = [];
  page.on("dialog", (dialog) => {
    seen.push(dialog.type());
    dialog.accept().catch(() => {});
  });
  return seen;
}

/** The breadcrumb (§3.4). */
export function crumb(page: Page): Locator {
  return page.getByTestId("breadcrumb");
}

/**
 * A breadcrumb part to follow: clicked where it shows, or from the overflow
 * menu on a phone, where the parts before the last two wait.
 */
export function crumbLink(page: Page, label: string): { click: () => Promise<void> } {
  return {
    click: async () => {
      // A part the page learns once loaded (a ticket's project) comes a moment later.
      await crumb(page).locator(`a.crumb-label[title="${label}"]`).waitFor({ state: "attached" });
      const link = crumb(page).getByTestId("crumb").getByRole("link", { name: label, exact: true });
      if (await link.isVisible()) {
        await link.click();
        return;
      }
      await crumb(page).getByRole("button", { name: "More of the path" }).click();
      await page
        .getByTestId("crumb-overflow")
        .getByRole("link", { name: label, exact: true })
        .click();
    },
  };
}
