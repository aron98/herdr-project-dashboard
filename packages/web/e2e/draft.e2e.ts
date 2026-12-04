/**
 * The Draft page (§3.4, §9.1): the checkbox tree, editing a proposed
 * ticket, Accept (creating the checked tickets), Discard (asking first),
 * the engine's problems on the tickets they concern, and a draft gone
 * elsewhere.
 */
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import {
  AUTH,
  createProject,
  expectNoSidewaysScroll,
  open,
  read,
  seed,
  signIn,
} from "./support.ts";

const TREE = [
  {
    ref: "drawer",
    type: "epic",
    title: "Pulse drawer",
    body: "## Description\n\nThe **drawer**. <i>raw</i>\n",
    children: [
      { ref: "row", type: "task", title: "Pulse row", body: "One row per project." },
      {
        ref: "toggle",
        type: "task",
        title: "Drawer toggle",
        body: "A key opens it.",
        depends_on: ["row"],
      },
    ],
  },
];

async function seedDraft(request: APIRequestContext): Promise<{ slug: string; id: string }> {
  const slug = await createProject(request);
  const id = `d-${slug}`;
  await seed(request, "draft", {
    project: slug,
    id,
    tickets: TREE,
    prompt: "Break the **pulse** down",
  });
  return { slug, id };
}

function line(page: Page, ref: string) {
  return page.locator(`.draft-row[data-ref="${ref}"]`);
}

test("a draft acceptance creates the checked tickets, edited", async ({ page, request }) => {
  const { slug, id } = await seedDraft(request);
  await signIn(page);
  await open(page, `/drafts/${id}`);

  const tree = page.getByTestId("draft-tree");
  await expect(tree.locator(".draft-row")).toHaveCount(3);
  await expect(page.locator(".markdown.prompt strong")).toHaveText("pulse");
  await expect(line(page, "toggle")).toContainText("→ Pulse row");
  await expect(page.getByText("3 of 3 checked")).toBeVisible();
  await expectNoSidewaysScroll(page);

  // A parent's box doesn't change its children's.
  await line(page, "drawer").getByRole("checkbox").uncheck();
  await expect(line(page, "row").getByRole("checkbox")).toBeChecked();
  await line(page, "drawer").getByRole("checkbox").check();

  // Uncheck one, edit another's title and open a body as markdown.
  await line(page, "toggle").getByRole("checkbox").uncheck();
  await expect(page.getByText("2 of 3 checked")).toBeVisible();
  await line(page, "row").locator(".draft-open").click();
  await line(page, "row").getByLabel("Title").fill("Pulse rows");
  await expect(line(page, "row")).toContainText("Pulse rows");
  await expect(line(page, "toggle")).toContainText("→ Pulse rows");
  await line(page, "drawer").locator(".draft-open").click();
  await line(page, "drawer").getByRole("button", { name: "Preview" }).click();
  await expect(line(page, "drawer").locator(".markdown strong")).toHaveText("drawer");
  await expect(line(page, "drawer").locator(".markdown")).toContainText("<i>raw</i>");

  await page.getByRole("button", { name: "Accept" }).click();
  const done = page.getByRole("status").filter({ hasText: "Created" });
  await expect(done).toBeVisible();
  await expect(done).toContainText("in todo");
  const links = page.locator(".created a");
  await expect(links).toHaveCount(2);

  const { tickets } = await read<{ tickets: { key: string; title: string; parent?: string }[] }>(
    request,
    `/v1/projects/${slug}/tickets`,
  );
  expect(tickets.map((t) => t.title).sort()).toEqual(["Pulse drawer", "Pulse rows"]);
  const epic = tickets.find((t) => t.title === "Pulse drawer");
  expect(tickets.find((t) => t.title === "Pulse rows")?.parent).toBe(epic?.key);
  const gone = await request.get(`/v1/drafts/${id}`, { headers: AUTH });
  expect(gone.status()).toBe(404);

  await links.first().click();
  await expect(page).toHaveURL(/\/tickets\/[A-Z0-9]+-\d+$/);
  await expect(page.getByTestId("ticket")).toBeVisible();
});

test("Check all, Uncheck all and Revert", async ({ page, request }) => {
  const { id } = await seedDraft(request);
  await signIn(page);
  await open(page, `/drafts/${id}`);
  const revert = page.getByRole("button", { name: "Revert" });
  await expect(revert).toBeDisabled();
  await page.getByRole("button", { name: "Uncheck all" }).click();
  await expect(page.getByText("0 of 3 checked")).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept" })).toBeDisabled();
  await page.getByRole("button", { name: "Check all", exact: true }).click();
  await expect(page.getByText("3 of 3 checked")).toBeVisible();
  await line(page, "row").locator(".draft-open").click();
  await line(page, "row").getByLabel("Title").fill("Changed");
  await revert.click();
  await expect(line(page, "row")).toContainText("Pulse row");
  await expect(line(page, "row")).not.toContainText("Changed");
});

test("the engine's problems show on the ticket they concern", async ({ page, request }) => {
  const { id } = await seedDraft(request);
  await signIn(page);
  await open(page, `/drafts/${id}`);
  await line(page, "toggle").locator(".draft-open").click();
  await line(page, "toggle").getByLabel("Depends on").fill("nowhere");
  await page.getByRole("button", { name: "Accept" }).click();
  await expect(line(page, "toggle")).toHaveClass(/invalid/);
  await expect(line(page, "toggle").locator(".field-problem")).toBeVisible();
  await expect(page.locator(".save-bar [role=alert]")).toBeVisible();
  // Nothing was created; the draft stays.
  const still = await request.get(`/v1/drafts/${id}`, { headers: AUTH });
  expect(still.status()).toBe(200);
});

test("Discard asks on the page first", async ({ page, request }) => {
  const { id } = await seedDraft(request);
  await signIn(page);
  await open(page, `/drafts/${id}`);
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(page.getByText("Discard this draft?")).toBeVisible();
  await page.getByRole("button", { name: "Keep" }).click();
  await expect(page.getByText("Discard this draft?")).toHaveCount(0);

  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Discarded" })).toBeVisible();
  const gone = await request.get(`/v1/drafts/${id}`, { headers: AUTH });
  expect(gone.status()).toBe(404);
});

test("a draft discarded elsewhere reads as gone", async ({ page, request }) => {
  const { id } = await seedDraft(request);
  await signIn(page);
  await open(page, `/drafts/${id}`);
  await expect(page.getByTestId("draft-tree")).toBeVisible();
  const response = await request.delete(`/v1/drafts/${id}`, { headers: AUTH });
  expect(response.status()).toBe(200);
  await expect(page.getByText("This draft is gone")).toBeVisible();
});

test("leaving with edits not yet accepted asks on the page first", async ({ page, request }) => {
  const { slug, id } = await seedDraft(request);
  await signIn(page);
  await open(page, `/drafts/${id}`);
  const project = page.getByTestId("draft").getByRole("link", { name: slug });
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });

  // Without edits, nothing asks.
  await project.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
  await page.goBack();
  await expect(page.getByTestId("draft-tree")).toBeVisible();

  await line(page, "row").getByRole("checkbox").uncheck();
  await project.click();
  await expect(question).toContainText("Leave without accepting your edits?");
  await question.getByRole("button", { name: "Stay" }).click();
  await expect(page).toHaveURL(new RegExp(`/drafts/${id}$`));
  await expect(line(page, "row").getByRole("checkbox")).not.toBeChecked();

  await project.click();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
  // The draft is untouched.
  const still = await request.get(`/v1/drafts/${id}`, { headers: AUTH });
  expect(still.status()).toBe(200);
});
