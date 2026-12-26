/**
 * The Ticket page (§3.4, §3.1 Ticket dialog): Details with Save, Revert and
 * the engine's problems under their fields; the markdown body without raw
 * HTML; the Pull request line; Dependencies; the Review tab's rounds,
 * decisions and fix requests, an approval among them; Runs and History;
 * live updates; the phone layout.
 */
import { expect, type Page, test } from "@playwright/test";
import {
  AUTH,
  browserDialogs,
  createProject,
  createTicket,
  crumb,
  crumbLink,
  expectNoSidewaysScroll,
  isPhone,
  open,
  quietInbox,
  read,
  seed,
  signIn,
} from "./support.ts";

const BODY = [
  "## Description",
  "",
  "Show the **pulse** in a `drawer`. <b>raw</b> <script>window.pwned = true</script>",
  "",
  "[a link](javascript:alert(1)) and [the spec](https://example.com/spec)",
  "",
  "## Acceptance criteria",
  "",
  "- [ ] It works",
  "- [x] It is fast",
  "",
].join("\n");

// No test here looks at toasts; other tests' inbox items would toast over
// the buttons these tests click (on phones, toasts sit at the bottom).
test.beforeEach(async ({ page }) => {
  await quietInbox(page);
});

// The page reloads its ticket on every change any test makes, so a routed
// request can still be in flight when a test ends; its handler must not then
// fail the worker.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

interface Detail {
  ticket: { key: string; title: string; status: string; labels?: string[] };
}

test("details: the body as markdown without raw HTML; edit, save and revert", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Show the pulse", body: BODY });
  await signIn(page);
  await open(page, `/tickets/${key}`);

  const ticket = page.getByTestId("ticket");
  await expect(ticket.getByRole("heading", { level: 1 })).toContainText("Show the pulse");
  await expect(page.getByTestId("status")).toHaveText("todo");
  await expect(crumb(page).getByRole("link", { name: slug, exact: true })).toHaveAttribute(
    "href",
    `/projects/${slug}`,
  );

  // The body is markdown; HTML in it stays text, and unsafe links aren't links.
  const body = ticket.locator(".markdown.body");
  await expect(body.locator("strong")).toHaveText("pulse");
  await expect(body.locator("code")).toHaveText("drawer");
  await expect(body).toContainText("<b>raw</b>");
  await expect(body.locator("b, script")).toHaveCount(0);
  expect(await page.evaluate(() => (window as { pwned?: boolean }).pwned)).toBeUndefined();
  await expect(body.getByRole("link", { name: "the spec" })).toHaveAttribute(
    "href",
    "https://example.com/spec",
  );
  await expect(body.getByRole("link", { name: "a link" })).toHaveCount(0);
  await expect(body.locator('input[type="checkbox"]')).toHaveCount(2);
  await expect(body.locator('input[type="checkbox"]').nth(1)).toBeChecked();
  await expectNoSidewaysScroll(page);

  // An edit marks the tab and enables Save; Revert drops it.
  const title = page.getByLabel("Title");
  const save = page.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();
  await title.fill("Show the pulse rows");
  await expect(page.getByRole("link", { name: "Details •" })).toBeVisible();
  await page.getByRole("button", { name: "Revert" }).click();
  await expect(title).toHaveValue("Show the pulse");
  await expect(page.getByRole("link", { name: "Details", exact: true })).toBeVisible();

  // Save sends the changed fields; text that stands for the same value is no edit.
  await title.fill("Show the pulse rows");
  await page.getByLabel("Labels").fill("web,  pulse");
  await page.getByLabel("Priority").selectOption("1");
  await save.click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(ticket.getByRole("heading", { level: 1 })).toContainText("Show the pulse rows");
  const saved = await read<Detail & { ticket: { priority?: number } }>(
    request,
    `/v1/tickets/${key}`,
  );
  expect(saved.ticket).toMatchObject({
    title: "Show the pulse rows",
    labels: ["web", "pulse"],
    priority: 1,
  });
  await expect(page.getByLabel("Labels")).toHaveValue("web, pulse");
  await expect(save).toBeDisabled();

  // The body is edited as text and previewed as markdown.
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Description").fill("## Description\n\nNow *shorter*.\n");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(ticket.locator(".markdown.body em")).toHaveText("shorter");
});

