/**
 * The Schedules page (§3.4, §10): list, switch, create, edit and delete,
 * the engine's problems under the fields, and a change made elsewhere
 * while a schedule is edited.
 */
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import {
  AUTH,
  createProject,
  expectNoSidewaysScroll,
  open,
  quietInbox,
  read,
  signIn,
} from "./support.ts";

interface Schedule {
  id: string;
  cron: string;
  enabled?: boolean;
  template: Record<string, unknown>;
  body: string;
}

async function setUp(page: Page, request: APIRequestContext): Promise<string> {
  const slug = await createProject(request);
  const response = await request.post(`/v1/projects/${slug}/schedules`, {
    headers: AUTH,
    data: {
      id: "weekly-deps",
      cron: "0 6 * * 1",
      spawn_into: "todo",
      template: { type: "task", title: "Update dependencies" },
      body: "All of them.",
    },
  });
  expect(response.status()).toBe(201);
  await quietInbox(page);
  await signIn(page);
  return slug;
}

const list = async (request: APIRequestContext, slug: string) =>
  (await read<{ schedules: Schedule[] }>(request, `/v1/projects/${slug}/schedules`)).schedules;

const change = (request: APIRequestContext, slug: string, data: unknown) =>
  request.patch(`/v1/projects/${slug}/schedules/weekly-deps`, { headers: AUTH, data });

test("a schedule is switched off and on from its line", async ({ page, request }) => {
  const slug = await setUp(page, request);
  await open(page, `/projects/${slug}`);
  await page.getByRole("link", { name: "Schedules" }).click();
  const line = page.getByTestId("schedule-weekly-deps");
  await expect(line).toContainText("⏲");
  await expectNoSidewaysScroll(page);
  const toggle = line.getByRole("switch", { name: "weekly-deps enabled" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(line).toContainText("disabled");
  expect((await list(request, slug))[0]?.enabled).toBe(false);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect((await list(request, slug))[0]?.enabled).toBe(true);
});

test("a new schedule is created, with the engine's problems first", async ({ page, request }) => {
  const slug = await setUp(page, request);
  await open(page, `/projects/${slug}/schedules`);
  await page.getByRole("link", { name: "New schedule" }).click();
  await page.getByLabel("Id", { exact: true }).fill("nightly");
  await page.getByLabel("Cron").fill("0 7 * * 9");
  await page.getByLabel("Title").fill("Report {{date}}");
  await page.getByLabel("Labels").fill("ops");
  // The sections fold, and keep what was typed.
  const section = page.getByTestId("section-template").locator("summary");
  await section.click();
  await expect(page.getByLabel("Labels")).toBeHidden();
  await section.click();
  await expect(page.getByLabel("Labels")).toHaveValue("ops");
  await expect(page.getByLabel("Create in")).toHaveValue("todo");
  await expectNoSidewaysScroll(page);
  const save = page.getByRole("button", { name: "Save" });
  await save.click();
  await expect(page.locator(".field.invalid")).toHaveCount(1);
  await page.getByLabel("Cron").fill("0 7 * * *");
  await save.click();
  await expect(page).toHaveURL(/\?id=nightly$/);
  await expect(page.getByTestId("schedule-nightly")).toContainText("Report {{date}}");
  expect((await list(request, slug)).find((s) => s.id === "nightly")).toMatchObject({
    cron: "0 7 * * *",
    template: { title: "Report {{date}}", type: "task", labels: ["ops"] },
  });
});

test("a schedule can be called new, and another be created after it", async ({ page, request }) => {
  const slug = await setUp(page, request);
  await open(page, `/projects/${slug}/schedules`);
  const create = page.getByRole("link", { name: "New schedule" });
  const id = page.getByLabel("Id", { exact: true });
  await create.click();
  await id.fill("new");
  await page.getByLabel("Cron").fill("0 7 * * *");
  await page.getByLabel("Title").fill("Called new");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(/\?id=new$/);
  await expect(page.getByRole("heading", { name: "new", exact: true })).toBeVisible();

  // It is edited as any other.
  await page.getByLabel("Cron").fill("0 8 * * *");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  expect((await list(request, slug)).find((s) => s.id === "new")?.cron).toBe("0 8 * * *");

  await create.click();
  await expect(page.getByRole("heading", { name: "New schedule" })).toBeVisible();
  await expect(id).toHaveValue("");
});

test("an edit is saved, and asked about before it is left", async ({ page, request }) => {
  const slug = await setUp(page, request);
  await open(page, `/projects/${slug}/schedules?id=weekly-deps`);
  await page.getByLabel("Description").fill("Only the direct ones.");
  await page.getByRole("link", { name: "New schedule" }).click();
  await expect(page.getByText("Leave without saving this schedule?")).toBeVisible();
  await page.getByRole("button", { name: "Stay" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  expect((await list(request, slug))[0]?.body).toContain("Only the direct ones.");
});

test("a change elsewhere to an edited field asks before a save", async ({ page, request }) => {
  const slug = await setUp(page, request);
  await open(page, `/projects/${slug}/schedules?id=weekly-deps`);
  const cron = page.getByLabel("Cron");
  await cron.fill("0 7 * * 1");
  // Another field is followed; the edit stays.
  await change(request, slug, { template: { title: "Update them" } });
  await expect(page.getByLabel("Title")).toHaveValue("Update them");
  await expect(cron).toHaveValue("0 7 * * 1");

  await change(request, slug, { cron: "0 8 * * 1" });
  const conflict = page.getByTestId("schedule-conflict");
  await expect(conflict).toContainText("Cron: now 0 8 * * 1; yours 0 7 * * 1");
  const save = page.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();
  await conflict.getByRole("button", { name: "Keep mine" }).click();
  await save.click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  expect((await list(request, slug))[0]?.cron).toBe("0 7 * * 1");
});

test("a stale write is refused by the engine and says so", async ({ page, request }) => {
  const slug = await setUp(page, request);
  await open(page, `/projects/${slug}/schedules`);
  const toggle = page.getByRole("switch", { name: "weekly-deps enabled" });
  await expect(toggle).toBeVisible();
  // Changed just before the click arrives: the page hasn't read it yet.
  await page.route("**/schedules/weekly-deps?version=*", async (route) => {
    await change(request, slug, { cron: "0 9 * * 1" });
    await page.unroute("**/schedules/weekly-deps?version=*");
    await route.continue();
  });
  await toggle.click();
  await expect(page.getByRole("alert")).toContainText("weekly-deps not changed");
  await expect(page.getByTestId("schedule-weekly-deps")).toContainText("0 9 * * 1");
  expect((await list(request, slug))[0]?.enabled ?? true).toBe(true);
});

test("Delete asks first", async ({ page, request }) => {
  const slug = await setUp(page, request);
  await open(page, `/projects/${slug}/schedules?id=weekly-deps`);
  await page.getByRole("button", { name: "Delete…" }).click();
  const question = page.getByRole("alertdialog", { name: "Delete" });
  await expect(question).toContainText("The tickets it created stay.");
  // A sheet, full screen on phones (§3.4).
  const viewport = page.viewportSize();
  const sheet = await page.locator(".sheet").boundingBox();
  if ((viewport?.width ?? 0) < 640) expect(sheet).toMatchObject({ x: 0, y: 0, ...viewport });
  await question.getByRole("button", { name: "Keep it" }).click();
  expect(await list(request, slug)).toHaveLength(1);
  await page.getByRole("button", { name: "Delete…" }).click();
  await question.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Deleted weekly-deps.")).toBeVisible();
  await expect(page).toHaveURL(/\/schedules$/);
  expect(await list(request, slug)).toEqual([]);
});
