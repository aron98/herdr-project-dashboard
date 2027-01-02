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
import { SETTINGS } from "../../core/settings/index.ts";
import { settingSections } from "../../core/settings/layout.ts";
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
    inbox?: { weights?: Record<string, number> };
  };
  lines: Record<string, number>;
}

function field(page: Page, path: string): Locator {
  return page.getByTestId(`field-${path}`);
}

/** The text field, list or choice of a setting. */
function input(page: Page, path: string): Locator {
  return field(page, path).locator("input[type=text], textarea, select").first();
}

/**
 * Opens a profile's or node's fold, unless it is open: it opens on its own
 * with an edit, and stays open after one is saved or taken back.
 */
async function unfold(item: Locator): Promise<void> {
  const details = item.locator("details").first();
  if (!(await details.evaluate((d) => (d as HTMLDetailsElement).open))) {
    await item.locator("summary").first().click();
  }
  await expect(details).toHaveAttribute("open", "");
}

/** Opens the page's **Advanced** part, which is closed until then. */
function openAdvanced(page: Page): Promise<void> {
  return unfold(page.getByTestId("section-advanced").locator(".."));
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

/**
 * Patches `config.toml` as another view would: on the file's version, again
 * when another test's write moved it in between.
 */
async function patchGlobal(request: APIRequestContext, patch: Record<string, unknown>) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const { version } = await read<SettingsAnswer>(request, "/v1/settings");
    const response = await request.patch("/v1/settings", {
      headers: AUTH,
      data: { patch, version },
    });
    if (response.status() === 409) continue;
    expect(response.status(), await response.text()).toBe(200);
    return;
  }
  throw new Error("config.toml kept changing");
}

/**
 * Runs `body`, then puts the setting of `config.toml` at `path` back to the
 * value it had before, even when `body` fails partway: config.toml is shared
 * by every test of the run.
 */
async function restoringGlobal(
  request: APIRequestContext,
  path: readonly string[],
  body: () => Promise<void>,
) {
  const settingOf = (settings: unknown) =>
    path.reduce<unknown>(
      (at, key) =>
        at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined,
      settings,
    );
  const before = settingOf((await read<SettingsAnswer>(request, "/v1/settings")).settings);
  try {
    await body();
  } finally {
    const now = settingOf((await read<SettingsAnswer>(request, "/v1/settings")).settings);
    if (JSON.stringify(now) !== JSON.stringify(before)) {
      const patch = path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), before ?? null);
      await patchGlobal(request, patch as Record<string, unknown>);
    }
  }
}

/** The statuses of the page's settings writes (not its dry runs) to `path`, as they answer. */
function writeStatuses(page: Page, path: string): number[] {
  const statuses: number[] = [];
  page.on("response", (response) => {
    const request = response.request();
    if (request.method() !== "PATCH" || new URL(request.url()).pathname !== path) return;
    const body = request.postDataJSON() as { dry_run?: boolean };
    if (body.dry_run !== true) statuses.push(response.status());
  });
  return statuses;
}

/**
 * An inbox kind whose weight only this browser project edits, since every
 * project's tests share one `config.toml`.
 */