test("the engine's problems show under their fields", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Has a problem", body: "Body" });
  await signIn(page);
  await open(page, `/tickets/${key}`);

  await page.getByLabel("Parent").fill(`${key.split("-")[0]}-999`);
  await page.getByRole("button", { name: "Save" }).click();
  const field = page.locator(".field.invalid");
  await expect(field).toHaveCount(1);
  await expect(field).toContainText("Parent");
  await expect(field.locator(".field-problem")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Not saved" })).toBeVisible();

  // Editing the field again clears its problems.
  await page.getByLabel("Parent").fill("");
  await expect(page.locator(".field.invalid")).toHaveCount(0);
});

test("fields nobody is editing follow changes made elsewhere", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Before", body: "Body" });
  await signIn(page);
  await open(page, `/tickets/${key}`);
  await expect(page.getByLabel("Title")).toHaveValue("Before");
  await page.getByLabel("Labels").fill("mine");

  const response = await request.patch(`/v1/tickets/${key}`, {
    headers: AUTH,
    data: { title: "After", labels: ["theirs"] },
  });
  expect(response.status()).toBe(200);
  await expect(page.getByLabel("Title")).toHaveValue("After");
  // The field being edited keeps the person's text.
  await expect(page.getByLabel("Labels")).toHaveValue("mine");
});

test("an approval on the Review tab closes the ticket", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Ready for review", body: BODY });
  await seed(request, "review", { project: slug, key, verdict: "pass" });
  await signIn(page);
  await open(page, `/tickets/${key}?tab=review`);

  await expect(page.getByTestId("status")).toHaveText("human_review");
  const round = page.getByTestId("round-1");
  await expect(round).toContainText("Round 1");
  await expect(round).toContainText("✓ pass");
  await expect(round).toContainText("nit (1)");
  await expect(round).toContainText("src/a.ts:3");
  await expect(round).toContainText("Acceptance criteria: 2 of 2 met");
  await expect(round).toContainText("It works");
  await expect(round).toContainText("git diff 3f2c1a0 9e8d7b6");

  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByTestId("status")).toHaveText("done");
  await expect(page.getByRole("status").filter({ hasText: "Approved" })).toBeVisible();
  await expect(page.locator(".decisions")).toContainText("Approved after round 1");
  const detail = await read<Detail>(request, `/v1/tickets/${key}`);
  expect(detail.ticket.status).toBe("done");
});

