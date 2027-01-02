/**
 * Run actions (§7.8) on the web: Restart, Take over and Cancel run on a
 * stopped or blocked run's inbox item (Home), and on the latest
 * implementation run on the Ticket page's Runs tab, including one that
 * failed before it got a terminal (but not one still starting). Take over
 * and Cancel run ask first; the engine's refusals are shown with their
 * reason. Until the project's workflow loads the Runs tab's actions wait,
 * and if it can't be loaded the tab says why and offers only Cancel run.
 *
 * The e2e engine has no dispatcher, so a restart's answer (and the refusals
 * the engine gives only under load) come from `page.route`; take over and
 * cancel go to the engine.
 */
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import {
  createProject,
  createTicket,
  expectNoSidewaysScroll,
  open,
  read,
  seed,
  signIn,
} from "./support.ts";

const BODY = "## Acceptance criteria\n\n- [ ] It works\n";

/**
 * A ticket of a project of the test's own, with a run of it in `state`
 * (an implementation run with a terminal, the ticket in `in_progress`,
 * unless `over` says).
 */
async function ticketWithRun(
  request: APIRequestContext,
  state: "starting" | "stopped" | "failed" | "blocked" | "working",
  over: { kind?: "implement" | "review"; status?: string; terminal?: null; rested?: true } = {},
): Promise<{ slug: string; key: string; run: string }> {
  const project = await createProject(request);
  const key = await createTicket(request, project, { title: "Make it go", body: BODY });
  const run = (await seed(request, "run", { project, key, state, ...over })) as { id: string };
  return { slug: project, key, run: run.id };
}

/**
 * Opens a page of the board without toasts. Other specs create inbox items
 * in parallel, and their toasts pop up over the page: a click made as one
 * appears lands on the toast, not on the button underneath.
 */
async function openQuiet(page: Page, path: string): Promise<void> {
  await open(page, path);
  // The page's CSP allows no inline style sheet; the element's style is fine.
  await page.getByTestId("toasts").evaluate((stack: HTMLElement) => {
    stack.style.display = "none";
  });
}

/**
 * Home with the inbox of the test's project only, and without the pulse
 * rows above it: the shared engine holds every other test's projects and
 * items and refetches on each change, so a growing list above the item
 * would move it under the click (on a phone, between the scroll and the
 * click).
 */
async function openInbox(page: Page, slug: string): Promise<void> {
  await openQuiet(page, `/?project=${slug}`);
  await page.getByTestId("pulse").evaluate((rows: HTMLElement) => {
    rows.style.display = "none";
  });
}

function inboxItem(page: Page, key: string) {
  return page.getByTestId("inbox").locator("li", { hasText: key });
}

async function ticketState(request: APIRequestContext, key: string) {
  return (await read<{ ticket: { status: string; agent?: string } }>(request, `/v1/tickets/${key}`))
    .ticket;
}

