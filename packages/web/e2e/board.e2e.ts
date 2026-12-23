/**
 * The Board page (§3.4): columns, swimlanes and cards; on large screens,
 * dragging a card to another column, with invalid targets dimmed and a
 * rejected move springing back with a toast; below 640 px, one column at a
 * time with tabs and swipes, and collapsible swimlanes; **Move to…** with
 * only the allowed targets, in both layouts.
 *
 * Every test makes its own project, so tests running at once don't meet.
 */
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { isPhone, quietInbox, seed } from "./support.ts";
import { E2E_TOKEN } from "./token.ts";

const AUTH = { Authorization: `Bearer ${E2E_TOKEN}` };

/** A slug and key prefix no other test (or browser project) uses. */
function uniqueProject(): { slug: string; prefix: string } {
  const id = `${test.info().project.name}${test.info().testId}${Date.now()}${Math.random()}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const hash = h.toString(36);
  return { slug: `b${hash}`, prefix: `B${hash.toUpperCase()}` };
}

interface Fixture {
  slug: string;
  story: string;
  /** A task under the story, in `todo`. */
  task: string;
  /** A task without a parent, in `todo`. */
  loose: string;
}

/** A project with a story, a task under it and a task without a parent. */
async function fixture(request: APIRequestContext): Promise<Fixture> {
  const { slug, prefix } = uniqueProject();
  const created = await request.post("/v1/projects", {
    headers: AUTH,
    data: { slug, name: slug, key_prefix: prefix, repo: `git@example.com:x/${slug}.git` },
  });
  expect(created.status()).toBe(201);
  const story = await createTicket(request, slug, { type: "story", title: "The pulse" });
  const task = await createTicket(request, slug, {
    type: "task",
    title: "Draw the rows",
    parent: story,
  });
  const loose = await createTicket(request, slug, { type: "task", title: "Set up CI" });
  return { slug, story, task, loose };
}

async function createTicket(
  request: APIRequestContext,
  slug: string,
  fields: Record<string, unknown>,
): Promise<string> {
  const response = await request.post(`/v1/projects/${slug}/tickets`, {
    headers: AUTH,
    data: { body: "## Acceptance criteria\n\n- [ ] It works\n", ...fields },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { ticket: { key: string } }).ticket.key;
}

/** Signs in and opens the project's board. */
async function openBoard(page: Page, slug: string): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Human token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
  // By its address, not a click on Home: other tests add projects to Home's
  // list all the time, and a row that moves between Playwright's check and
  // its click sends the click to another project (home.e2e.ts clicks through).
  await page.goto(`/projects/${slug}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(slug);
  await expect(page.getByTestId("board")).toBeVisible();
}

/** A desktop cell: the cards of one lane in one column. */
function cell(page: Page, lane: string, column: string): Locator {
  return page
    .getByTestId("board")
    .locator(`.lane-head[data-testid="lane-${lane}"] ~ .cell[data-column="${column}"]`)
    .first();
}

/** Drags with the mouse from the middle of `from` to the middle of `to`, holding before the drop. */
async function drag(page: Page, from: Locator, to: Locator, beforeDrop?: () => Promise<void>) {
  const start = await from.boundingBox();
  const end = await to.boundingBox();
  if (start === null || end === null) throw new Error("nothing to drag");
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2 + 12, start.y + start.height / 2 + 6, {
    steps: 3,
  });
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 8 });
  await beforeDrop?.();
  await page.mouse.up();
}

/** A swipe across the phone's column panel, played as touch pointer events. */
async function swipe(panel: Locator, fromX: number, toX: number): Promise<void> {
  await panel.evaluate(
    (element, [x0, x1]) => {
      const init = (x: number): PointerEventInit => ({
        bubbles: true,
        clientX: x,
        clientY: 300,
        pointerId: 7,
        pointerType: "touch",
        isPrimary: true,
      });
      element.dispatchEvent(new PointerEvent("pointerdown", init(x0 as number)));
      element.dispatchEvent(
        new PointerEvent("pointermove", init(((x0 as number) + (x1 as number)) / 2)),
      );
      element.dispatchEvent(new PointerEvent("pointerup", init(x1 as number)));
    },
    [fromX, toX],
  );
}