test("Request changes needs a comment and sends it", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Needs work", body: BODY });
  await seed(request, "review", { project: slug, key, verdict: "reject" });
  await signIn(page);
  await open(page, `/tickets/${key}?tab=review`);

  const round = page.getByTestId("round-1");
  await expect(round).toContainText("✕ reject");
  await expect(round).toContainText("major (1)");
  await expect(round.locator(".detail strong")).toHaveText("one short");
  await expect(round.locator(".detail")).toContainText("<b>not bold</b>");
  await expect(round).toContainText("Acceptance criteria: 0 of 2 met");

  await page.getByRole("button", { name: "Request changes" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Write what to change" })).toBeVisible();
  await expect(page.getByTestId("status")).toHaveText("human_review");

  await page.getByLabel("Comment").fill("Use the event feed, **not** a timer.");
  await page.getByRole("button", { name: "Request changes" }).click();
  await expect(page.getByTestId("status")).toHaveText("in_progress");
  await expect(page.getByRole("status").filter({ hasText: "Changes requested" })).toHaveText(
    "Changes requested (now in_progress). The dispatcher starts a rework run when it can.",
  );
  const decisions = page.locator(".decisions");
  await expect(decisions).toContainText("Changes requested after round 1");
  await expect(decisions.locator("strong")).toHaveText("not");
});

test("Cancel ticket asks first; Keep ticket and Esc keep it", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Maybe drop", body: BODY });
  await seed(request, "review", { project: slug, key, verdict: "pass" });
  await signIn(page);
  await open(page, `/tickets/${key}?tab=review`);
  await expect(page.getByTestId("status")).toHaveText("human_review");

  const question = page.getByRole("alertdialog", { name: "Cancel ticket" });
  await page.getByRole("button", { name: "Cancel ticket" }).click();
  await expect(question).toContainText("Cancel this ticket?");
  // The question has the focus on Keep ticket, so Enter keeps it.
  await expect(question.getByRole("button", { name: "Keep ticket" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(question).toHaveCount(0);
  await expect(page.getByTestId("status")).toHaveText("human_review");
  expect((await read<Detail>(request, `/v1/tickets/${key}`)).ticket.status).toBe("human_review");
  // Keeping it gives the focus back to the button that asked.
  const cancelButton = page.getByRole("button", { name: "Cancel ticket" });
  await expect(cancelButton).toBeFocused();

  // Esc keeps it too, wherever the focus is in the question.
  await cancelButton.click();
  await question.getByRole("button", { name: "Cancel ticket" }).focus();
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(cancelButton).toBeFocused();
  await expect(page.getByTestId("status")).toHaveText("human_review");
  expect((await read<Detail>(request, `/v1/tickets/${key}`)).ticket.status).toBe("human_review");

  await page.getByRole("button", { name: "Cancel ticket" }).click();
  await question.getByRole("button", { name: "Cancel ticket" }).click();
  await expect(page.getByTestId("status")).toHaveText("cancelled");
  expect((await read<Detail>(request, `/v1/tickets/${key}`)).ticket.status).toBe("cancelled");
});

test("dependencies link to their tickets; runs and history", async ({ page, request }) => {
  const slug = await createProject(request);
  const first = await createTicket(request, slug, { title: "Lay the ground", body: "Body" });
  const second = await createTicket(request, slug, {
    title: "Build on it",
    body: "Body",
    depends_on: [first],
  });
  await signIn(page);
  await open(page, `/tickets/${second}?tab=dependencies`);

  await expect(page.getByLabel("Depends on")).toHaveValue(first);
  const dependsOn = page.locator(".related", { hasText: "Depends on" });
  await expect(dependsOn).toContainText("1 not done");
  await dependsOn.getByRole("link", { name: first }).click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${first}$`));
  await expect(page.getByTestId("ticket").getByRole("heading", { level: 1 })).toContainText(
    "Lay the ground",
  );
  await page.getByRole("link", { name: "Dependencies" }).click();
  await expect(page.locator(".related", { hasText: "Needed by" })).toContainText(second);

  await page.getByRole("link", { name: "Runs" }).click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${first}\\?tab=runs$`));
  await expect(page.getByText("No runs yet.")).toBeVisible();

  await page.getByRole("link", { name: "History" }).click();
  await expect(page.getByTestId("history")).toContainText("created in todo");
  await expectNoSidewaysScroll(page);
});

test("an unknown ticket says so", async ({ page }) => {
  await signIn(page);
  await open(page, "/tickets/NOPE-404");
  await expect(page.getByRole("alert")).toContainText("There is no ticket NOPE-404");
});

test("leaving with unsaved edits asks on the page first", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Keep my edits", body: "Body" });
  await signIn(page);
  await open(page, `/tickets/${key}`);
  const project = crumbLink(page, slug);
  const title = page.getByLabel("Title");
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });

  // Without edits, nothing asks.
  await project.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
  await page.goBack();
  await expect(title).toHaveValue("Keep my edits");

  // Forward (or Back) within the board asks, and keeps the address while it asks.
  await title.fill("Keep my edits, please");
  await page.goForward();
  await expect(question).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/tickets/${key}$`));
  await question.getByRole("button", { name: "Stay" }).click();
  await expect(question).toHaveCount(0);
  await expect(title).toHaveValue("Keep my edits, please");

  // Another tab of the same ticket keeps the edits without asking.
  await page.getByRole("link", { name: /^Dependencies/ }).click();
  await expect(page).toHaveURL(/tab=dependencies/);
  await expect(question).toHaveCount(0);
  await page.getByRole("link", { name: /^Details/ }).click();
  await expect(title).toHaveValue("Keep my edits, please");

  // A link within the board asks; Stay keeps the page and the edits.
  await project.click();
  await expect(question).toContainText("Leave without saving your edits?");
  await question.getByRole("button", { name: "Stay" }).click();
  await expect(question).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/tickets/${key}$`));
  await expect(title).toHaveValue("Keep my edits, please");

  // Leave goes on without the edits.
  await project.click();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
  const stored = await read<Detail>(request, `/v1/tickets/${key}`);
  expect(stored.ticket.title).toBe("Keep my edits");
});

