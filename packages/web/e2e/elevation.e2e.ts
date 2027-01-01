/**
 * Elevation sign-off (§7.12) on the web: the `elevation` item on Home with
 * Approve and Refuse, which ask first; the sets on the Ticket page's Details
 * and Runs tabs and on the Draft page, with Drop; and the Permissions
 * section of Settings with a project's pre-approval.
 *
 * Every test shares one engine and one `config.toml`, so each defines
 * permission sets with names of its own.
 */
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import {
  AUTH,
  createProject,
  createTicket,
  expectNoSidewaysScroll,
  open,
  quietInbox,
  read,
  seed,
  signIn,
  uniqueProject,
} from "./support.ts";

const BODY = "## Acceptance criteria\n\n- [ ] It works\n";

interface Detail {
  ticket: { permissions?: { set: string }[] };
  permissions: { requests: { set: string; state: string }[] };
}

/** A permission set of the test's own, in `config.toml`. */
async function defineSet(
  request: APIRequestContext,
  prefix: string,
  set: Record<string, unknown>,
): Promise<string> {
  const name = `${prefix}${uniqueProject().slug.slice(1)}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const { version } = await read<{ version: string | null }>(request, "/v1/settings");
    const response = await request.patch("/v1/settings", {
      headers: AUTH,
      data: {
        patch: { permissions: { [name]: set } },
        version,
        confirm: [`permissions.${name}`],
      },
    });
    // Another test wrote config.toml in between.
    if (response.status() === 409) continue;
    expect(response.status(), await response.text()).toBe(200);
    return name;
  }
  throw new Error("config.toml kept changing");
}

/** A project whose agents all run in a sandbox, so sets can be approved. */
async function sandboxedProject(request: APIRequestContext): Promise<string> {
  const slug = await createProject(request);
  const names = ["implementer", "reviewer", "planner", "chat"];
  const profile = { argv: ["claude"], task: "send", sandbox: "omac" };
  await patchProject(
    request,
    slug,
    { agents: Object.fromEntries(names.map((name) => [name, profile])) },
    names.map((name) => `agents.${name}.sandbox`),
  );
  return slug;
}

async function patchProject(
  request: APIRequestContext,
  slug: string,
  patch: Record<string, unknown>,
  confirm: string[],
): Promise<void> {
  const response = await request.patch(`/v1/projects/${slug}`, {
    headers: AUTH,
    data: { patch, confirm },
  });
  expect(response.status(), await response.text()).toBe(200);
}

/** Home with the test's project's inbox only, without toasts or pulse rows over or above it. */
async function openInbox(page: Page, slug: string): Promise<void> {
  await open(page, `/?project=${slug}`);
  for (const id of ["toasts", "pulse"]) {
    await page.getByTestId(id).evaluate((el: HTMLElement) => {
      el.style.display = "none";
    });
  }
}

function inboxItem(page: Page, key: string) {
  return page.getByTestId("inbox").locator("li", { hasText: key }).first();
}

async function states(request: APIRequestContext, key: string): Promise<string[][]> {
  const { permissions } = await read<Detail>(request, `/v1/tickets/${key}`);
  return permissions.requests.map((r) => [r.set, r.state]);
}

test("the inbox shows what a ticket asks for; Approve asks first and grants the next run", async ({
  page,
  request,
}) => {
  const set = await defineSet(request, "mail", {
    description: "Send mail",
    network: ["mail.example.com"],
  });
  const slug = await sandboxedProject(request);
  const key = await createTicket(request, slug, {
    title: "Send it",
    body: BODY,
    status: "refined",
    permissions: [set],
  });
  await signIn(page);
  await openInbox(page, slug);
  const item = inboxItem(page, key);
  const panel = item.getByTestId("elevation");
  await expect(panel).toContainText(`${set} Send mail`);
  await expect(panel).toContainText("network: mail.example.com");
  await expect(panel).toContainText("asked by you");
  await expectNoSidewaysScroll(page);

  await panel.getByRole("button", { name: "Approve" }).click();
  const question = panel.getByRole("alertdialog", { name: "Approve" });
  await expect(question).toContainText(`Approve ${set} for ${key}?`);
  await expect(question.getByRole("button", { name: "Not now" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(question).toBeHidden();
  expect(await states(request, key)).toEqual([[set, "needs_sign_off"]]);

  await panel.getByRole("button", { name: "Approve" }).click();
  await question.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByTestId("run-action-message")).toHaveText(
    `Approved ${set} for ${key}'s next run.`,
  );
  await expect(page.getByTestId("inbox").getByTestId("elevation")).toHaveCount(0);
  expect(await states(request, key)).toEqual([[set, "approved"]]);
});

