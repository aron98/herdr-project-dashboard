/** Sign-in, sessions and sign-out in the browser (§3.4, §13.2). */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Page, test } from "@playwright/test";
import { E2E_TOKEN } from "./token.ts";

async function signIn(page: Page, token = E2E_TOKEN): Promise<void> {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
  await page.getByLabel("Human token").fill(token);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("signing in with the human token opens the board and survives a reload", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
});

test("the browser keeps a session cookie scripts can't read, never the token", async ({
  page,
  context,
  baseURL,
}) => {
  await signIn(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
  const [cookie] = await context.cookies();
  // Named after the engine's port, so engines on one host keep their own.
  expect(cookie?.name).toBe(`board_session_${new URL(baseURL ?? "").port}`);
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe("Strict");
  expect(cookie?.value).not.toContain(E2E_TOKEN);
  const stored = await page.evaluate(() => ({
    cookie: document.cookie,
    local: JSON.stringify({ ...localStorage }),
    session: JSON.stringify({ ...sessionStorage }),
  }));
  expect(stored.cookie).toBe("");
  expect(stored.local).not.toContain(E2E_TOKEN);
  expect(stored.session).not.toContain(E2E_TOKEN);
});

test("a wrong token is refused with a message", async ({ page }) => {
  await signIn(page, "not-the-token");
  await expect(page.getByRole("alert")).toHaveText("That isn't the human token.");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
});

test("signing out ends the session", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
});

test("a page on another origin of the same site can't change anything with the session", async ({
  page,
  baseURL,
  browserName,
  request,
}) => {
  await signIn(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
  const board = new URL(baseURL ?? "");
  // A page on the same host, another port: the same site, so the browser
  // sends the `SameSite=Strict` cookie with its request, and only the
  // engine's origin check refuses it. It's served from the loopback address,
  // like the engine: Chromium blocks a request to a local address from a
  // page it counts as public, which a page Playwright fulfils itself is.
  const other = createServer((_, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Other</title>");
  });
  await new Promise<void>((listening) => other.listen(0, board.hostname, listening));
  try {
    const { port } = other.address() as AddressInfo;
    await page.goto(`${board.protocol}//${board.hostname}:${port}/`);
    const slug = `x${Date.now().toString(36)}${test.info().project.name.replace(/\W/g, "")}`;
    const sending = page.waitForRequest(
      (r) => r.url().endsWith("/v1/projects") && r.method() === "POST",
    );
    await page.evaluate(
      async ({ url, slug }) => {
        await fetch(url, {
          method: "POST",
          mode: "no-cors",
          credentials: "include",
          headers: { "content-type": "text/plain" },
          body: JSON.stringify({ slug, name: "X", key_prefix: "X", repo: "git@e.com:a/b.git" }),
        }).catch(() => {});
      },
      { url: new URL("/v1/projects", board).href, slug },
    );
    const sent = await sending;
    // The origin check refused it: 403 `origin_refused` (an opaque answer's
    // body isn't shown). That answer needs the session: without the cookie
    // the engine answers 401, so SameSite didn't stop the request.
    expect((await sent.response())?.status()).toBe(403);
    // Chromium leaves this request's Cookie header out of what it reports;
    // where a browser shows it, it's the session's.
    const cookie = (await sent.allHeaders()).cookie;
    if (browserName !== "chromium") expect(cookie).toContain(`board_session_${board.port}=`);
    const projects = await request.get("/v1/projects", {
      headers: { Authorization: `Bearer ${E2E_TOKEN}` },
    });
    expect(projects.status()).toBe(200);
    expect(JSON.stringify(await projects.json())).not.toContain(slug);
  } finally {
    other.close();
  }
});