function ownInboxKind(): string {
  const kinds = [
    "agent_blocked",
    "human_review",
    "review_exhausted",
    "agent_stopped",
    "state_removed",
    "integration_failed",
    "due",
    "draft",
    "triage",
    "schedule_skipped",
    "auto_done",
  ];
  const projects = test.info().config.projects.map((p) => p.name);
  const index = projects.indexOf(test.info().project.name);
  if (index < 0 || index >= kinds.length) throw new Error("no inbox kind left for this project");
  return kinds[index] as string;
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
    await openAdvanced(page);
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

  test("a change elsewhere between review and Save: the same change goes again on the new version", async ({
    page,
    request,
  }) => {
    const slug = await createProject(request);
    const statuses = writeStatuses(page, `/v1/projects/${slug}`);
    await openProjectSettings(page, slug);
    await input(page, "review.max_rounds").fill("5");
    const sheet = await review(page);
    await expect(sheet).toContainText("review.max_rounds: not set → 5");
    // Another setting changes after the review: the engine refuses the stale version (409).
    await patchProject(request, slug, { name: "Renamed elsewhere" });
    await save(page);
    expect(statuses).toEqual([409, 200]);
    const answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings).toMatchObject({
      name: "Renamed elsewhere",
      review: { max_rounds: 5 },
    });
  });

  test("the setting being saved changed between review and Save: the conflict shows", async ({
    page,
    request,
  }) => {
    const slug = await createProject(request);
    const statuses = writeStatuses(page, `/v1/projects/${slug}`);
    await openProjectSettings(page, slug);
    await input(page, "review.max_rounds").fill("5");
    const sheet = await review(page);
    // A change that came before the review would be a conflict at once, without a sheet.
    await expect(sheet).toContainText("review.max_rounds: not set → 5");
    await patchProject(request, slug, { review: { max_rounds: 7 } });
    await sheet.getByRole("button", { name: "Save", exact: true }).click();
    const conflict = page.getByTestId("conflict");
    await expect(conflict).toContainText("review.max_rounds: now 7; yours 5");
    await expect(sheet).toHaveCount(0);
    expect(statuses).toEqual([409]);
    // Nothing of the edit was written.
    let answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings.review).toEqual({ max_rounds: 7 });

    await conflict.getByRole("button", { name: "Keep mine" }).click();
    await review(page);
    await expect(page.getByRole("dialog")).toContainText("review.max_rounds: 7 → 5");
    await save(page);
    answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings.review).toEqual({ max_rounds: 5 });
  });

  test("an inherited profile edited back to its value isn't saved as a copy", async ({
    page,
    request,
  }) => {
    const slug = await createProject(request);
    const { effective } = await read<{ effective: { agents: Record<string, { argv: string[] }> } }>(
      request,
      `/v1/projects/${slug}`,
    );
    const inheritedArgv = effective.agents.reviewer?.argv ?? [];
    expect(inheritedArgv.length).toBeGreaterThan(0);
    await openProjectSettings(page, slug);
    const item = page.getByTestId("agents-reviewer");
    await expect(item).toContainText("from built-in");
    await unfold(item);
    const argv = input(page, "agents.reviewer.argv");
    const bar = page.getByTestId("save-bar");
    // Typed, then cleared: the empty field shows, and takes, the inherited value.
    await argv.fill("--extra");
    await expect(bar).toContainText("1 setting changed");
    // The copy says why a cleared setting comes back, and how to leave one out.
    await expect(page.getByTestId("agents-reviewer-copy")).toContainText(
      "save the copy first, then clear the setting",
    );
    await argv.fill("");
    await expect(page.getByTestId("agents-reviewer-copy")).toHaveCount(0);
    await expect(bar).toHaveCount(0);
    // The profile stays open while it is being edited.
    await expect(item.locator("details")).toHaveAttribute("open", "");
    await expect(field(page, "agents.reviewer.argv")).toContainText("Not set here");
    // Edited, then given its inherited value again: no change either.
    await input(page, "agents.reviewer.task").selectOption("send");
    await expect(bar).toContainText("1 setting changed");
    await argv.fill(inheritedArgv.join("\n"));
    await input(page, "agents.reviewer.task").selectOption("");
    await expect(bar).toHaveCount(0);
    // Nothing to save, and no copy of the profile in project.toml.
    const answer = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(answer.settings.agents).toBeUndefined();
  });

  test("a setting that stays in files names its file and line; the slug its folder", async ({
    page,
    request,
  }) => {
    const slug = await createProject(request);
    const { lines } = await read<SettingsAnswer>(request, `/v1/projects/${slug}`);
    expect(lines.key_prefix).toBeGreaterThan(0);
    await openProjectSettings(page, slug);
    await expect(field(page, "key_prefix")).toContainText(
      new RegExp(`change it in \\S*project\\.toml, line ${lines.key_prefix}\\.`),
    );
    await expect(field(page, "slug")).toContainText("the project's folder name");
    await expect(field(page, "slug")).not.toContainText("project.toml");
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
    await unfold(item);
    await input(page, `agents.${name}.requires`).fill("gpu");
    await review(page);
    await save(page);
    answer = await read<SettingsAnswer>(request, "/v1/settings");
    expect(answer.settings.agents?.[name]).toEqual({ argv: ["fake-agent"], requires: ["gpu"] });

    // Removed.
    await unfold(item);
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
    await unfold(item);
    await item.getByRole("button", { name: `Remove node ${name}` }).click();
    await review(page);
    await save(page);
    answer = await read<SettingsAnswer>(request, "/v1/settings");
    expect(answer.settings.nodes?.[name]).toBeUndefined();
  });

  test("a plain setting is saved, a change elsewhere conflicts, and it is restored", async ({
    page,
    request,
  }) => {
    const kind = ownInboxKind();
    const at = `inbox.weights.${kind}`;
    await restoringGlobal(request, ["inbox", "weights", kind], async () => {
      const statuses = writeStatuses(page, "/v1/settings");
      await openSettings(page);
      await openAdvanced(page);
      await input(page, at).fill("33");
      let sheet = await review(page);
      await expect(sheet).toContainText(`${at}: not set → 33`);
      await expect(sheet).toContainText("Takes effect at once.");
      await save(page);
      let answer = await read<SettingsAnswer>(request, "/v1/settings");
      expect(answer.settings.inbox?.weights?.[kind]).toBe(33);
      await expect(field(page, at)).toContainText("Set in config.toml");

      // The same setting changes elsewhere between review and Save.
      await input(page, at).fill("34");
      sheet = await review(page);
      await expect(sheet).toContainText(`${at}: 33 → 34`);
      await patchGlobal(request, { inbox: { weights: { [kind]: 35 } } });
      await sheet.getByRole("button", { name: "Save", exact: true }).click();
      const conflict = page.getByTestId("conflict");
      await expect(conflict).toContainText(`${at}: now 35; yours 34`);
      expect(statuses).toContain(409);
      await conflict.getByRole("button", { name: "Take theirs" }).click();
      await expect(input(page, at)).toHaveValue("35");
      await expect(page.getByTestId("save-bar")).toHaveCount(0);

      // Restored: the file no longer sets it.
      await field(page, at).getByRole("button", { name: "Clear" }).click();
      sheet = await review(page);
      await expect(sheet).toContainText(`${at}: 35 → not set`);
      await save(page);
      answer = await read<SettingsAnswer>(request, "/v1/settings");
      expect(answer.settings.inbox?.weights?.[kind]).toBeUndefined();
    });
  });

  test("allow_public_bind asks first, and waits for a restart", async ({ page, request }) => {
    // One setting every browser project would share: one project tests it.
    test.skip(test.info().project.name !== "chromium-desktop", "one config.toml for all");
    await restoringGlobal(request, ["allow_public_bind"], async () => {
      await openSettings(page);
      await expect(page.getByTestId("restart-notice")).toHaveCount(0);
      await openAdvanced(page);
      await input(page, "allow_public_bind").selectOption("true");
      const sheet = await review(page);
      await expect(sheet.getByRole("heading", { name: "Confirm" })).toBeVisible();
      await expect(sheet).toContainText("a public bind exposes the engine");
      await expect(sheet.getByRole("button", { name: "Cancel" })).toBeFocused();
      await sheet.getByRole("button", { name: "Confirm" }).click();
      // The sheet turns into the change, and its first button takes the focus.
      await expect(sheet.getByRole("heading", { name: "Save these changes?" })).toBeVisible();
      await expect(sheet).toContainText("allow_public_bind: not set → true");
      await expect(sheet).toContainText("At the next start of the engine.");
      await expect(sheet.getByRole("button", { name: "Cancel" })).toBeFocused();
      await save(page);
      let answer = await read<SettingsAnswer>(request, "/v1/settings");
      expect(answer.settings.allow_public_bind).toBe(true);

      // The engine runs with what it started with: a real restart_pending.
      const notice = page.getByTestId("restart-notice");
      await expect(notice).toContainText("Restart the engine to use the new allow_public_bind.");
      await expect(notice).toContainText("It runs with false; the file says true");
      await expect(notice).toContainText("board engine start");

      // Restored, which asks first too; the notice goes.
      await field(page, "allow_public_bind").getByRole("button", { name: "Clear" }).click();
      await review(page);
      await sheet.getByRole("button", { name: "Confirm" }).click();
      await expect(sheet).toContainText("allow_public_bind: true → not set");
      await save(page);
      answer = await read<SettingsAnswer>(request, "/v1/settings");
      expect(answer.settings.allow_public_bind).toBeUndefined();
      await expect(notice).toHaveCount(0);
    });
  });

  test("a refused engine setting shows the engine's reason; one in files says why", async ({
    page,
  }) => {
    await openSettings(page);
    await expect(field(page, "bind")).toContainText("Stays in files");
    // config.toml doesn't set it: the note says where to set it.
    await expect(field(page, "bind")).toContainText(/set it in \S*config\.toml\./);
    await input(page, "max_agents").fill("none");
    await page.getByRole("button", { name: "Review and save" }).click();
    await expect(field(page, "max_agents").getByRole("alert")).toBeVisible();
    await expect(page.getByTestId("refused")).toContainText("max_agents");
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(input(page, "max_agents")).toHaveValue("");
    await expectNoSidewaysScroll(page);
  });

  test("a bind edited by hand asks for a restart", async ({ page }) => {
    // Only a hand edit of config.toml changes bind (it stays in files), so the answer is faked.
    await page.route("**/v1/settings", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const json = (await response.json()) as Record<string, unknown>;
      json.restart_pending = [{ setting: "bind", running: "127.0.0.1:7317", file: "homelab:7317" }];
      await route.fulfill({ response, json });
    });
    await openSettings(page);
    const notice = page.getByTestId("restart-notice");
    await expect(notice).toContainText("Restart the engine to use the new bind.");
    await expect(notice).toContainText("It runs with 127.0.0.1:7317; the file says homelab:7317");
    await expect(notice).toContainText("board engine start");
    // The feed keeps reloading the page while other tests write config.toml.
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });
});

