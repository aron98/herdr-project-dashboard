/**
 * The settings editors (§3.4, §12.5): each setting is edited on the page and
 * saved after a review of the change (the engine's dry run, with the file's
 * diff); a refused value shows the engine's reason beside its field; a
 * setting changed elsewhere while it is edited shows both values, with Keep
 * mine and Take theirs; an elevated setting asks first; a setting that
 * waits for a restart says so.
 *
 * Every test shares one engine and one `config.toml` (`serve.ts`), so a
 * test edits only what is its own: a project, or a profile or node with a
 * name no other test (or browser project) uses. Writes of other tests make
 * the file's version move under a review; the page sends the edits again on
 * the new version when none of its settings changed.
 */
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import {
  AUTH,
  browserDialogs,
  createProject,
  expectNoSidewaysScroll,
  isPhone,
  quietInbox,
  read,
  signIn,
  uniqueProject,
} from "./support.ts";

interface SettingsAnswer {
  version: string | null;
  settings: Record<string, unknown> & {
    agents?: Record<string, Record<string, unknown>>;
    nodes?: Record<string, Record<string, unknown>>;
    review?: Record<string, unknown>;
  };
}

function field(page: Page, path: string): Locator {
  return page.getByTestId(`field-${path}`);
}

/** The text field, list or choice of a setting. */
function input(page: Page, path: string): Locator {
  return field(page, path).locator("input[type=text], textarea, select").first();
}

/** Opens the review of the edits. */
async function review(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Review and save" }).click();
  return page.getByRole("dialog");
}

/**
 * Saves from the review sheet. Another test's write in between moves the
 * file's version; the page sends the same change again on the new version
 * when none of its settings changed.
 */
async function save(page: Page): Promise<void> {
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Save these changes?" })).toBeVisible();
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("saved")).toBeVisible();
  await expect(sheet).toHaveCount(0);
}