test("a held Back or Forward keeps the history as it was", async ({ page, request }) => {
  const slug = await createProject(request);
  const first = await createTicket(request, slug, { title: "Lay the ground", body: "Body" });
  const second = await createTicket(request, slug, {
    title: "Build on it",
    body: "Body",
    depends_on: [first],
  });
  await signIn(page);
  await open(page, `/tickets/${second}?tab=dependencies`);
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });
  const entries = () => page.evaluate(() => window.history.length);
  const heading = page.getByTestId("ticket").getByRole("heading", { level: 1 });

  await page
    .locator(".related", { hasText: "Depends on" })
    .getByRole("link", { name: first })
    .click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${first}$`));
  const count = await entries();

  // Back with edits: Stay keeps the page, and no entry is added.
  await page.getByLabel("Title").fill("Lay the ground, edited");
  await page.goBack();
  await expect(question).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/tickets/${first}$`));
  await question.getByRole("button", { name: "Stay" }).click();
  await expect(page.getByLabel("Title")).toHaveValue("Lay the ground, edited");
  expect(await entries()).toBe(count);

  // Back again, and Leave: the earlier page, with the later one still forward.
  await page.goBack();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${second}\\?tab=dependencies$`));
  await expect(heading).toContainText("Build on it");
  expect(await entries()).toBe(count);

  // Forward with edits: Stay keeps the forward entry, so Forward asks again.
  await page.getByLabel("Depends on").fill("");
  await page.goForward();
  await expect(question).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/tickets/${second}\\?tab=dependencies$`));
  await question.getByRole("button", { name: "Stay" }).click();
  expect(await entries()).toBe(count);
  await page.goForward();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${first}$`));
  await expect(page.getByLabel("Title")).toHaveValue("Lay the ground");
  expect(await entries()).toBe(count);

  // Without edits, Back goes straight on.
  await page.goBack();
  await expect(heading).toContainText("Build on it");
  await expect(question).toHaveCount(0);
});

test("the decisions show only in a review state; a typed comment asks before leaving", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const waiting = await createTicket(request, slug, { title: "Not yet reviewed", body: BODY });
  const reviewed = await createTicket(request, slug, { title: "Ready for review", body: BODY });
  await seed(request, "review", { project: slug, key: reviewed, verdict: "pass" });
  await signIn(page);

  // A ticket that isn't waiting for a review has no decisions to make.
  await open(page, `/tickets/${waiting}?tab=review`);
  await expect(page.getByTestId("no-decision")).toContainText("it is in todo");
  await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await expect(page.getByLabel("Comment")).toHaveCount(0);

  await open(page, `/tickets/${reviewed}?tab=review`);
  await expect(page.getByTestId("status")).toHaveText("human_review");
  const comment = page.getByLabel("Comment");
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });
  await comment.fill("Half a thought");

  // Other tabs of the ticket keep the comment without asking.
  await page.getByRole("link", { name: /^History/ }).click();
  await expect(page.getByTestId("history")).toBeVisible();
  await expect(question).toHaveCount(0);
  await page.getByRole("link", { name: /^Review/ }).click();
  await expect(comment).toHaveValue("Half a thought");

  // Leaving the page asks in the decision box; Stay keeps the comment.
  const project = crumbLink(page, slug);
  await project.click();
  await expect(page.locator(".decision").getByRole("alertdialog")).toContainText(
    "Leave without sending your comment?",
  );
  await question.getByRole("button", { name: "Stay" }).click();
  await expect(comment).toHaveValue("Half a thought");
  await expect(page).toHaveURL(new RegExp(`/tickets/${reviewed}\\?tab=review$`));

  await project.click();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
});

/** Makes the engine answer `GET` on `path` with `status` from now on. */
async function failLoads(page: Page, path: string, status: number, message: string) {
  await page.route(`**${path}`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "failed", message } }),
        })
      : route.continue(),
  );
}

test("a ticket gone while it has edits reads as gone, and leaving is free", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Soon gone", body: "Body" });
  const dialogs = browserDialogs(page);
  await signIn(page);
  await open(page, `/tickets/${key}`);
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });
  await page.getByLabel("Title").fill("Soon gone, edited");

  // Removed from the data folder: the engine answers 404; a change elsewhere
  // makes the page load again.
  await failLoads(page, `/v1/tickets/${key}`, 404, `unknown ticket: ${key}`);
  await createTicket(request, slug, { title: "A change elsewhere" });
  await expect(page.getByRole("alert")).toContainText(`There is no ticket ${key}`);
  await expect(page.getByLabel("Title")).toHaveCount(0);

  await page.getByRole("link", { name: "Herdr Board" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(question).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/tickets/${key}$`));
  expect(dialogs).toEqual([]);
});