/** Where a card sits now, in either layout: its column's id. */
async function columnOf(page: Page, key: string): Promise<string | null> {
  return page
    .getByTestId(`card-${key}`)
    .evaluate((card) => card.closest<HTMLElement>("[data-column]")?.dataset.column ?? null);
}

/** Shows the column on a phone (its tab); nothing on desktop, where every column shows. */
async function showColumn(page: Page, column: string): Promise<void> {
  if (isPhone(page)) await page.getByTestId(`tab-${column}`).click();
}

test.describe("desktop", () => {
  test.beforeEach(({ page }) => {
    test.skip(isPhone(page), "desktop layout");
  });

  test("shows columns, swimlanes and cards with glyphs", async ({ page, request }) => {
    const f = await fixture(request);
    await openBoard(page, f.slug);
    await expect(page.getByTestId("column-todo")).toContainText("To do");
    await expect(page.getByTestId("column-triage").getByRole("button")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    // The cancelled state is hidden on the board (§6.4).
    await expect(page.getByTestId("column-cancelled")).toHaveCount(0);

    const lanes = page.getByTestId("board").locator(".lane-head");
    await expect(lanes).toHaveCount(2);
    await expect(lanes.nth(0)).toContainText(f.story);
    await expect(lanes.nth(0)).toContainText("The pulse");
    await expect(lanes.nth(1)).toContainText("No parent");

    const card = cell(page, f.story, "todo").getByTestId(`card-${f.task}`);
    await expect(card).toContainText("◌");
    await expect(card).toContainText("Draw the rows");
    await expect(card.getByRole("link")).toHaveAttribute("href", `/tickets/${f.task}`);
    await expect(cell(page, "(no parent)", "todo").getByTestId(`card-${f.loose}`)).toBeVisible();
  });

  test("an approved ticket waiting for its pull request shows ⧗ (§3.1)", async ({
    page,
    request,
  }) => {
    const f = await fixture(request);
    await seed(request, "run", {
      project: f.slug,
      key: f.task,
      state: "failed",
      status: "merging",
    });
    await openBoard(page, f.slug);
    const card = cell(page, f.story, "merging").getByTestId(`card-${f.task}`);
    await expect(card).toContainText("⧗");
    await expect(card).toContainText("approved, waiting for its pull request to merge");
  });

  test("dragging a card to an allowed column moves it", async ({ page, request }) => {
    const f = await fixture(request);
    await openBoard(page, f.slug);
    const card = page.getByTestId(`card-${f.task}`);
    await drag(page, card, page.getByTestId("column-refined"));
    await expect(cell(page, f.story, "refined").getByTestId(`card-${f.task}`)).toBeVisible();
    // The drag doesn't open the ticket.
    await expect(page).toHaveURL(new RegExp(`/projects/${f.slug}$`));
  });

  test("dims invalid targets while dragging; a rejected move springs back with a toast", async ({
    page,
    request,
  }) => {
    const f = await fixture(request);
    await quietInbox(page);
    await openBoard(page, f.slug);
    const card = page.getByTestId(`card-${f.task}`);
    // Other specs create inbox items in parallel, and their toasts sit over
    // the Done column; let the drop reach the column underneath them.
    await page.getByTestId("toasts").evaluate((stack: HTMLElement) => {
      stack.style.pointerEvents = "none";
    });
    await drag(page, card, page.getByTestId("column-done"), async () => {
      await expect(page.getByTestId("column-done")).toHaveAttribute("data-target", "invalid");
      await expect(page.getByTestId("column-refined")).toHaveAttribute("data-target", "allowed");
      await expect(page.getByTestId("column-todo")).toHaveAttribute("data-target", "origin");
      expect(
        await page
          .getByTestId("column-done")
          .evaluate((element) => Number(getComputedStyle(element).opacity)),
      ).toBeLessThan(1);
    });
    const toast = page.getByTestId("toasts").locator(".toast", { hasText: f.task });
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(`${f.task} can't move to Done`);
    // The default workflow moves a ticket to done itself when its pull request
    // merges (§8.5); the person is told so.
    await expect(toast).toContainText("todo → done is for system, not human");
    // The card is back where it was, and the drag is over.
    await expect(page.locator(".card.ghost")).toHaveCount(0);
    await expect(cell(page, f.story, "todo").getByTestId(`card-${f.task}`)).toBeVisible();
    await expect(page.getByTestId("column-done")).not.toHaveAttribute("data-target", /.*/);
    await expect(page).toHaveURL(new RegExp(`/projects/${f.slug}$`));
  });

  test("lanes and columns collapse; collapsed lanes show counts and are kept", async ({
    page,
    request,
  }) => {
    const f = await fixture(request);
    await openBoard(page, f.slug);
    await page.getByRole("button", { name: `Collapse ${f.story}` }).click();
    await expect(page.getByTestId(`card-${f.task}`)).toHaveCount(0);
    await expect(cell(page, f.story, "todo")).toHaveText("1");
    await page.reload();
    await expect(page.getByRole("button", { name: `Expand ${f.story}` })).toBeVisible();
    await page.getByRole("button", { name: `Expand ${f.story}` }).click();
    await expect(page.getByTestId(`card-${f.task}`)).toBeVisible();

    await page.getByTestId("column-todo").getByRole("button").click();
    await expect(page.getByTestId(`card-${f.task}`)).toHaveCount(0);
    await expect(cell(page, "(no parent)", "todo")).toHaveText("1");
  });

  test("a click on a card opens its ticket", async ({ page, request }) => {
    const f = await fixture(request);
    await openBoard(page, f.slug);
    await page.getByTestId(`card-${f.loose}`).getByRole("link").click();
    await expect(page).toHaveURL(new RegExp(`/tickets/${f.loose}$`));
  });
});

test.describe("phone", () => {
  test.beforeEach(({ page }) => {
    test.skip(!isPhone(page), "phone layout");
  });

  test("shows one column at a time, with tabs and swipes", async ({ page, request }) => {
    const f = await fixture(request);
    await openBoard(page, f.slug);
    const tabs = page.getByRole("tablist", { name: "Columns" });
    await expect(tabs.getByRole("tab")).toHaveText([
      /Triage/,
      /To do/,
      /Refined/,
      /In progress/,
      /Agent review/,
      /Human review/,
      /Merging/,
      /Done/,
    ]);
    // The first column that isn't collapsed shows first.
    await expect(page.getByTestId("tab-todo")).toHaveAttribute("aria-selected", "true");
    const panel = page.getByTestId("column-panel");
    await expect(panel.getByTestId(`card-${f.task}`)).toBeVisible();
    await expect(panel.getByTestId(`card-${f.loose}`)).toBeVisible();

    await page.getByTestId("tab-refined").click();
    await expect(panel).toContainText("Nothing in Refined.");
    await expect(panel.getByTestId(`card-${f.task}`)).toHaveCount(0);

    // Swiping left shows the next column, right the one before.
    await swipe(panel, 300, 80);
    await expect(page.getByTestId("tab-in_progress")).toHaveAttribute("aria-selected", "true");
    await swipe(panel, 80, 300);
    await swipe(panel, 80, 300);
    await expect(page.getByTestId("tab-todo")).toHaveAttribute("aria-selected", "true");
    await expect(panel.getByTestId(`card-${f.task}`)).toBeVisible();
    // A short swipe changes nothing.
    await swipe(panel, 200, 180);
    await expect(page.getByTestId("tab-todo")).toHaveAttribute("aria-selected", "true");

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test("swimlanes are collapsible sections", async ({ page, request }) => {
    const f = await fixture(request);
    await openBoard(page, f.slug);
    const lane = page.getByTestId(`lane-${f.story}`);
    await expect(lane).toContainText("The pulse");
    await expect(lane.getByTestId(`card-${f.task}`)).toBeVisible();
    await lane.getByRole("button", { name: `Collapse ${f.story}` }).click();
    await expect(lane.getByTestId(`card-${f.task}`)).toHaveCount(0);
    await expect(lane).toContainText("1 cards");
    await expect(page.getByTestId("lane-(no parent)").getByTestId(`card-${f.loose}`)).toBeVisible();
    await lane.getByRole("button", { name: `Expand ${f.story}` }).click();
    await expect(lane.getByTestId(`card-${f.task}`)).toBeVisible();
  });
});

test("Move to… offers only the allowed targets and moves the card", async ({ page, request }) => {
  const f = await fixture(request);
  await openBoard(page, f.slug);
  await page.getByRole("button", { name: `Actions for ${f.task}` }).click();
  const menu = page.getByRole("menu", { name: `${f.task} actions` });
  const moves = menu.getByRole("group", { name: "Move to…" }).getByRole("menuitem");
  // From `todo` the person may go to `refined` or `cancelled` (§6.4), nowhere else.
  await expect(moves).toHaveText(["Refined", "Cancelled"]);
  await moves.filter({ hasText: "Refined" }).click();
  await expect(menu).toHaveCount(0);
  await showColumn(page, "refined");
  await expect.poll(() => columnOf(page, f.task)).toBe("refined");
});

test("a move the engine rejects after Move to… leaves the card and says why", async ({
  page,
  request,
}) => {
  const f = await fixture(request);
  await quietInbox(page);
  // The targets are stale: they offer `done`, which the engine refuses.
  await page.route(`**/v1/tickets/${f.loose}/transitions`, (route) =>
    route.fulfill({
      json: {
        ticket: f.loose,
        status: "todo",
        transitions: [{ to: "done", allowed: true }],
      },
    }),
  );
  await openBoard(page, f.slug);
  await page.getByRole("button", { name: `Actions for ${f.loose}` }).click();
  await page.getByRole("menuitem", { name: "Done" }).click();
  const toast = page.getByTestId("toasts").locator(".toast", { hasText: f.loose });
  await expect(toast).toBeVisible();
  // Only the board moves a ticket to done, when its pull request merges (§8.5).
  await expect(toast).toContainText("todo → done is for system, not human");
  expect(await columnOf(page, f.loose)).toBe("todo");
});

test("a move that went through with a warning says it in a toast (§8.5)", async ({
  page,
  request,
}) => {
  const f = await fixture(request);
  await quietInbox(page);
  // The move is the engine's own; the warning is one of `push_base`, which needs a node.
  await page.route(`**/v1/tickets/${f.loose}/transition`, async (route) => {
    const response = await route.fetch();
    const answer = (await response.json()) as Record<string, unknown>;
    await route.fulfill({
      response,
      json: {
        ...answer,
        warnings: [{ message: "the local main has commits of its own" }, { message: "look there" }],
      },
    });
  });
  await openBoard(page, f.slug);
  await page.getByRole("button", { name: `Actions for ${f.loose}` }).click();
  await page.getByRole("menuitem", { name: "Refined" }).click();
  const toast = page.getByTestId("toasts").locator(".toast", { hasText: f.loose });
  await expect(toast).toHaveClass(/warning/);
  await expect(toast).toContainText(`${f.loose} moved to Refined`);
  await expect(toast).toContainText("the local main has commits of its own; look there");
  await showColumn(page, "refined");
  expect(await columnOf(page, f.loose)).toBe("refined");
});

test("the board follows changes live", async ({ page, request }) => {
  const f = await fixture(request);
  await openBoard(page, f.slug);
  const response = await request.post(`/v1/tickets/${f.loose}/transition`, {
    headers: AUTH,
    data: { to: "refined" },
  });
  expect(response.status()).toBe(200);
  await showColumn(page, "refined");
  await expect.poll(() => columnOf(page, f.loose)).toBe("refined");
});

test("the filter narrows the cards", async ({ page, request }) => {
  const f = await fixture(request);
  await openBoard(page, f.slug);
  await page.getByLabel("Filter").fill("set up");
  await expect(page.getByTestId(`card-${f.loose}`)).toBeVisible();
  await expect(page.getByTestId(`card-${f.task}`)).toHaveCount(0);
  await page.getByLabel("Filter").fill("");
  await expect(page.getByTestId(`card-${f.task}`)).toBeVisible();
});

test("a project that doesn't exist says so", async ({ page, request }) => {
  const f = await fixture(request);
  await openBoard(page, f.slug);
  await page.goto("/projects/no-such-project");
  await expect(page.getByText("There's no project")).toBeVisible();
});