test("a set that refused a restart is approved in the inbox, and Restart then works", async ({
  page,
  request,
}) => {
  const set = await defineSet(request, "late", { network: ["late.example.com"] });
  const slug = await sandboxedProject(request);
  const key = await createTicket(request, slug, { title: "Retry it", body: BODY });
  const run = (await seed(request, "run", { project: slug, key, state: "failed" })) as {
    id: string;
  };
  // The person adds the set the run failed for.
  const added = await request.patch(`/v1/tickets/${key}`, {
    headers: AUTH,
    data: { permissions: [set] },
  });
  expect(added.status(), await added.text()).toBe(200);
  // The e2e engine has no dispatcher: a restart answers by the ticket's sets, as the engine does.
  await page.route(`**/v1/runs/${run.id}/restart`, async (route) => {
    const waits = (await states(request, key)).some(([, state]) => state === "needs_sign_off");
    await (waits
      ? route.fulfill({
          status: 409,
          json: { error: { code: "needs_sign_off", message: `${set} needs sign-off` } },
        })
      : route.fulfill({ json: { run: { id: "r_next", node: "self" }, previous: run } }));
  });
  await signIn(page);
  await openInbox(page, slug);
  const lines = page.getByTestId("inbox").locator("li", { hasText: key });
  const restart = lines.getByRole("button", { name: "Restart" });
  const message = page.getByTestId("run-action-message");
  await restart.click();
  await expect(message).toContainText("needs your sign-off first");

  const panel = lines.getByTestId("elevation");
  await expect(panel).toContainText("network: late.example.com");
  await expectNoSidewaysScroll(page);
  await panel.getByRole("button", { name: "Approve" }).click();
  await panel
    .getByRole("alertdialog", { name: "Approve" })
    .getByRole("button", { name: "Approve" })
    .click();
  await expect(message).toHaveText(`Approved ${set} for ${key}'s next run.`);
  await expect(panel).toHaveCount(0);
  await restart.click();
  await expect(message).toContainText(`Restarted ${key}: a new run r_next started`);
});

test("Refuse asks first and takes the set off the ticket", async ({ page, request }) => {
  const set = await defineSet(request, "gpu", { skills: ["gpu"] });
  const slug = await sandboxedProject(request);
  const key = await createTicket(request, slug, {
    title: "Train it",
    body: BODY,
    status: "refined",
    permissions: [set],
  });
  await signIn(page);
  await openInbox(page, slug);
  const panel = inboxItem(page, key).getByTestId("elevation");
  await panel.getByRole("button", { name: "Refuse" }).click();
  const question = panel.getByRole("alertdialog", { name: "Refuse" });
  await expect(question).toContainText("removed from the ticket");
  await question.getByRole("button", { name: "Refuse" }).click();
  await expect(page.getByTestId("run-action-message")).toHaveText(`Refused ${set} for ${key}.`);
  expect(await states(request, key)).toEqual([]);
});