test("a ticket that can't be loaded keeps its edits and still asks", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Hard to read", body: "Body" });
  await signIn(page);
  await open(page, `/tickets/${key}`);
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });
  const title = page.getByLabel("Title");
  await title.fill("Hard to read, edited");

  await failLoads(page, `/v1/tickets/${key}`, 500, "the ticket file is unreadable");
  await createTicket(request, slug, { title: "A change elsewhere" });
  await expect(
    page.getByRole("alert").filter({ hasText: "The ticket file is unreadable" }),
  ).toBeVisible();
  await expect(title).toHaveValue("Hard to read, edited");

  // The question shows in the save bar, on every tab.
  const project = crumbLink(page, slug);
  for (const tab of ["Details", "Review", "History"]) {
    await page.getByRole("link", { name: new RegExp(`^${tab}`) }).click();
    await project.click();
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Stay" }).click();
    await expect(question).toHaveCount(0);
  }
  await project.click();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
});

test("a comment for a ticket decided elsewhere doesn't ask before leaving", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Decided elsewhere", body: BODY });
  await seed(request, "review", { project: slug, key, verdict: "pass" });
  const dialogs = browserDialogs(page);
  await signIn(page);
  await open(page, `/tickets/${key}?tab=review`);
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });
  await page.getByLabel("Comment").fill("Half a thought");
  // On another tab, the comment still asks while it can be sent.
  await page.getByRole("link", { name: /^History/ }).click();
  const project = crumbLink(page, slug);
  await project.click();
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Stay" }).click();

  const response = await request.post(`/v1/tickets/${key}/decision`, {
    headers: AUTH,
    data: { decision: "approve" },
  });
  expect(response.ok()).toBe(true);
  await expect(page.getByTestId("status")).toHaveText("done");
  await project.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
  await expect(question).toHaveCount(0);
  expect(dialogs).toEqual([]);
});

test("the Review tab says so when the workflow doesn't load", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Waiting", body: BODY });
  await seed(request, "review", { project: slug, key, verdict: "pass" });
  await failLoads(page, `/v1/projects/${slug}/workflow`, 500, "the workflow is broken");
  await signIn(page);
  await open(page, `/tickets/${key}?tab=review`);
  const box = page.getByTestId("no-decision");
  await expect(box.getByRole("alert")).toHaveText("The workflow is broken.");
  await expect(box).toContainText("show once the project's workflow loads");
  await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
});

