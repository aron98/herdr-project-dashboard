/**
 * The issue sync (§14) on the web, against the engine and a fake GitHub
 * (`serve.ts`): the Issue sync section of a project's settings (link with
 * its dry run, status, Sync now, Unlink), the Ticket page's Issue line, a
 * conflict's Keep board's and Take GitHub's there and on Home, Accept for an
 * outsider's issue, a card's issue badge, and where a failed sync opens.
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
} from "./support.ts";

interface Issue {
  title: string;
  body?: string;
  author?: string;
}

/** A project with a ticket, and a repository of the same name with these issues. */
async function setUp(request: APIRequestContext, issues: Issue[] = []) {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Mirror me", body: "One.\n\nTwo.\n" });
  await seed(request, "repo", { name: slug, issues });
  return { slug, key };
}

/** Links it over the API and waits until the first import and export are done. */
async function link(request: APIRequestContext, slug: string, repo = slug): Promise<void> {
  const response = await request.post(`/v1/projects/${slug}/sync/link`, {
    headers: AUTH,
    data: { repo: `octo/${repo}`, confirm: ["sync.repo", "sync.people"] },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await expect
    .poll(async () => {
      const { sync } = await read<{ sync: { state: string; last_poll: string | null } }>(
        request,
        `/v1/projects/${slug}/sync`,
      );
      return sync.state;
    })
    .toBe("idle");
  await seed(request, "sync-pass", { project: slug });
}

async function issueOf(request: APIRequestContext, key: string): Promise<number> {
  const { sync } = await read<{ sync: { issue: { number: number } } }>(
    request,
    `/v1/tickets/${key}`,
  );
  return sync.issue.number;
}

/** Title and body changed on both sides: two fields wait. */
async function conflict(request: APIRequestContext, slug: string, key: string): Promise<void> {
  const number = await issueOf(request, key);
  await seed(request, "issue", {
    name: slug,
    number,
    title: "GitHub's title",
    body: `One, GitHub.\n\nTwo.\n\n<!-- herdr-board: ${key} -->`,
  });
  const response = await request.patch(`/v1/tickets/${key}`, {
    headers: AUTH,
    data: { title: "Board's title", body: "One, board.\n\nTwo.\n" },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await expect
    .poll(async () => {
      await seed(request, "sync-pass", { project: slug });
      const { sync } = await read<{ sync: { conflicts: unknown[] } }>(
        request,
        `/v1/tickets/${key}`,
      );
      return sync.conflicts.length;
    })
    .toBe(2);
}

/** Toasts of other tests' items would cover what a click aims at. */
async function openQuiet(page: Page, path: string): Promise<void> {
  await open(page, path);
  await page.getByTestId("toasts").evaluate((stack: HTMLElement) => {
    stack.style.display = "none";
  });
}

test("links a project after a dry run, syncs it now, and unlinks it", async ({ page, request }) => {
  const { slug, key } = await setUp(request, [{ title: "From GitHub", author: "octo" }]);
  await signIn(page);
  await quietInbox(page);
  await openQuiet(page, `/projects/${slug}/settings`);
  const section = page.getByTestId("section-sync");
  const linkButton = section.getByRole("button", { name: "Link", exact: true });
  await expect(section.getByText("Not linked.")).toBeVisible();
  await expect(linkButton).toBeDisabled();

  await section.getByLabel("Repository").fill(`octo/${slug}`);
  await section.getByRole("button", { name: "Dry run" }).click();
  await expect(section.getByTestId("link-would")).toContainText(
    "Would import 1 issue(s), export 1 ticket(s)",
  );
  // The dry run was of other settings.
  await section.getByLabel("Import", { exact: true }).selectOption("all");
  await expect(linkButton).toBeDisabled();
  await section.getByRole("button", { name: "Dry run" }).click();
  await expect(linkButton).toBeEnabled();
  await expectNoSidewaysScroll(page);

  await linkButton.click();
  await expect(section.getByText("Link it?")).toBeVisible();
  await linkButton.click();
  const status = section.getByTestId("sync-status");
  await expect(status).toContainText("In sync", { timeout: 15_000 });
  await expect(status.getByRole("link", { name: `octo/${slug}` })).toBeVisible();
  await expect(status).toContainText("Linked tickets");
  expect(await issueOf(request, key)).toBeGreaterThan(0);
  await expectNoSidewaysScroll(page);

  await section.getByRole("button", { name: "Sync now" }).click();
  await expect(section.getByText(`Syncing ${slug} now.`)).toBeVisible();

  await section.getByRole("button", { name: "Unlink" }).click();
  await expect(section.getByText(`Unlink ${slug} from octo/${slug}?`)).toBeVisible();
  await section.getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(section.getByText("Not linked.")).toBeVisible();
});

test("a confirmation sends the link it asked about; a question goes with its repository", async ({
  page,
  request,
}) => {
  const { slug } = await setUp(request);
  await seed(request, "repo", { name: `${slug}-other`, issues: [] });
  await signIn(page);
  await quietInbox(page);
  await openQuiet(page, `/projects/${slug}/settings`);
  const section = page.getByTestId("section-sync");
  const linkButton = section.getByRole("button", { name: "Link", exact: true });
  const sent: Record<string, unknown>[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/sync/link")) sent.push(r.postDataJSON());
  });
  const repository = section.getByLabel("Repository");
  await repository.fill(`octo/${slug}`);
  await section.getByRole("button", { name: "Dry run" }).click();
  await linkButton.click();
  await expect(section.getByText("Link it?")).toBeVisible();
  await expect(repository).toBeDisabled();
  await linkButton.click();
  await expect(section.getByTestId("sync-status")).toContainText("In sync", { timeout: 15_000 });
  expect(sent.at(-1)).toMatchObject({ repo: `octo/${slug}`, people: ["octo"] });
  expect(sent.at(-1)?.confirm).toContain("sync.people");

  // Unlink asks about the repository linked now: linked to another one, it asks no more.
  await section.getByRole("button", { name: "Unlink" }).click();
  const question = section.getByText(`Unlink ${slug} from octo/${slug}?`);
  await expect(question).toBeVisible();
  const unlinked = await request.post(`/v1/projects/${slug}/sync/unlink`, { headers: AUTH });
  expect(unlinked.ok(), await unlinked.text()).toBe(true);
  await link(request, slug, `${slug}-other`);
  await expect(section.getByRole("link", { name: `octo/${slug}-other` })).toBeVisible();
  await expect(question).toHaveCount(0);
  await expect(section.getByRole("alertdialog")).toHaveCount(0);
});

test("Unlink drops the unsaved edits of the sync's settings, and no others", async ({
  page,
  request,
}) => {
  const { slug } = await setUp(request);
  await link(request, slug);
  await signIn(page);
  await quietInbox(page);
  await openQuiet(page, `/projects/${slug}/settings`);
  const section = page.getByTestId("section-sync");
  const bar = page.getByTestId("save-bar");
  const edit = () =>
    section.getByTestId("field-sync.direction").getByRole("combobox").selectOption("export");
  await edit();
  await page.getByTestId("field-name").getByRole("textbox").fill("Renamed");
  await expect(bar).toContainText("2 settings changed");
  await section.getByRole("button", { name: "Unlink" }).click();
  await section.getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(section.getByText("Not linked.")).toBeVisible();
  await expect(bar).toContainText("1 setting changed");

  // Unlinked elsewhere, they go too.
  await link(request, slug);
  await edit();
  await expect(bar).toContainText("2 settings changed");
  const unlinked = await request.post(`/v1/projects/${slug}/sync/unlink`, { headers: AUTH });
  expect(unlinked.ok(), await unlinked.text()).toBe(true);
  await expect(section.getByText("Not linked.")).toBeVisible();
  await expect(bar).toContainText("1 setting changed");
});

test("the status is asked for every 30 s, also after a failure and while not linked", async ({
  page,
  request,
}) => {
  const { slug } = await setUp(request);
  await page.clock.install();
  await signIn(page);
  await quietInbox(page);
  let asked = 0;
  let down = true;
  await page.route(`**/v1/projects/${slug}/sync`, (route) => {
    asked++;
    return down
      ? route.fulfill({ status: 500, json: { error: { code: "failed", message: "Try later" } } })
      : route.continue();
  });
  await openQuiet(page, `/projects/${slug}/settings`);
  const section = page.getByTestId("section-sync");
  await expect(section.getByText("Try later")).toBeVisible();
  down = false;
  await page.clock.runFor(31_000);
  await expect(section.getByText("Not linked.")).toBeVisible();
  await expect(section.getByText("Try later")).toHaveCount(0);
  const before = asked;
  await page.clock.runFor(31_000);
  await expect.poll(() => asked).toBeGreaterThan(before);
});

test("a link that can't be made says why on the form", async ({ page, request }) => {
  const slug = await createProject(request);
  await signIn(page);
  await quietInbox(page);
  await openQuiet(page, `/projects/${slug}/settings`);
  const section = page.getByTestId("section-sync");
  await section.getByLabel("Repository").fill("not a repository");
  await section.getByRole("button", { name: "Dry run" }).click();
  await expect(section.locator(".problem").first()).toBeVisible();
  await expect(section.getByRole("button", { name: "Link", exact: true })).toBeDisabled();
});

test("the ticket and its card link the issue; a conflict is settled on the ticket", async ({
  page,
  request,
}) => {
  const { slug, key } = await setUp(request);
  await link(request, slug);
  const number = await issueOf(request, key);
  const url = `https://github.com/octo/${slug}/issues/${number}`;
  await signIn(page);
  await quietInbox(page);
  await openQuiet(page, `/tickets/${key}`);
  const line = page.getByTestId("issue");
  await expect(line.getByRole("link", { name: `#${number}` })).toHaveAttribute("href", url);
  await expect(line).toContainText("synced");

  await conflict(request, slug, key);
  await openQuiet(page, `/projects/${slug}`);
  const badge = page.getByTestId(`issue-${key}`);
  await expect(badge).toHaveText(`#${number} ⇋`);
  await expect(badge).toHaveAttribute("href", url);

  await openQuiet(page, `/tickets/${key}`);
  await expect(line).toContainText("Board's title");
  await expect(line).toContainText("GitHub's title");
  await expect(line).toContainText("One, GitHub.");
  await expectNoSidewaysScroll(page);
  await line.getByRole("button", { name: "Take GitHub's title" }).click();
  await expect(line.getByRole("button", { name: "Take GitHub's title" })).toHaveCount(0);
  await line.getByRole("button", { name: "Keep board's body" }).click();
  await expect(line.getByTestId("sync-conflicts")).toHaveCount(0);
  const { ticket } = await read<{ ticket: { title: string; body: string } }>(
    request,
    `/v1/tickets/${key}`,
  );
  expect(ticket).toMatchObject({ title: "GitHub's title", body: "One, board.\n\nTwo.\n" });
});

test("a conflict is settled on Home", async ({ page, request }) => {
  const { slug, key } = await setUp(request);
  await link(request, slug);
  await conflict(request, slug, key);
  await signIn(page);
  await openQuiet(page, `/?project=${slug}`);
  await page.getByTestId("pulse").evaluate((rows: HTMLElement) => {
    rows.style.display = "none";
  });
  const waiting = page.getByTestId("sync-conflicts");
  await expect(waiting).toContainText("GitHub's title");
  await expectNoSidewaysScroll(page);
  await waiting.getByRole("button", { name: "Keep board's title" }).click();
  await expect(waiting.getByRole("button", { name: "Keep board's title" })).toHaveCount(0);
  await waiting.getByRole("button", { name: "Take GitHub's body" }).click();
  await expect(waiting).toHaveCount(0);
  const { ticket } = await read<{ ticket: { title: string; body: string } }>(
    request,
    `/v1/tickets/${key}`,
  );
  expect(ticket).toMatchObject({ title: "Board's title", body: "One, GitHub.\n\nTwo.\n" });
});

test("an outsider's issue waits for Accept, on Home and on its ticket", async ({
  page,
  request,
}) => {
  const { slug } = await setUp(request, [
    { title: "First request", body: "Please.", author: "eve" },
    { title: "Second request", body: "Please.", author: "eve" },
  ]);
  await link(request, slug);
  const { items } = await read<{
    items: { ticket: string; title: string; awaits_acceptance?: boolean }[];
  }>(request, `/v1/inbox?project=${slug}`);
  const keyOf = (title: string) =>
    items.find((i) => i.title === title && i.awaits_acceptance)?.ticket ?? "";
  const [first, second] = [keyOf("First request"), keyOf("Second request")];
  expect([first, second]).not.toContain("");

  await signIn(page);
  await openQuiet(page, `/?project=${slug}`);
  await page.getByTestId("pulse").evaluate((rows: HTMLElement) => {
    rows.style.display = "none";
  });
  await page.getByRole("button", { name: `Accept ${first}` }).click();
  await expect(page.getByRole("button", { name: `Accept ${first}` })).toHaveCount(0);

  await openQuiet(page, `/tickets/${second}`);
  const line = page.getByTestId("issue");
  await expect(line).toContainText("No agent runs it");
  await expectNoSidewaysScroll(page);
  await line.getByRole("button", { name: `Accept ${second}` }).click();
  await expect(line.getByTestId("accept")).toHaveCount(0);
  for (const key of [first, second]) {
    const { ticket } = await read<{ ticket: { from_outside: string } }>(
      request,
      `/v1/tickets/${key}`,
    );
    expect(ticket.from_outside).toBe("accepted");
  }
});

test("a failed sync's item opens the project's Issue sync, which says why", async ({
  page,
  request,
}) => {
  const { slug } = await setUp(request);
  await link(request, slug);
  await seed(request, "sync-pass", { project: slug, down: true });
  await signIn(page);
  await openQuiet(page, `/?project=${slug}`);
  await page.getByTestId("pulse").evaluate((rows: HTMLElement) => {
    rows.style.display = "none";
  });
  await expect(page.getByTestId("inbox")).toContainText("502");
  await expectNoSidewaysScroll(page);
  await page.locator(`a[href="/projects/${slug}/settings#sync"]`).first().click();
  const section = page.getByTestId("section-sync");
  await expect(section).toBeInViewport();
  await expect(section.getByTestId("sync-status")).toContainText("Last error");
});
