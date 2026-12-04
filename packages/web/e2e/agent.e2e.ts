/**
 * The agent page (§3.4, §7.10) against the fake runtime's terminal: the
 * history, then the live stream; typing and resizing reach the terminal;
 * the key bar on phones; the terminal ending; xterm.js under the engine's
 * Content-Security-Policy.
 *
 * Every test makes its own project, ticket and run (`serve.ts`'s fixture).
 */
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { FIXTURE_URL, type FixtureRun, type FixtureTerminal } from "./fixture.ts";
import { E2E_TOKEN } from "./token.ts";

const AUTH = { Authorization: `Bearer ${E2E_TOKEN}` };

/** Signs in on Home, then opens `path`. */
async function signIn(page: Page, path: string): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Human token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
  await page.goto(path);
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

/** A project and ticket of this test's own, and a run with a live fake terminal on it. */
async function startRun(
  request: APIRequestContext,
  history: string,
): Promise<FixtureRun & { ticket: string }> {
  const hash = shortHash(
    `${test.info().project.name}${test.info().testId}${Date.now()}${Math.random()}`,
  );
  const slug = `a${hash}`;
  const created = await request.post("/v1/projects", {
    headers: AUTH,
    data: {
      slug,
      name: slug,
      key_prefix: `A${hash.toUpperCase()}`,
      repo: `git@example.com:x/${slug}.git`,
    },
  });
  expect(created.status()).toBe(201);
  const ticket = await request.post(`/v1/projects/${slug}/tickets`, {
    headers: AUTH,
    data: { type: "task", title: "Talk to me", body: "## Acceptance criteria\n\n- [ ] It works\n" },
  });
  expect(ticket.status()).toBe(201);
  const key = ((await ticket.json()) as { ticket: { key: string } }).ticket.key;
  const run = await request.post(`${FIXTURE_URL}/runs`, {
    data: { project: slug, ticket: key, history },
  });
  expect(run.ok()).toBe(true);
  return { ...((await run.json()) as FixtureRun), ticket: key };
}

