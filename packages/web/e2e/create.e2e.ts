/**
 * Starting things from the web board (§3.4, §13.4): New project from Home,
 * New ticket and New from prompt from the board, each with the engine's
 * refusals, and the question before unsent text is lost.
 */
import { expect, type Page, test } from "@playwright/test";
import {
  browserDialogs,
  createProject,
  crumb,
  expectNoSidewaysScroll,
  open,
  quietInbox,
  read,
  signIn,
  uniqueProject,
} from "./support.ts";

async function startProject(page: Page, slug: string, prefix: string): Promise<void> {
  await page.getByRole("link", { name: "New project" }).click();
  const create = page.getByRole("button", { name: "Create" });
  await expect(create).toBeDisabled();
  await page.getByLabel("Slug").fill(slug);
  await page.getByLabel("Name", { exact: true }).fill("A new one");
  await page.getByLabel("Key prefix").fill(prefix);
  await page.getByLabel("Repository").fill(`git@example.com:x/${slug}.git`);
}

test("New project creates it with its clones and opens its board", async ({ page, request }) => {
  const { slug, prefix } = uniqueProject();
  await quietInbox(page);
  await signIn(page);
  await startProject(page, slug, prefix);
  await page.getByLabel("Clone on gpu-box").fill("~/src/new");
  await page.getByLabel("Default node").selectOption("gpu-box");
  await expectNoSidewaysScroll(page);
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(slug);
  const { project } = await read<{ project: Record<string, unknown> }>(
    request,
    `/v1/projects/${slug}`,
  );
  expect(project).toMatchObject({
    name: "A new one",
    key_prefix: prefix,
    default_node: "gpu-box",
    nodes: { "gpu-box": { clone: "~/src/new" } },
  });
});

test("New project shows the engine's refusal under its field", async ({ page, request }) => {
  const taken = await createProject(request);
  await quietInbox(page);
  await signIn(page);
  await startProject(page, taken, "not a prefix");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.locator(".field.invalid")).toHaveCount(1);
  // Editing the field clears its problem; the page asks before it is left.
  await page.locator(".field.invalid input").fill("OTHER1");
  await expect(page.locator(".field.invalid")).toHaveCount(0);
  await crumb(page).getByRole("link", { name: "Home" }).click();
  await expect(page.getByText("Leave without creating this project?")).toBeVisible();
  await page.getByRole("button", { name: "Stay" }).click();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("A new one");
});

test("New ticket creates it from the board and opens it", async ({ page, request }) => {
  const slug = await createProject(request);
  await quietInbox(page);
  await signIn(page);
  await open(page, `/projects/${slug}`);
  await page.getByRole("link", { name: "New ticket" }).click();
  await expect(crumb(page)).toContainText("New ticket");
  const create = page.getByRole("button", { name: "Create" });
  await expect(create).toBeDisabled();
  await page.getByLabel("Title").fill("From the web");
  await page.getByLabel("Type").selectOption("bug");
  await page.getByLabel("Labels").fill("ui, web");
  await page.getByLabel("Description").fill("## Description\n\nIt **works**.\n");
  await page.getByLabel("Depends on").fill("NOPE");
  await expectNoSidewaysScroll(page);

  // Refused: nothing is created, and the problem stands under its field.
  await create.click();
  await expect(page.locator(".field.invalid")).toContainText('"NOPE"');
  await expect(page.getByText("Not created: Depends on has a problem")).toBeVisible();
  const path = `/v1/projects/${slug}/tickets`;
  expect((await read<{ tickets: unknown[] }>(request, path)).tickets).toEqual([]);

  await page.getByLabel("Depends on").fill("");
  await create.click();
  await expect(page).toHaveURL(/\/tickets\/[A-Z0-9]+-1$/);
  await expect(page.getByTestId("status")).toHaveText("todo");
  await expect(page.locator(".markdown strong")).toHaveText("works");
  const { tickets } = await read<{ tickets: Record<string, unknown>[] }>(request, path);
  expect(tickets).toEqual([
    expect.objectContaining({ title: "From the web", type: "bug", labels: ["ui", "web"] }),
  ]);
});

test("New from prompt starts a planning run, and shows a refusal", async ({ page, request }) => {
  const slug = await createProject(request);
  await quietInbox(page);
  await signIn(page);
  await open(page, `/projects/${slug}`);
  await page.getByRole("button", { name: "New from prompt" }).click();
  const sheet = page.getByRole("dialog", { name: "New from prompt" });
  const start = sheet.getByRole("button", { name: "Start planning" });
  await expect(start).toBeDisabled();
  const prompt = sheet.getByLabel("What should be done?");
  await prompt.fill("Break the drawer down");

  // The e2e engine starts no runs: a real refusal, with the prompt kept.
  await start.click();
  await expect(sheet.getByRole("alert")).toHaveText("The engine can't start runs.");
  await expect(prompt).toHaveValue("Break the drawer down");

  // Esc doesn't throw a typed prompt away.
  await prompt.press("Escape");
  await expect(sheet.getByText("Close without sending the prompt?")).toBeVisible();
  await sheet.getByRole("button", { name: "Keep writing" }).click();

  let sent: unknown;
  await page.route(`**/v1/projects/${slug}/plan`, async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { run: { id: "r_plan", state: "starting" } } });
  });
  await start.click();
  await expect(sheet).toBeHidden();
  await expect(page.getByTestId("toasts")).toContainText("Planning run r_plan started");
  expect(sent).toEqual({ prompt: "Break the drawer down" });
});

test("a typed prompt is asked about before Back, signing out or a reload", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const dialogs = browserDialogs(page);
  await quietInbox(page);
  await signIn(page);
  await page.getByRole("link", { name: "New project" }).click();
  await crumb(page).getByRole("link", { name: "Home" }).click();
  await page.locator(`a[href="/projects/${slug}"]`).first().click();
  await page.getByRole("button", { name: "New from prompt" }).click();
  const prompt = page.getByLabel("What should be done?");
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });
  await prompt.fill("Break the drawer down");

  await page.goBack();
  await expect(question).toContainText("Leave without sending the prompt?");
  await question.getByRole("button", { name: "Stay" }).click();
  await expect(prompt).toHaveValue("Break the drawer down");

  // The sheet covers the header; the keyboard still reaches it.
  await page.getByRole("button", { name: "Sign out" }).press("Enter");
  await question.getByRole("button", { name: "Stay" }).click();
  await expect(prompt).toHaveValue("Break the drawer down");

  expect(dialogs).toEqual([]);
  await page.reload();
  expect(dialogs).toEqual(["beforeunload"]);

  await page.getByRole("button", { name: "New from prompt" }).click();
  await prompt.fill("Another");
  await page.goBack();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(/\/$/);
});