test.describe("the inbox", () => {
  test("a stopped run offers Restart, Take over and Cancel run", async ({ page, request }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "stopped");
    await openInbox(page, slug);
    const item = inboxItem(page, key);
    await expect(item).toContainText("✕");
    const actions = item.locator(".run-actions button");
    await expect(actions).toHaveText(["Restart", "Take over", "Cancel run"]);
    await expectNoSidewaysScroll(page);
  });

  test("a blocked run offers Take over and Cancel run", async ({ page, request }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "blocked");
    await openInbox(page, slug);
    const item = inboxItem(page, key);
    await expect(item.locator(".run-actions button")).toHaveText(["Take over", "Cancel run"]);
    await expect(item.getByRole("link", { name: "Go to agent" })).toBeVisible();
  });

  test("a stopped review run offers Restart and Cancel run", async ({ page, request }) => {
    await signIn(page);
    const { slug, key, run } = await ticketWithRun(request, "stopped", {
      kind: "review",
      status: "agent_review",
    });
    await openInbox(page, slug);
    const item = inboxItem(page, key);
    await expect(item.locator(".run-actions button")).toHaveText(["Restart", "Cancel run"]);
    await page.route(`**/v1/runs/${run}/restart`, (route) =>
      route.fulfill({ json: { run: { id: "r_next", node: "self" }, previous: { id: run } } }),
    );
    await item.getByRole("button", { name: "Restart" }).click();
    await expect(page.getByTestId("run-action-message")).toHaveText(
      `Restarted ${key}: a new run r_next started on self.`,
    );
  });

  test("a blocked review run's item offers only Cancel run", async ({ page, request }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "blocked", {
      kind: "review",
      status: "agent_review",
    });
    await openInbox(page, slug);
    const item = inboxItem(page, key);
    await expect(item.locator(".run-actions button")).toHaveText(["Cancel run"]);
  });

  test("an implementation run's item offers only Cancel run once its ticket is in review", async ({
    page,
    request,
  }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "stopped", { status: "agent_review" });
    await openInbox(page, slug);
    const item = inboxItem(page, key);
    await expect(item).toContainText("✕");
    await expect(item.locator(".run-actions button")).toHaveText(["Cancel run"]);
  });

  test("Cancel run asks first; Esc and Keep keep the run", async ({ page, request }) => {
    await signIn(page);
    const { slug, key, run } = await ticketWithRun(request, "stopped");
    await openInbox(page, slug);
    const item = inboxItem(page, key);
    await item.getByRole("button", { name: "Cancel run" }).click();
    const question = item.getByRole("alertdialog", { name: "Cancel run" });
    await expect(question).toContainText(`Cancel the run of ${key}?`);
    await expect(question.getByRole("button", { name: "Keep the run" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(question).toBeHidden();
    await expect(item.getByRole("button", { name: "Cancel run" })).toBeFocused();

    await item.getByRole("button", { name: "Cancel run" }).click();
    await question.getByRole("button", { name: "Keep the run" }).click();
    await expect(question).toBeHidden();
    const runs = await read<{ runs: { id: string; state: string }[] }>(
      request,
      `/v1/tickets/${key}/runs`,
    );
    expect(runs.runs.find((r) => r.id === run)?.state).toBe("stopped");

    await item.getByRole("button", { name: "Cancel run" }).click();
    await question.getByRole("button", { name: "Cancel run" }).click();
    await expect(page.getByTestId("run-action-message")).toHaveText(`Cancelled the run of ${key}.`);
    await expect(item).toBeHidden();
    const after = await read<{ runs: { id: string; state: string }[] }>(
      request,
      `/v1/tickets/${key}/runs`,
    );
    expect(after.runs.find((r) => r.id === run)?.state).toBe("cancelled");
  });

  test("Take over moves the ticket back with agent: never", async ({ page, request }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "failed");
    await openInbox(page, slug);
    const item = inboxItem(page, key);
    await item.getByRole("button", { name: "Take over" }).click();
    const question = item.getByRole("alertdialog", { name: "Take over" });
    await expect(question).toContainText(`Take over ${key}?`);
    await question.getByRole("button", { name: "Take over" }).click();
    await expect(page.getByTestId("run-action-message")).toHaveText(
      `Took over ${key}: it is in refined with agent: never, for you to work on.`,
    );
    await expect(item).toBeHidden();
    expect(await ticketState(request, key)).toMatchObject({ status: "refined", agent: "never" });
  });

  test("Restart says what started", async ({ page, request }) => {
    await signIn(page);
    const { slug, key, run } = await ticketWithRun(request, "stopped");
    await openInbox(page, slug);
    await page.route(`**/v1/runs/${run}/restart`, (route) =>
      route.fulfill({ json: { run: { id: "r_next", node: "self" }, previous: { id: run } } }),
    );
    await inboxItem(page, key).getByRole("button", { name: "Restart" }).click();
    await expect(page.getByTestId("run-action-message")).toHaveText(
      `Restarted ${key}: a new run r_next started on self.`,
    );
  });

  test("a run that failed before it got a terminal offers all three", async ({ page, request }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "failed", { terminal: null });
    await openInbox(page, slug);
    await expect(inboxItem(page, key).locator(".run-actions button")).toHaveText([
      "Restart",
      "Take over",
      "Cancel run",
    ]);
  });

  test("an action after the session ended goes back to sign-in", async ({ page, request }) => {
    await signIn(page);
    const { slug, key, run } = await ticketWithRun(request, "stopped");
    await openInbox(page, slug);
    const item = inboxItem(page, key);
    await expect(item.locator(".run-actions button")).toHaveCount(3);
    // Only the action, and the session check it leads to, find the session
    // ended: the rest of the page, which refetches as other tests change
    // things, stays signed in, so only the action can lead to sign-in.
    const signedOut = { status: 401, json: { error: { code: "unauthorized", message: "no" } } };
    await page.route(`**/v1/runs/${run}/restart`, (route) => route.fulfill(signedOut));
    await page.route("**/v1/health", (route) => route.fulfill(signedOut));
    await item.getByRole("button", { name: "Restart" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
  });

  for (const [action, button, code, reason] of [
    ["restart", "Restart", "at_capacity", "there is no room for another agent now"],
    ["restart", "Restart", "not_restartable", "it can't be restarted"],
    ["take-over", "Take over", "cannot_take_over", "it can't be taken over"],
    ["cancel", "Cancel run", "not_latest", "it is no longer the ticket's latest run"],
  ] as const) {
    test(`a refused ${action} (${code}) says why`, async ({ page, request }) => {
      await signIn(page);
      const { slug, key, run } = await ticketWithRun(request, "stopped");
      await page.route(`**/v1/runs/${run}/${action}`, (route) =>
        route.fulfill({
          status: 409,
          json: { error: { code, message: "the engine's own words" } },
        }),
      );
      await openInbox(page, slug);
      const item = inboxItem(page, key);
      await item.getByRole("button", { name: button }).click();
      if (action !== "restart") {
        await item.getByRole("alertdialog").getByRole("button", { name: button }).click();
      }
      const message = page.getByTestId("run-action-message");
      await expect(message).toHaveAttribute("role", "alert");
      await expect(message).toContainText(reason);
      await expect(message).toContainText("The engine's own words.");
      await expect(message).toContainText(`(${code})`);
      // The item stays: its cause isn't resolved.
      await expect(item).toBeVisible();
    });
  }
});

test.describe("the Runs tab", () => {
  test("only the latest implementation run offers the actions", async ({ page, request }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "stopped");
    // A second run of the same ticket, later: the latest.
    const latest = (await seed(request, "run", { project: slug, key, state: "stopped" })) as {
      id: string;
    };
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    const runs = page.getByTestId("runs").locator("li");
    await expect(runs).toHaveCount(2);
    await expect(runs.nth(0).locator(".run-actions button")).toHaveText([
      "Restart",
      "Take over",
      "Cancel run",
    ]);
    await expect(runs.nth(1).locator(".run-actions")).toHaveCount(0);
    expect(latest.id).not.toBe("");
    await expectNoSidewaysScroll(page);
  });

  test("a run whose agent rests has Go to agent, in the inbox and here; one that just stopped doesn't", async ({
    page,
    request,
  }) => {
    await signIn(page);
    for (const rested of [true, undefined] as const) {
      const { slug, key, run } = await ticketWithRun(request, "stopped", rested ? { rested } : {});
      await openInbox(page, slug);
      const item = inboxItem(page, key);
      await expect(item).toBeVisible();
      await openQuiet(page, `/tickets/${key}?tab=runs`);
      const row = page.getByTestId("runs").locator("li").first();
      await expect(row).toBeVisible();
      const link = row.getByRole("link", { name: "Go to agent" });
      await expect(link).toHaveCount(rested ? 1 : 0);
      if (rested) await expect(link).toHaveAttribute("href", new RegExp(run));
      await openInbox(page, slug);
      await expect(item.getByRole("link", { name: "Go to agent" })).toHaveCount(rested ? 1 : 0);
    }
  });

  test("a review run that ended without a review offers Restart, also once cancelled", async ({
    page,
    request,
  }) => {
    await signIn(page);
    const { key } = await ticketWithRun(request, "failed", {
      kind: "review",
      status: "agent_review",
    });
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    const run = page.getByTestId("runs").locator("li").first();
    await expect(run.locator(".run-actions button")).toHaveText(["Restart", "Cancel run"]);
    await run.getByRole("button", { name: "Cancel run" }).click();
    await run.getByRole("alertdialog").getByRole("button", { name: "Cancel run" }).click();
    await expect(run.locator(".run-actions button")).toHaveText(["Restart"]);
  });

  test("Take over from the Runs tab moves the ticket", async ({ page, request }) => {
    await signIn(page);
    const { key } = await ticketWithRun(request, "working");
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    await expect(page.getByTestId("status")).toHaveText("in_progress");
    const run = page.getByTestId("runs").locator("li").first();
    await run.getByRole("button", { name: "Take over" }).click();
    await expect(run.getByRole("button", { name: "Keep the agent" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(run.getByRole("alertdialog")).toBeHidden();
    await run.getByRole("button", { name: "Take over" }).click();
    await run.getByRole("alertdialog").getByRole("button", { name: "Take over" }).click();
    await expect(page.getByTestId("run-action-message")).toContainText(`Took over ${key}`);
    await expect(page.getByTestId("status")).toHaveText("refined");
    // Cancelled now, the run offers nothing.
    await expect(run.locator(".run-actions")).toHaveCount(0);
  });

  test("out of an active state, the latest run offers only Cancel run", async ({
    page,
    request,
  }) => {
    await signIn(page);
    const { key } = await ticketWithRun(request, "stopped", { status: "refined" });
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    await expect(page.getByTestId("status")).toHaveText("refined");
    await expect(page.getByTestId("runs").locator(".run-actions button")).toHaveText([
      "Cancel run",
    ]);
  });

  test("a latest run that failed before it got a terminal offers them; Take over acts", async ({
    page,
    request,
  }) => {
    await signIn(page);
    const { key } = await ticketWithRun(request, "failed", { terminal: null });
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    const run = page.getByTestId("runs").locator("li").first();
    await expect(run.locator(".run-actions button")).toHaveText([
      "Restart",
      "Take over",
      "Cancel run",
    ]);
    await run.getByRole("button", { name: "Take over" }).click();
    await run.getByRole("alertdialog").getByRole("button", { name: "Take over" }).click();
    await expect(page.getByTestId("run-action-message")).toContainText(`Took over ${key}`);
    expect(await ticketState(request, key)).toMatchObject({ status: "refined", agent: "never" });
  });

  test("a run still starting offers nothing", async ({ page, request }) => {
    await signIn(page);
    const { key } = await ticketWithRun(request, "starting", { terminal: null });
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    await expect(page.getByTestId("runs").locator("li")).toHaveCount(1);
    await expect(page.getByTestId("status")).toHaveText("in_progress");
    await expect(page.getByTestId("runs").locator(".run-actions")).toHaveCount(0);
    await expect(page.getByTestId("run-wait")).toHaveCount(0);
  });

  test("while the workflow loads, the actions wait, and a line says so", async ({
    page,
    request,
  }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "stopped");
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/v1/projects/${slug}/workflow`, async (route) => {
      await held;
      await route.continue();
    });
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    const runs = page.getByTestId("runs");
    await expect(runs.getByTestId("run-wait")).toHaveText("Loading the project's workflow…");
    await expect(runs.locator(".run-actions")).toHaveCount(0);
    release();
    await expect(runs.locator(".run-actions button")).toHaveText([
      "Restart",
      "Take over",
      "Cancel run",
    ]);
    await expect(runs.getByTestId("run-wait")).toHaveCount(0);
  });

  test("a workflow that can't be loaded: only Cancel run, and the line says why", async ({
    page,
    request,
  }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "stopped");
    await page.route(`**/v1/projects/${slug}/workflow`, (route) =>
      route.fulfill({
        status: 500,
        json: { error: { code: "internal", message: "The workflow file is broken" } },
      }),
    );
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    const runs = page.getByTestId("runs");
    const wait = runs.getByTestId("run-wait");
    await expect(wait).toHaveAttribute("role", "alert");
    await expect(wait).toHaveText(
      "The workflow file is broken. Restart and Take over show once the project's workflow loads.",
    );
    await expect(runs.locator(".run-actions button")).toHaveText(["Cancel run"]);
  });

  test("a refused restart says why", async ({ page, request }) => {
    await signIn(page);
    const { key, run } = await ticketWithRun(request, "stopped");
    await page.route(`**/v1/runs/${run}/restart`, (route) =>
      route.fulfill({
        status: 409,
        json: { error: { code: "at_capacity", message: "self has no room" } },
      }),
    );
    await openQuiet(page, `/tickets/${key}?tab=runs`);
    await page.getByTestId("runs").getByRole("button", { name: "Restart" }).click();
    await expect(page.getByTestId("run-action-message")).toHaveText(
      `Couldn't restart ${key}: there is no room for another agent now. Self has no room. (at_capacity)`,
    );
  });
});
