/**
 * Run actions (§7.8) on the web: Restart, Take over and Cancel run on a
 * stopped or blocked run's inbox item (Home), and on the latest
 * implementation run on the Ticket page's Runs tab. Take over and Cancel
 * run ask first; the engine's refusals are shown with their reason.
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
 * (an implementation run, the ticket in `in_progress`, unless `over` says).
 */
async function ticketWithRun(
  request: APIRequestContext,
  state: "stopped" | "failed" | "blocked" | "working",
  over: { kind?: "implement" | "review"; status?: string } = {},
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
 * Home with the inbox of the test's project only: the shared engine's inbox
 * holds every other test's items and refetches on each change, so a long
 * list would move under the click.
 */
async function openInbox(page: Page, slug: string): Promise<void> {
  await openQuiet(page, `/?project=${slug}`);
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

  test("a review run's item offers only Cancel run", async ({ page, request }) => {
    await signIn(page);
    const { slug, key } = await ticketWithRun(request, "blocked", {
      kind: "review",
      status: "agent_review",
    });
    await openInbox(page, slug);
    const item = inboxItem(page, key);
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