test("signing out with unsaved edits asks first; a session ended elsewhere frees the page", async ({
  page,
  context,
  request,
}) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Signed in", body: "Body" });
  const dialogs = browserDialogs(page);
  await signIn(page);
  await open(page, `/tickets/${key}`);
  const question = page.getByRole("alertdialog", { name: "Unsaved edits" });
  const title = page.getByLabel("Title");
  await title.fill("Signed in, edited");

  const signOut = page.getByRole("button", { name: "Sign out" });
  await signOut.click();
  await question.getByRole("button", { name: "Stay" }).click();
  await expect(title).toHaveValue("Signed in, edited");
  await signOut.click();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");

  // Signed in again with edits, the session ends elsewhere: the sign-in
  // page replaces the ticket, and nothing holds the page any more.
  await signIn(page);
  await open(page, `/tickets/${key}`);
  await title.fill("Signed in, edited again");
  await context.clearCookies();
  await createTicket(request, slug, { title: "A change elsewhere" });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
  await page.goBack();
  expect(dialogs).toEqual([]);
});

/** Makes the engine's `GET` of a ticket come back changed by `change`. */
async function alterTicket(
  page: Page,
  key: string,
  change: (detail: Record<string, unknown>) => void,
) {
  await page.route(`**/v1/tickets/${key}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    try {
      const response = await route.fetch();
      const detail = (await response.json()) as Record<string, unknown>;
      change(detail);
      await route.fulfill({ response, json: detail });
    } catch (error) {
      // The page dropped the request (the feed's first batch reloads it,
      // D84) or the test ended: nothing waits for this answer any more.
      if (page.isClosed() || /disposed|Test ended|already handled/i.test(String(error))) return;
      throw error;
    }
  });
}

test("a body that fails to draw is shown as written; the rest of the page stays", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Odd comment", body: BODY });
  // A comment that isn't text makes the markdown view throw.
  await alterTicket(page, key, (detail) => {
    detail.decisions = [
      { number: 1, at: "2026-12-01T10:00:00Z", decision: "approve", round: null, comment: 42 },
    ];
  });
  await signIn(page);
  await open(page, `/tickets/${key}?tab=review`);

  const decisions = page.locator(".decisions");
  await expect(decisions.getByTestId("markdown-plain")).toHaveText("42");
  await expect(page.getByTestId("ticket").getByRole("heading", { level: 1 })).toContainText(
    "Odd comment",
  );
  await expect(page.getByTestId("page-failed")).toHaveCount(0);
});

test("a page that fails to draw says so, and other pages still work", async ({ page, request }) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Broken labels", body: BODY });
  // Labels that aren't a list make the Ticket page throw.
  await alterTicket(page, key, (detail) => {
    (detail.ticket as Record<string, unknown>).labels = 5;
  });
  await signIn(page);
  await open(page, `/projects/${slug}`);
  if (isPhone(page)) await page.getByTestId("tab-todo").click();
  await page.getByTestId(`card-${key}`).getByRole("link").click();

  await expect(page.getByTestId("page-failed")).toBeVisible();
  await expect(page.getByTestId("ticket")).toHaveCount(0);

  // Back to the board within the app: the error is cleared.
  await page.goBack();
  await expect(page.getByTestId(`card-${key}`)).toBeVisible();
  await expect(page.getByTestId("page-failed")).toHaveCount(0);
});

test("the pull request on the card, the Details tab and its fix requests, live (§3.1, §8.5)", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Open a pull request", body: "Body" });
  const url = "https://github.com/example/dash/pull/42";
  const record = {
    repo: "example/dash",
    number: 42,
    url,
    id: "PR_42",
    state: "open",
    draft: false,
    reviews_posted: 0,
    decisions_posted: 0,
    auto_merge: true,
    head: "9e8d7b6",
    polled_head: "9e8d7b6",
    mergeable: "MERGEABLE",
    merge_state: "BLOCKED",
    checks: "FAILURE",
    blocked: { reason: "checks", checks: ["test"], head: "9e8d7b6" },
    check_runs: [
      { name: "test", required: true, state: "failing", url: "https://ci.example/test" },
      { name: "lint", required: true, state: "passing" },
      { name: "lint", required: true, state: "failing" },
      { name: "scan", required: true, state: "passing", url: "javascript:alert(1)" },
      { name: "coverage", required: false, state: "pending" },
    ],
    polled_at: new Date().toISOString(),
  };
  await seed(request, "pr", { project: slug, key, record, fixes: [["test"]] });
  await signIn(page);

  // The card: number, state, checks and why it can't merge; a link to it.
  await open(page, `/projects/${slug}`);
  if (isPhone(page)) await page.getByTestId("tab-todo").click();
  const badge = page.getByTestId(`pr-${key}`);
  await expect(badge).toHaveText("#42 ready ✕ blocked");
  await expect(badge).toHaveAttribute("href", url);
  await expect(badge).toHaveAttribute("target", "_blank");

  // The Details tab's Pull request line.
  await open(page, `/tickets/${key}`);
  const line = page.getByTestId("pull-request");
  await expect(line.getByRole("link", { name: "#42" })).toHaveAttribute("href", url);
  await expect(line).toContainText("ready, auto-merge on");
  await expect(line).toContainText("blocked: required checks failing: test, lint");
  await expect(line.getByRole("link", { name: "test" })).toHaveAttribute(
    "href",
    "https://ci.example/test",
  );
  // Two checks of the same name (from two apps) both show, each with its state.
  await expect(line.getByRole("listitem").filter({ hasText: "lint" })).toHaveText([
    /lint\s*passing/,
    /lint\s*failing/,
  ]);
  // An address the page may not link to is shown without a link.
  await expect(line).toContainText("scan");
  await expect(line.getByRole("link", { name: "scan" })).toHaveCount(0);
  await expect(line).toContainText("1 other check, 1 pending");

  // Live from the change feed: a poll that didn't read the single checks.
  const { check_runs: _, ...unread } = record;
  await seed(request, "pr", { project: slug, key, record: unread });
  await expect(line).toContainText("single checks not known right now");
  await expect(line).toContainText("which ones hasn't been read yet");
  await expect(line.getByRole("listitem")).toHaveCount(0);

  // Merged.
  await seed(request, "pr", {
    project: slug,
    key,
    record: { ...record, state: "merged", checks: "SUCCESS", blocked: null },
  });
  await expect(line).toContainText("merged");
  await expect(line).not.toContainText("blocked:");

  // The Review tab lists the fix request with its failing check.
  await page.getByRole("link", { name: "Review" }).click();
  const fixes = page.getByTestId("fixes");
  await expect(fixes).toContainText("Failing checks: test");
  await expect(fixes.getByRole("link", { name: "test" })).toHaveAttribute(
    "href",
    "https://ci.example/test",
  );
  await expectNoSidewaysScroll(page);
});

test("a review round links to its review on the pull request once posted (§3.1, §8.5)", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const key = await createTicket(request, slug, { title: "Review it", body: BODY });
  for (let round = 1; round <= 3; round++) {
    await seed(request, "review", { project: slug, key, verdict: "reject" });
  }
  const url = "https://github.com/example/dash/pull/43#pullrequestreview-7";
  const record = {
    repo: "example/dash",
    reviews_posted: 2,
    decisions_posted: 0,
    // An address the page may not link to gives no link.
    review_urls: { 1: url, 2: "javascript:alert(1)" },
  };
  await seed(request, "pr", { project: slug, key, record });
  await signIn(page);
  await open(page, `/tickets/${key}?tab=review`);
  const link = page.getByTestId("round-1").getByRole("link", { name: "on the pull request" });
  await expect(link).toHaveAttribute("href", url);
  await expect(link).toHaveAttribute("target", "_blank");
  for (const round of [2, 3]) {
    await expect(page.getByTestId(`round-${round}`)).toContainText(`Round ${round}`);
    await expect(page.getByTestId(`round-${round}`).getByRole("link")).toHaveCount(0);
  }
  await expectNoSidewaysScroll(page);
});
