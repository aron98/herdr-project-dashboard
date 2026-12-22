/**
 * Home (§3.4): the pulse rows above the inbox, kept live by the change feed,
 * with the reconnect bar, in-page toasts and the tab title's count; the
 * phone layout; light and dark; the web app manifest.
 *
 * Every test shares one engine, so each makes its own project and looks
 * only at that; other tests' items may come and go meanwhile.
 */
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { E2E_TOKEN } from "./token.ts";

const AUTH = { Authorization: `Bearer ${E2E_TOKEN}` };

async function signIn(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Human token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
}

/** A slug and key prefix no other test (or browser project) uses. */
function uniqueProject(): { slug: string; prefix: string } {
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

async function createProject(request: APIRequestContext, slug: string, prefix: string) {
  const response = await request.post("/v1/projects", {
    headers: AUTH,
    data: { slug, name: slug, key_prefix: prefix, repo: `git@example.com:x/${slug}.git` },
  });
  expect(response.status()).toBe(201);
}

/** A ticket due tomorrow: a `due` inbox item, a kind that is announced (§3.2). */
async function createDueTicket(
  request: APIRequestContext,
  slug: string,
  title: string,
): Promise<string> {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const due = [
    tomorrow.getFullYear(),
    String(tomorrow.getMonth() + 1).padStart(2, "0"),
    String(tomorrow.getDate()).padStart(2, "0"),
  ].join("-");
  const response = await request.post(`/v1/projects/${slug}/tickets`, {
    headers: AUTH,
    data: { type: "task", title, body: "## Acceptance criteria\n\n- [ ] It works\n", due },
  });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { ticket: { key: string } };
  return body.ticket.key;
}

test("the pulse and the inbox update live, without a reload", async ({ page, request }) => {
  await signIn(page);
  const { slug, prefix } = uniqueProject();
  let reloaded = false;
  page.on("framenavigated", () => {
    reloaded = true;
  });

  await createProject(request, slug, prefix);
  const row = page.getByTestId(`pulse-${slug}`);
  await expect(row).toBeVisible();
  await expect(row).toContainText("⚑ 0");
  await expect(row.getByRole("link", { name: slug })).toHaveAttribute("href", `/projects/${slug}`);

  const key = await createDueTicket(request, slug, "Ship the home page");
  await expect(row).toContainText("⚑ 1");
  const item = page.getByTestId("inbox").locator("li", { hasText: key });
  await expect(item).toBeVisible();
  await expect(item).toContainText("Ship the home page");
  await expect(item).toContainText("⏰");
  await expect(item.getByRole("link", { name: "Open" })).toHaveAttribute("href", `/tickets/${key}`);
  expect(reloaded).toBe(false);
});

test("a click on a project's name opens its board", async ({ page, request }) => {
  const { slug, prefix } = uniqueProject();
  // Only this project's row: other tests add projects to the list all the
  // time, and a row that moves between Playwright's check and its click would
  // send the click to another project.
  await page.route("**/v1/pulse", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { rows: { project: string }[] };
    await route.fulfill({
      response,
      json: { ...body, rows: body.rows.filter((row) => row.project === slug) },
    });
  });
  await createProject(request, slug, prefix);
  await signIn(page);
  await page.getByTestId(`pulse-${slug}`).getByRole("link", { name: slug }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(slug);
  await expect(page.getByTestId("board")).toBeVisible();
  // A pulse load still on its way when the page closes isn't a failure.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a new item shows a toast and the tab title counts the inbox", async ({ page, request }) => {
  const { slug, prefix } = uniqueProject();
  // Only this project's items: other tests running at once add their own
  // (for example a ticket in `human_review`), whose toasts would crowd this one.
  await page.route("**/v1/inbox", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { items: { project: string | null }[] };
    await route.fulfill({
      response,
      json: { ...body, items: body.items.filter((item) => item.project === slug) },
    });
  });
  await signIn(page);
  await createProject(request, slug, prefix);
  await expect(page.getByTestId(`pulse-${slug}`)).toBeVisible();

  const key = await createDueTicket(request, slug, "Answer the question");
  const toast = page.getByTestId("toasts").locator(".toast", { hasText: key });
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("Answer the question");
  await expect(page).toHaveTitle(/^\(\d+\) Herdr Board$/);

  // Clicking the toast opens the ticket's address.
  await toast.locator(".toast-open").click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${key}$`));
  await expect(toast).toHaveCount(0);
  // An inbox load still on its way when the page closes isn't a failure.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("items that were open before the page loaded aren't announced", async ({ page, request }) => {
  const { slug, prefix } = uniqueProject();
  await createProject(request, slug, prefix);
  const key = await createDueTicket(request, slug, "Already there");
  await signIn(page);
  await expect(page.getByTestId("inbox").locator("li", { hasText: key })).toBeVisible();
  await expect(page.getByTestId("toasts").locator(".toast", { hasText: key })).toHaveCount(0);
});

test("⚑ filters the inbox to its project", async ({ page, request }) => {
  const { slug, prefix } = uniqueProject();
  await createProject(request, slug, prefix);
  const key = await createDueTicket(request, slug, "Filtered");
  await signIn(page);
  await page.getByTestId(`pulse-${slug}`).getByRole("link", { name: "⚑ 1" }).click();
  await expect(page).toHaveURL(new RegExp(`/\\?project=${slug}$`));
  await expect(page.getByRole("heading", { level: 2 })).toContainText(slug);
  const items = page.getByTestId("inbox").locator("li");
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(key);
  await page.getByRole("link", { name: "All projects" }).click();
  await expect(page).toHaveURL(/\/$/);
});

test("a page loads its data once, after the feed's hello", async ({ page }) => {
  // The feed is played by the test: its hello, then nothing.
  let hello = false;
  await page.routeWebSocket(/\/v1\/events\/ws$/, (ws) => {
    ws.onMessage(() => {
      hello = true;
      ws.send(JSON.stringify({ cursor: "c1", changes: [], reset: false }));
    });
  });
  const loads: boolean[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/v1/pulse") loads.push(hello);
  });
  await signIn(page);
  await expect(page.getByTestId("connection")).toHaveCount(0);
  await expect.poll(() => loads.length).toBe(1);
  // Nothing more comes: the hello was the only change.
  await page.waitForTimeout(500);
  expect(loads).toEqual([true]);
});

test("when the feed drops, a bar says so and the page reconnects and catches up", async ({
  page,
  request,
}) => {
  // The feed is played by the test: one batch per connection, then it drops
  // the first. It answers the next connection only once the test lets it, so
  // the page stays cut off until the change below is made: answered at once,
  // the page would be back (and have reloaded) before a slow engine had made
  // the project, and the feed sends nothing more to name it.
  const sockets: { close: () => Promise<void> }[] = [];
  let reconnect!: () => void;
  const reconnected = new Promise<void>((resolve) => {
    reconnect = resolve;
  });
  await page.routeWebSocket(/\/v1\/events\/ws$/, (ws) => {
    const n = sockets.push({ close: () => ws.close({ code: 1011, reason: "test drop" }) });
    ws.onMessage(async () => {
      if (n > 1) await reconnected;
      ws.send(JSON.stringify({ cursor: `c${n}`, changes: [], reset: false }));
    });
  });
  await signIn(page);
  await expect.poll(() => sockets.length).toBe(1);
  await expect(page.getByTestId("connection")).toHaveCount(0);

  await sockets[0]?.close();
  const bar = page.getByTestId("connection");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("Reconnecting");

  // A change made while the page was cut off shows once it is back.
  const { slug, prefix } = uniqueProject();
  await createProject(request, slug, prefix);
  await expect(page.getByTestId(`pulse-${slug}`)).toHaveCount(0);
  reconnect();
  await expect.poll(() => sockets.length, { timeout: 10_000 }).toBe(2);
  await expect(bar).toHaveCount(0);
  await expect(page.getByTestId(`pulse-${slug}`)).toBeVisible();
});

test("a feed closed for an ended session sends the page back to sign-in", async ({ page }) => {
  const sockets: { close: () => Promise<void> }[] = [];
  await page.routeWebSocket(/\/v1\/events\/ws$/, (ws) => {
    sockets.push({ close: () => ws.close({ code: 1008, reason: "the session has ended" }) });
    ws.onMessage(() => ws.send(JSON.stringify({ cursor: "c1", changes: [], reset: false })));
  });
  await signIn(page);
  await expect.poll(() => sockets.length).toBe(1);

  // The session is still good: the page stays and follows the feed again.
  await sockets[0]?.close();
  await expect.poll(() => sockets.length).toBe(2);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");

  // The session has gone: the page asks to sign in.
  await page.context().clearCookies();
  await sockets[1]?.close();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
});

test("the phone layout: Home is the start page and fits the screen", async ({ page, request }) => {
  const { slug, prefix } = uniqueProject();
  await createProject(request, slug, prefix);
  await createDueTicket(
    request,
    slug,
    "A rather long ticket title that has to wrap on a narrow phone screen without scrolling",
  );
  await signIn(page);
  await expect(page.getByTestId(`pulse-${slug}`)).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  const width = page.viewportSize()?.width ?? 0;
  // Both in one read: other tests' projects come and go above this row and
  // move it between two separate measurements.
  const { project, counts } = await page.getByTestId(`pulse-${slug}`).evaluate((row) => ({
    project: row.querySelector(".project")?.getBoundingClientRect().top ?? Number.NaN,
    counts: row.querySelector(".counts")?.getBoundingClientRect().top ?? Number.NaN,
  }));
  if (width < 640) {
    // On phones the counts take a line of their own under the project.
    expect(counts).toBeGreaterThan(project);
  } else {
    expect(Math.abs(counts - project)).toBeLessThan(12);
  }
});

test("follows the system's light or dark setting", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  const light = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.emulateMedia({ colorScheme: "dark" });
  const dark = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(light).not.toBe(dark);
});

test("the web app manifest is linked and served", async ({ page, request }) => {
  await page.goto("/");
  const href = await page.locator('link[rel="manifest"]').getAttribute("href");
  expect(href).toBe("/manifest.webmanifest");
  const response = await request.get(href ?? "");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("application/manifest+json");
  const manifest = (await response.json()) as { start_url: string; icons: { src: string }[] };
  expect(manifest.start_url).toBe("/");
  const icon = await request.get(manifest.icons[0]?.src ?? "");
  expect(icon.status()).toBe(200);
  expect(icon.headers()["content-type"]).toBe("image/svg+xml");
});