async function openProjectSettings(page: Page, slug: string): Promise<void> {
  await quietInbox(page);
  await signIn(page);
  await page.goto(`/projects/${slug}`);
  await page.getByRole("link", { name: "Settings", exact: true }).last().click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/settings$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Settings of ${slug}`);
  await expect(input(page, "review.max_rounds")).toBeVisible();
}

async function openSettings(page: Page): Promise<void> {
  await quietInbox(page);
  await signIn(page);
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await expect(input(page, "max_agents")).toBeVisible();
}

async function patchProject(
  request: APIRequestContext,
  slug: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const response = await request.patch(`/v1/projects/${slug}`, {
    headers: AUTH,
    data: { patch },
  });
  expect(response.status(), await response.text()).toBe(200);
}

/** A name for a profile or node no other test uses. */
function uniqueName(prefix: string): string {
  return `${prefix}${uniqueProject().slug.slice(1)}`;
}

test.describe("project settings", () => {
  test("each setting is edited, reviewed with its diff, and saved to project.toml", async ({
    page,
    request,
  }) => {
    const slug = await createProject(request);
    await openProjectSettings(page, slug);
    // The breadcrumb: Home › project › Settings.
    await expect(page).toHaveTitle(new RegExp(`Settings · ${slug} · Herdr Board$`));
    // Inherited values say where they come from; the slug and key prefix stay in files.
    await expect(field(page, "max_agents")).toContainText("Not set here: 3 (built-in)");
    await expect(field(page, "key_prefix")).toContainText("Stays in files");
    await expect(field(page, "slug")).toContainText(slug);

    await input(page, "review.max_rounds").fill("5");
    await input(page, "cleanup.terminals").selectOption("with_worktrees");
    await input(page, "base_branch").fill("trunk");
    await expect(page.getByTestId("save-bar")).toContainText("3 settings changed");
    const sheet = await review(page);
    await expect(sheet).toContainText("review.max_rounds: not set → 5");
    await expect(sheet).toContainText("Takes effect at once.");
    await expect(sheet).toContainText("For runs that start after the change");
    await expect(sheet.getByTestId("diff")).toContainText("+max_rounds = 5");
    await expect(sheet.getByTestId("diff")).toContainText('+terminals = "with_worktrees"');
    await save(page);

    const answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings.review).toEqual({ max_rounds: 5 });
    expect(answer.settings).toMatchObject({
      base_branch: "trunk",
      cleanup: { terminals: "with_worktrees" },
    });
    await expect(field(page, "review.max_rounds")).toContainText("Set in project.toml");
    await expect(page.getByTestId("save-bar")).toHaveCount(0);

    // Clearing the project's own value falls back to the inherited one.
    await field(page, "review.max_rounds").getByRole("button", { name: "Clear" }).click();
    await review(page);
    await expect(page.getByRole("dialog")).toContainText("review.max_rounds: 5 → not set");
    await save(page);
    const cleared = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(cleared.settings.review?.max_rounds).toBeUndefined();
  });

  test("a profile of the project's own and a clone", async ({ page, request }) => {
    const slug = await createProject(request);
    await openProjectSettings(page, slug);
    await input(page, "nodes.gpu-box.clone").fill("~/src/clone");
    const profiles = page.getByTestId("section-profiles");
    await profiles.getByLabel("New profile's name").fill("helper");
    await profiles.getByRole("button", { name: "Add profile" }).click();
    await input(page, "agents.helper.argv").fill("claude");
    await input(page, "agents.helper.sandbox").selectOption("omac");
    await input(page, "agents.helper.task").selectOption("send");
    await review(page);
    await save(page);
    const answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings.agents?.helper).toEqual({
      argv: ["claude"],
      sandbox: "omac",
      task: "send",
    });
    expect(answer.settings.nodes).toEqual({ "gpu-box": { clone: "~/src/clone" } });
  });

  test("a refused value shows the engine's reason beside its field", async ({ page, request }) => {
    const slug = await createProject(request);
    // What the engine says about the value, from its own dry run.
    const refused = await request.patch(`/v1/projects/${slug}`, {
      headers: AUTH,
      data: { patch: { review: { max_rounds: 0 } }, dry_run: true },
    });
    expect(refused.status()).toBe(400);
    const body = (await refused.json()) as {
      error: { details: { problems: { field: string; message: string }[] } };
    };
    const reason = body.error.details.problems.find((p) => p.field === "review.max_rounds");
    expect(reason).toBeDefined();

    await openProjectSettings(page, slug);
    await input(page, "review.max_rounds").fill("0");
    await page.getByRole("button", { name: "Review and save" }).click();
    await expect(field(page, "review.max_rounds").getByRole("alert")).toContainText(
      reason?.message ?? "",
    );
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // Nothing was written.
    const answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings.review).toBeUndefined();

    // A good value goes through.
    await input(page, "review.max_rounds").fill("2");
    await review(page);
    await save(page);
    await expect(field(page, "review.max_rounds").getByRole("alert")).toHaveCount(0);
  });

  test("a change made elsewhere: Keep mine sends the edit on the new version", async ({
    page,
    request,
  }) => {
    const slug = await createProject(request);
    await openProjectSettings(page, slug);
    await input(page, "review.max_rounds").fill("4");
    await patchProject(request, slug, { review: { max_rounds: 7 }, name: "Renamed elsewhere" });
    // A setting nobody edits follows the file.
    await expect(input(page, "name")).toHaveValue("Renamed elsewhere");
    await expect(input(page, "review.max_rounds")).toHaveValue("4");

    await page.getByRole("button", { name: "Review and save" }).click();
    const conflict = page.getByTestId("conflict");
    await expect(conflict).toContainText("review.max_rounds: now 7; yours 4");
    await conflict.getByRole("button", { name: "Keep mine" }).click();
    await expect(conflict).toHaveCount(0);
    await review(page);
    await expect(page.getByRole("dialog")).toContainText("review.max_rounds: 7 → 4");
    await save(page);
    const answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings.review).toEqual({ max_rounds: 4 });
    expect(answer.settings).toMatchObject({ name: "Renamed elsewhere" });
  });

  test("a change made elsewhere: Take theirs drops the edit", async ({ page, request }) => {
    const slug = await createProject(request);
    await openProjectSettings(page, slug);
    await input(page, "review.max_rounds").fill("4");
    await input(page, "base_branch").fill("trunk");
    await patchProject(request, slug, { review: { max_rounds: 7 } });
    await page.getByRole("button", { name: "Review and save" }).click();
    const conflict = page.getByTestId("conflict");
    await expect(conflict).toContainText("review.max_rounds: now 7; yours 4");
    await conflict.getByRole("button", { name: "Take theirs" }).click();
    await expect(input(page, "review.max_rounds")).toHaveValue("7");
    await expect(page.getByTestId("save-bar")).toContainText("1 setting changed");
    await review(page);
    await save(page);
    const answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings).toMatchObject({ review: { max_rounds: 7 }, base_branch: "trunk" });
  });

  test("leaving with edits asks first; the page never scrolls sideways", async ({
    page,
    request,
  }) => {
    const slug = await createProject(request);
    const dialogs = browserDialogs(page);
    await openProjectSettings(page, slug);
    await expectNoSidewaysScroll(page);
    await input(page, "base_branch").fill("trunk");
    await page.getByRole("link", { name: "Herdr Board" }).click();
    const question = page.getByRole("alertdialog", { name: "Unsaved edits" });
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Stay" }).click();
    await expect(input(page, "base_branch")).toHaveValue("trunk");
    await review(page);
    if (isPhone(page)) {
      // The diff is a full-screen sheet on phones (§3.4).
      const box = await page.getByRole("dialog").boundingBox();
      expect(box?.width).toBe(page.viewportSize()?.width);
    }
    await expectNoSidewaysScroll(page);
    expect(dialogs).toEqual([]);
  });
});

test.describe("global settings", () => {
  test("a profile is added after confirming its sandbox, edited and removed", async ({
    page,
    request,
  }) => {
    const name = uniqueName("t");
    await openSettings(page);
    const profiles = page.getByTestId("section-profiles");
    await profiles.getByLabel("New profile's name").fill(name);
    await profiles.getByRole("button", { name: "Add profile" }).click();
    await input(page, `agents.${name}.argv`).fill("fake-agent");
    // No sandbox: the engine asks for confirmation, and the page asks first.
    const sheet = await review(page);
    await expect(sheet).toContainText(`The sandbox of profile ${name} changes`);
    await sheet.getByRole("button", { name: "Confirm" }).click();
    await expect(sheet).toContainText(`agents.${name}: not set → argv = fake-agent`);
    await save(page);
    let answer = await read<SettingsAnswer>(request, "/v1/settings");
    expect(answer.settings.agents?.[name]).toEqual({ argv: ["fake-agent"] });

    // Edited: a part of it sends the whole profile.
    const item = page.getByTestId(`agents-${name}`);
    await item.locator("summary").click();
    await input(page, `agents.${name}.requires`).fill("gpu");
    await review(page);
    await save(page);
    answer = await read<SettingsAnswer>(request, "/v1/settings");
    expect(answer.settings.agents?.[name]).toEqual({ argv: ["fake-agent"], requires: ["gpu"] });

    // Removed.
    await item.locator("summary").click();
    await item.getByRole("button", { name: `Remove profile ${name}` }).click();
    await expect(item).toContainText("removed on save");
    await review(page);
    await save(page);
    answer = await read<SettingsAnswer>(request, "/v1/settings");
    expect(answer.settings.agents?.[name]).toBeUndefined();
    await expect(page.getByTestId(`agents-${name}`)).toHaveCount(0);
  });

  test("a node is added, checked and removed", async ({ page, request }) => {
    const name = uniqueName("n");
    await openSettings(page);
    const nodes = page.getByTestId("section-node-settings");
    await nodes.getByLabel("New node's name").fill(name);
    await nodes.getByRole("button", { name: "Add node" }).click();
    await input(page, `nodes.${name}.max_agents`).fill("2");
    const sheet = await review(page);
    await expect(sheet).toContainText("The node is checked at once");
    await save(page);
    let answer = await read<SettingsAnswer>(request, "/v1/settings");
    expect(answer.settings.nodes?.[name]).toEqual({ roles: ["worker"], max_agents: 2 });
    // herdr-core doesn't know it: the node's row says how to add it.
    await expect(page.getByTestId(`node-${name}`)).toContainText(`Run hc machine add ${name}`);

    const item = page.getByTestId(`nodes-${name}`);
    await item.locator("summary").click();
    await item.getByRole("button", { name: `Remove node ${name}` }).click();
    await review(page);
    await save(page);
    answer = await read<SettingsAnswer>(request, "/v1/settings");
    expect(answer.settings.nodes?.[name]).toBeUndefined();
  });

  test("a refused engine setting shows the engine's reason; one in files says why", async ({
    page,
  }) => {
    await openSettings(page);
    await expect(field(page, "bind")).toContainText("Stays in files");
    await expect(field(page, "bind")).toContainText("config.toml");
    await input(page, "max_agents").fill("none");
    await page.getByRole("button", { name: "Review and save" }).click();
    await expect(field(page, "max_agents").getByRole("alert")).toBeVisible();
    await expect(page.getByTestId("refused")).toContainText("max_agents");
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(input(page, "max_agents")).toHaveValue("");
    await expectNoSidewaysScroll(page);
  });

  test("a setting written but not yet in use asks for a restart", async ({ page }) => {
    await page.route("**/v1/settings", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const json = (await response.json()) as Record<string, unknown>;
      json.restart_pending = [
        { setting: "bind", running: "127.0.0.1:7317", file: "100.64.0.5:7317" },
      ];
      await route.fulfill({ response, json });
    });
    await openSettings(page);
    const notice = page.getByTestId("restart-notice");
    await expect(notice).toContainText("Restart the engine to use the new bind.");
    await expect(notice).toContainText(
      "It runs with 127.0.0.1:7317; the file says 100.64.0.5:7317",
    );
    await expect(notice).toContainText("board engine start");
  });
});