async function terminalOf(request: APIRequestContext, run: string): Promise<FixtureTerminal> {
  const response = await request.get(`${FIXTURE_URL}/runs/${run}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as FixtureTerminal;
}

/** Everything typed into the run's terminal so far, as one string. */
async function typedInto(request: APIRequestContext, run: string): Promise<string> {
  return (await terminalOf(request, run)).typed.join("");
}

function isPhone(): boolean {
  return test.info().project.name.endsWith("-phone");
}

/** Content-Security-Policy violations the page reports. */
async function watchPolicy(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __violations: string[] }).__violations = seen;
    document.addEventListener("securitypolicyviolation", (event) => {
      seen.push(`${event.violatedDirective}: ${event.blockedURI}`);
    });
  });
  return () =>
    page.evaluate(() => (window as unknown as { __violations: string[] }).__violations ?? []);
}

test("shows the history, then the live terminal; typing reaches the agent", async ({
  page,
  request,
}) => {
  const violations = await watchPolicy(page);
  const { run, terminal, ticket } = await startRun(request, "history-line-one\nhistory-line-two");
  await signIn(page, `/runs/${run}/agent`);

  const status = page.getByTestId("agent-status");
  await expect(status).toHaveText(`Attached to ${terminal}.`);
  await expect(page.getByRole("link", { name: ticket })).toHaveAttribute(
    "href",
    `/tickets/${ticket}?tab=runs`,
  );
  const screen = page.locator(".xterm-rows");
  await expect(screen).toContainText("history-line-one");
  await expect(screen).toContainText("history-line-two");

  await request.post(`${FIXTURE_URL}/runs/${run}/print`, { data: { text: "\r\nlive-output" } });
  await expect(screen).toContainText("live-output");

  await page.getByTestId("agent-terminal").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await expect.poll(() => typedInto(request, run)).toBe("hello\r");
  // The fake agent echoes, as a shell would.
  await expect(screen).toContainText("hello");

  // xterm.js's styles apply, through the engine's strict policy, without a refusal.
  const styled = await page.evaluate(() => {
    const rows = document.querySelector(".xterm-rows") as HTMLElement;
    const input = document.querySelector(".xterm-helper-textarea") as HTMLElement;
    return {
      whiteSpace: getComputedStyle(rows).whiteSpace,
      inputOpacity: getComputedStyle(input).opacity,
    };
  });
  expect(styled).toEqual({ whiteSpace: "pre", inputOpacity: "0" });
  expect(await violations()).toEqual([]);
});

test("follows the size of the page", async ({ page, request }) => {
  const { run, terminal } = await startRun(request, "sized");
  const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
  await signIn(page, `/runs/${run}/agent`);
  await expect(page.getByTestId("agent-status")).toHaveText(`Attached to ${terminal}.`);
  await page.setViewportSize({ width: viewport.width - 120, height: viewport.height - 120 });
  await expect.poll(async () => (await terminalOf(request, run)).resizes.length).toBeGreaterThan(0);
  const resizes = (await terminalOf(request, run)).resizes;
  const last = resizes.at(-1) as { cols: number; rows: number };
  expect(last.cols).toBeGreaterThan(10);
  expect(last.rows).toBeGreaterThan(3);
});

test("the key bar sends Esc, Tab, Ctrl, arrows and Enter on phones, and is hidden on desktops", async ({
  page,
  request,
}) => {
  const { run, terminal } = await startRun(request, "keys");
  await signIn(page, `/runs/${run}/agent`);
  await expect(page.getByTestId("agent-status")).toHaveText(`Attached to ${terminal}.`);
  const bar = page.getByRole("toolbar", { name: "Terminal keys" });
  if (!isPhone()) {
    await expect(bar).toBeHidden();
    return;
  }
  await expect(bar).toBeVisible();
  for (const name of ["Escape", "Tab", "Left", "Up", "Down", "Right", "Enter"]) {
    await bar.getByRole("button", { name, exact: true }).click();
  }
  await expect.poll(() => typedInto(request, run)).toBe("\x1b\t\x1b[D\x1b[A\x1b[B\x1b[C\r");

  // Ctrl applies to the next key, then lets go.
  const ctrl = bar.getByRole("button", { name: "Ctrl" });
  await ctrl.click();
  await expect(ctrl).toHaveAttribute("aria-pressed", "true");
  await bar.getByRole("button", { name: "Left", exact: true }).click();
  await expect(ctrl).toHaveAttribute("aria-pressed", "false");
  await ctrl.click();
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("c");
  await expect(ctrl).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => typedInto(request, run)).toContain("\x1b[1;5D\x03");

  // Esc has no Ctrl form: it goes as it is, and Ctrl stays for the next arrow.
  await ctrl.click();
  await bar.getByRole("button", { name: "Escape", exact: true }).click();
  await expect(ctrl).toHaveAttribute("aria-pressed", "true");
  await bar.getByRole("button", { name: "Up", exact: true }).click();
  await expect(ctrl).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => typedInto(request, run)).toContain("\x1b[1;5D\x03\x1b\x1b[1;5A");
});

test("says when the terminal ends, and when there is nothing to attach to", async ({
  page,
  request,
}) => {
  const { run, terminal } = await startRun(request, "ending");
  await signIn(page, `/runs/${run}/agent`);
  const status = page.getByTestId("agent-status");
  await expect(status).toHaveText(`Attached to ${terminal}.`);

  await request.post(`${FIXTURE_URL}/runs/${run}/exit`);
  await expect(status).toHaveText("The agent's terminal ended.");
  await page.getByRole("button", { name: "Attach again" }).click();
  await expect(status).toHaveText(
    "This run has no live terminal: it hasn't started yet, or it has finished.",
  );

  await page.goto("/runs/r_nonexistent/agent");
  await expect(status).toHaveText("There is no such run.");
});