test("a set that can't be approved says why and offers only Refuse", async ({ page, request }) => {
  const set = await defineSet(request, "net", { network: ["example.com"] });
  // The built-in profiles have no sandbox to add a set to.
  const slug = await createProject(request);
  const key = await createTicket(request, slug, {
    title: "Fetch it",
    body: BODY,
    status: "refined",
    permissions: [set],
  });
  await signIn(page);
  await openInbox(page, slug);
  const panel = inboxItem(page, key).getByTestId("elevation");
  await expect(panel).toContainText("Can't be approved:");
  await expect(panel).toContainText("runs unsandboxed");
  await expect(panel.locator(".run-actions button")).toHaveText(["Refuse"]);
  await expectNoSidewaysScroll(page);
  // The project's settings carry the same mark.
  await page.goto(`/projects/${slug}/settings`);
  await expect(page.locator(".sets-mark").first()).toContainText("runs unsandboxed");
  await expectNoSidewaysScroll(page);
});

test("Details shows and edits the sets a ticket asks for; Runs shows a run's", async ({
  page,
  request,
}) => {
  const asked = await defineSet(request, "asked", { network: ["asked.example.com"] });
  const other = await defineSet(request, "other", { description: "Another" });
  const slug = await sandboxedProject(request);
  const key = await createTicket(request, slug, {
    title: "Edit it",
    body: BODY,
    permissions: [asked],
  });
  await quietInbox(page);
  await signIn(page);
  await open(page, `/tickets/${key}`);
  const sets = page.getByTestId("ticket-sets");
  await expect(sets.locator(`[data-set="${asked}"]`)).toContainText("needs your sign-off");
  await expect(sets.locator(`[data-set="${asked}"]`)).toContainText("network: asked.example.com");

  await sets.getByRole("button", { name: `Remove ${asked}` }).click();
  await expect(sets.locator(`[data-set="${asked}"]`)).toContainText("removed on save");
  await sets.getByRole("combobox").selectOption(other);
  await expect(sets.locator(`[data-set="${other}"]`)).toContainText("asked for on save");
  await expectNoSidewaysScroll(page);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(sets.locator(`[data-set="${other}"]`)).toContainText("needs your sign-off");
  await expect(sets.locator(`[data-set="${asked}"]`)).toHaveCount(0);
  expect(await states(request, key)).toEqual([[other, "needs_sign_off"]]);

  await seed(request, "run", {
    project: slug,
    key,
    state: "stopped",
    permissions: {
      sets: ["default", other],
      pre_approved: [],
      enforced: false,
      elevation: { sets: [other], how: "elevation", approved_at: new Date().toISOString() },
    },
  });
  await open(page, `/tickets/${key}?tab=runs`);
  await expect(page.locator(".run-sets")).toHaveText(
    `sets: default, ${other} (approved by you) · unenforced`,
  );
  // A restart approves the set again, so it asks first.
  await page.getByRole("button", { name: "Restart" }).click();
  await expect(page.getByRole("alertdialog", { name: "Restart" })).toContainText(other);
});

test("a draft shows the sets its tickets ask for, and one can be dropped before Accept", async ({
  page,
  request,
}) => {
  const keep = await defineSet(request, "keep", { network: ["keep.example.com"] });
  const drop = await defineSet(request, "drop", { secrets: ["DROP"] });
  const slug = await createProject(request);
  const id = `d-${slug}`;
  await seed(request, "draft", {
    project: slug,
    id,
    tickets: [
      {
        ref: "a",
        type: "task",
        title: "Ask for two",
        body: BODY,
        permissions: [
          { set: keep, reason: "to fetch" },
          { set: drop, reason: "to sign in" },
        ],
      },
    ],
  });
  await quietInbox(page);
  await signIn(page);
  await open(page, `/drafts/${id}`);
  const row = page.locator('.draft-row[data-ref="a"]');
  await expect(row.locator(`[data-set="${keep}"]`)).toContainText("network: keep.example.com");
  await expect(row.locator(`[data-set="${drop}"]`)).toContainText("to sign in");
  await expect(row.locator(`[data-set="${drop}"]`)).toContainText("needs your sign-off");
  await expectNoSidewaysScroll(page);
  await row.getByRole("button", { name: `Drop ${drop}` }).click();
  await expect(row.locator(`[data-set="${drop}"]`)).toHaveCount(0);
  await page.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Created" })).toBeVisible();
  const { tickets } = await read<{ tickets: { key: string }[] }>(
    request,
    `/v1/projects/${slug}/tickets`,
  );
  expect(await states(request, tickets[0]?.key as string)).toEqual([[keep, "needs_sign_off"]]);
});