function titles(file: "global" | "project"): string[] {
  return settingSections(SETTINGS, file).map((section) => section.title);
}

/** The page's sections in order, by their headings, without those inside Accounts and Nodes. */
async function headings(page: Page): Promise<string[]> {
  const all = await page.locator(".settings h2").filter({ visible: true }).allTextContents();
  return all.filter((heading) => !["Account settings", "Node settings"].includes(heading));
}

test.describe("the guidance (§12.5)", () => {
  test("the sections stand by need, each with what it is for, and Advanced is closed", async ({
    page,
  }) => {
    await openSettings(page);
    expect(await headings(page)).toEqual(["Engine", ...titles("global"), "Session"]);
    for (const { id, intro } of settingSections(SETTINGS, "global")) {
      await expect(page.getByTestId(`guide-${id}`)).toContainText(intro);
    }
    const advanced = page.getByTestId("section-advanced");
    await expect(advanced).not.toHaveAttribute("open", "");
    await expect(field(page, "inbox.weights.due")).toBeHidden();
    await openAdvanced(page);
    await expect(field(page, "inbox.weights.due")).toBeVisible();
    // What stays in the file stands together, with why.
    await expect(page.getByTestId("group-files").locator("h3")).toHaveText("Only in the file");
    await expect(page.getByTestId("group-files").getByTestId("field-bind")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("a project's settings stand the same way", async ({ page, request }) => {
    const slug = await createProject(request);
    await openProjectSettings(page, slug);
    expect(await headings(page)).toEqual(titles("project"));
    await expect(field(page, "cleanup.terminals")).toBeHidden();
    await expect(field(page, "key_prefix")).toBeHidden();
    await openAdvanced(page);
    await expect(field(page, "cleanup.terminals")).toBeVisible();
    await expect(field(page, "key_prefix")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("every setting of both files has a field with its name, key and explanation", async ({
    page,
    request,
  }) => {
    const slug = await createProject(request);
    // Entries of the tables that have none yet, added on the page and not saved.
    const add = async (label: string, button: string, name: string) => {
      await page.getByLabel(label).fill(name);
      await page.getByRole("button", { name: button }).click();
    };
    const expectFields = async (file: "global" | "project") => {
      const fields = await page.locator("[data-testid^=field-]").evaluateAll((all) =>
        all.map((el) => ({
          path: (el.getAttribute("data-testid") as string).slice("field-".length),
          text: el.textContent ?? "",
        })),
      );
      const missing = SETTINGS.filter((i) => i.file === file && !i.setting.endsWith("<name>"))
        // The link form of the Issue sync section sets these: it has words of its own.
        .filter((i) => !i.setting.startsWith("sync."))
        .filter((info) => {
          const path = new RegExp(
            `^${info.setting.replaceAll(".", "\\.").replace("<name>", "[^.]+")}$`,
          );
          const found = fields.filter((f) => path.test(f.path));
          return (
            found.length === 0 ||
            found.some(
              (f) => !f.text.includes(info.name ?? "-") || !f.text.includes(info.help ?? "-"),
            )
          );
        })
        .map((i) => i.setting);
      expect(missing).toEqual([]);
    };
    await openSettings(page);
    await page.getByRole("button", { name: "Add account" }).click();
    await page.getByLabel(/account.*name|name.*account/i).fill("company");
    await page.keyboard.press("Enter");
    await add("New permission set's name", "Add permission set", uniqueName("p"));
    await expectFields("global");
    await page.getByRole("button", { name: "Discard" }).click();
    await page.goto(`/projects/${slug}/settings`);
    await expect(page.getByTestId("guide-project")).toBeVisible();
    await expectFields("project");
  });

  test("the search finds settings by name, explanation and key", async ({ page }) => {
    await openSettings(page);
    const search = page.getByRole("searchbox", { name: "Search the settings" });
    // By its key, in the closed Advanced part too.
    await search.fill("inbox.weights.due");
    await expect(field(page, "inbox.weights.due")).toBeVisible();
    expect(await headings(page)).toEqual(["Advanced"]);
    await expect(field(page, "max_agents")).toBeHidden();
    // By its name and its explanation.
    const info = SETTINGS.find((i) => i.setting === "max_agents");
    for (const words of [info?.name, info?.help]) {
      await search.fill(words ?? "");
      await expect(field(page, "max_agents")).toBeVisible();
    }
    await search.fill("zzzz");
    await expect(page.getByText("No setting matches “zzzz”.")).toBeVisible();
    await expectNoSidewaysScroll(page);
    // Without it, the page is as it was: Advanced is closed.
    await search.fill("");
    await expect(field(page, "max_agents")).toBeVisible();
    await expect(field(page, "inbox.weights.due")).toBeHidden();
  });
});
