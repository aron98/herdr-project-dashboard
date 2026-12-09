/**
 * The breadcrumb (§3.4): every page shows where it sits, every part leads to
 * its page, the project part switches projects in one step, and on phones
 * the parts before the last two wait under an overflow without the page
 * scrolling sideways.
 */
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { FIXTURE_URL, type FixtureRun } from "./fixture.ts";
import {
  createProject,
  createTicket,
  crumbLink,
  expectNoSidewaysScroll,
  isPhone,
  open,
  seed,
  signIn,
} from "./support.ts";

function breadcrumb(page: Page): Locator {
  return page.getByTestId("breadcrumb");
}

/** The parts shown, in order; on phones the overflow button is left out. */
async function shownParts(page: Page): Promise<string[]> {
  const parts = breadcrumb(page).getByTestId("crumb").filter({ visible: true });
  return (await parts.locator(".crumb-label").allTextContents()).map((t) => t.trim());
}

/**
 * Checks the breadcrumb is `parts`: all of them on a desktop, the last two
 * on a phone with the rest under the overflow. The last part is the page.
 */
async function expectParts(page: Page, parts: string[]): Promise<void> {
  const last = parts.at(-1) ?? "";
  await expect(breadcrumb(page).locator('[aria-current="page"]')).toHaveText(last);
  if (!isPhone(page) || parts.length <= 2) {
    await expect.poll(() => shownParts(page)).toEqual(parts);
    await expect(breadcrumb(page).getByRole("button", { name: "More of the path" })).toBeHidden();
  } else {
    await expect.poll(() => shownParts(page)).toEqual(parts.slice(-2));
    const more = breadcrumb(page).getByRole("button", { name: "More of the path" });
    await more.click();
    await expect(page.getByTestId("crumb-overflow").getByRole("link")).toHaveText(
      parts.slice(0, -2),
    );
    await more.click();
    await expect(page.getByTestId("crumb-overflow")).toBeHidden();
  }
  await expectNoSidewaysScroll(page);
}

async function startRun(
  request: APIRequestContext,
  slug: string,
  ticket: string,
): Promise<FixtureRun> {
  const run = await request.post(`${FIXTURE_URL}/runs`, {
    data: { project: slug, ticket, history: "" },
  });
  expect(run.ok()).toBe(true);
  return (await run.json()) as FixtureRun;
}

test("every page shows its breadcrumb, and each part leads to its page", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Show the crumbs", body: "Body" });
  await signIn(page);

  // Home, then its inbox filtered to the project.
  await expectParts(page, ["Home"]);
  await expect(page).toHaveTitle(/(^|\) )Herdr Board$/);
  await open(page, `/?project=${slug}`);
  await expectParts(page, ["Home", slug]);

  // Board.
  await open(page, `/projects/${slug}`);
  await expectParts(page, ["Home", slug]);
  await expect(page).toHaveTitle(new RegExp(`${slug} · Herdr Board$`));
  await crumbLink(page, "Home").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");

  // Workflow, back to the board.
  await open(page, `/projects/${slug}/workflow`);
  await expectParts(page, ["Home", slug, "Workflow"]);
  await crumbLink(page, slug).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));

  // Ticket and its tab, back to the ticket, the board and Home.
  await open(page, `/tickets/${key}?tab=history`);
  await expectParts(page, ["Home", slug, key, "History"]);
  await expect(page).toHaveTitle(new RegExp(`History · ${key} · ${slug} · Herdr Board$`));
  await crumbLink(page, key).click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${key}$`));
  await expectParts(page, ["Home", slug, key]);
  await crumbLink(page, slug).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));

  // Agent: its ticket opens on the Runs tab.
  const { run } = await startRun(request, slug, key);
  await open(page, `/runs/${run}/agent`);
  await expectParts(page, ["Home", slug, key, "Agent"]);
  await crumbLink(page, key).click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${key}\\?tab=runs$`));

  // Draft, back to its project.
  const draft = `d-${slug}`;
  await seed(request, "draft", {
    project: slug,
    id: draft,
    tickets: [{ ref: "one", type: "task", title: "One", body: "Body" }],
    prompt: "Break it down",
  });
  await open(page, `/drafts/${draft}`);
  await expectParts(page, ["Home", slug, "Draft"]);
  await crumbLink(page, slug).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));

  // Settings.
  await open(page, "/settings");
  await expectParts(page, ["Home", "Settings"]);
  await crumbLink(page, "Home").click();
  await expect(page).toHaveURL(/\/$/);
});

test("the project switcher changes project in one step", async ({ page, request }) => {
  const first = await createProject(request);
  const second = await createProject(request);
  await signIn(page);

  // From a board to the other project's board.
  await open(page, `/projects/${first}`);
  await expectParts(page, ["Home", first]);
  await breadcrumb(page).getByRole("button", { name: "Switch project" }).click();
  const switcher = page.getByTestId("project-switcher");
  await expect(switcher.getByLabel("Find a project")).toBeFocused();
  await switcher.getByLabel("Find a project").fill(second);
  await switcher.getByRole("link", { name: second, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${second}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(second);
  await expectParts(page, ["Home", second]);
  await expect(switcher).toBeHidden();

  // From a workflow to the other project's workflow, with Enter on the filter.
  await open(page, `/projects/${second}/workflow`);
  await breadcrumb(page).getByRole("button", { name: "Switch project" }).click();
  await switcher.getByLabel("Find a project").fill(first);
  await switcher.getByLabel("Find a project").press("Enter");
  await expect(page).toHaveURL(new RegExp(`/projects/${first}/workflow$`));
  await expectParts(page, ["Home", first, "Workflow"]);

  // Esc closes it without moving.
  await breadcrumb(page).getByRole("button", { name: "Switch project" }).click();
  await expect(switcher).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(switcher).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/projects/${first}/workflow$`));
});

test("the project switcher goes from a ticket to the other project's board", async ({
  page,
  request,
}) => {
  const first = await createProject(request);
  const second = await createProject(request);
  const key = await createTicket(request, first, { title: "Switch from here", body: "Body" });
  await signIn(page);

  // The ticket's project part shows once the ticket has loaded, with its switcher.
  await open(page, `/tickets/${key}`);
  await expectParts(page, ["Home", first, key]);
  await breadcrumb(page).getByRole("button", { name: "Switch project" }).click();
  const filter = page.getByTestId("project-switcher").getByLabel("Find a project");
  await expect(filter).toBeFocused();
  await filter.fill(second);
  await filter.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/projects/${second}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(second);
  await expectParts(page, ["Home", second]);

  // Back on the ticket, its project part comes back.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/tickets/${key}$`));
  await expectParts(page, ["Home", first, key]);
});