/** Settings' review and save of an elevated change, whose confirmation says `text`. */
async function confirmAndSave(page: Page, text: string): Promise<void> {
  const sheet = page.getByRole("dialog");
  await page.getByRole("button", { name: "Review and save" }).click();
  await expect(sheet).toContainText(text);
  await sheet.getByRole("button", { name: "Confirm" }).click();
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("saved")).toBeVisible();
}

/** A permission set, and a project whose own settings pre-approve it. */
async function preApprovedSet(request: APIRequestContext): Promise<{ name: string; slug: string }> {
  const name = await defineSet(request, "reg", { network: ["registry.example.com"] });
  const slug = await sandboxedProject(request);
  await patchProject(request, slug, { permissions: { approved: [name] } }, [
    "permissions.approved",
  ]);
  return { name, slug };
}

// Three tests, not one: together they come close to a test's 30 s in Firefox on a busy machine.
test("Settings adds a permission set, saying what it adds, and a project pre-approves it", async ({
  page,
  request,
}) => {
  const name = `reg${uniqueProject().slug.slice(1)}`;
  const slug = await sandboxedProject(request);
  await quietInbox(page);
  await signIn(page);
  await open(page, "/settings");
  const section = page.getByTestId("section-permissions");
  await section.getByLabel("New permission set's name").fill(name);
  await section.getByRole("button", { name: "Add permission set" }).click();
  await page
    .getByTestId(`field-permissions.${name}.network`)
    .locator("textarea")
    .fill("registry.example.com");
  await expectNoSidewaysScroll(page);
  await confirmAndSave(page, `The permission set ${name} adds network: registry.example.com.`);

  // The project pre-approves it in its own settings.
  await open(page, `/projects/${slug}/settings`);
  await page.getByTestId("field-permissions.approved").locator("textarea").fill(name);
  await confirmAndSave(page, `This project's tickets get ${name} without sign-off`);
  const key = await createTicket(request, slug, { title: "T", body: BODY, permissions: [name] });
  expect(await states(request, key)).toEqual([[name, "pre_approved"]]);
});

test("a changed permission set names the projects that have it", async ({ page, request }) => {
  const { name, slug } = await preApprovedSet(request);
  await quietInbox(page);
  await signIn(page);
  await open(page, "/settings");
  await page.getByTestId(`permissions-${name}`).locator("summary").first().click();
  await page.getByTestId(`field-permissions.${name}.skills`).locator("textarea").fill("mail");
  await confirmAndSave(page, `Pre-approved by: ${slug}, whose tickets get it without sign-off.`);
});

test("a permission set can't be removed while a project has it", async ({ page, request }) => {
  const { name, slug } = await preApprovedSet(request);
  await quietInbox(page);
  await signIn(page);
  await open(page, "/settings");
  const item = page.getByTestId(`permissions-${name}`);
  await item.locator("summary").first().click();
  await item.getByRole("button", { name: `Remove permission set ${name}` }).click();
  await page.getByRole("button", { name: "Review and save" }).click();
  await expect(page.getByTestId("refused")).toContainText(`unknown permission set ${name}`);
  await page.getByRole("button", { name: "Discard" }).click();
  await patchProject(request, slug, { permissions: null }, ["permissions.approved"]);
  await item.getByRole("button", { name: `Remove permission set ${name}` }).click();
  await confirmAndSave(
    page,
    `The permission set ${name} is removed: no ticket can ask for it any more.`,
  );
  await expect(item).toHaveCount(0);
});
