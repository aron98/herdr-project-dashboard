/**
 * The Chat page (§3.4, §9.3): a person asks an agent about a project and
 * accepts the draft it proposes; what the chat says while its agent works,
 * asks or is gone; Rename, End chat, Delete, Reopen and New chat; and that
 * an answer or a question never lands on another chat than its own. The
 * tests speak for the agents (`chats.ts`).
 */
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import {
  AUTH,
  createProject,
  crumb,
  crumbLink,
  expectNoSidewaysScroll,
  open,
  quietInbox,
  read,
  seed,
  signIn,
} from "./support.ts";

/** The chat's agent does something; resolves with what was typed into its terminal so far. */
async function agent(
  request: APIRequestContext,
  chat: string,
  act: string,
  more: Record<string, unknown> = {},
): Promise<string[]> {
  const answer = await seed(request, "chat", { chat, act, ...more });
  return (answer as { typed: string[] }).typed;
}

async function openChat(
  request: APIRequestContext,
  slug: string,
  message: string,
): Promise<string> {
  const response = await request.post(`/v1/projects/${slug}/chats`, {
    headers: AUTH,
    data: { message },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { chat: { id: string } }).chat.id;
}

async function end(request: APIRequestContext, chat: string): Promise<void> {
  const response = await request.post(`/v1/chats/${chat}/end`, { headers: AUTH });
  expect(response.status()).toBe(200);
}

async function endedChat(request: APIRequestContext, slug: string, message: string) {
  const id = await openChat(request, slug, message);
  await end(request, id);
  return id;
}

const isOpen = async (request: APIRequestContext, slug: string, id: string) => {
  const { chats } = await read<{ chats: { id: string; open: boolean }[] }>(
    request,
    `/v1/projects/${slug}/chats`,
  );
  return chats.find((c) => c.id === id)?.open;
};

const chatPath = (slug: string, id?: string) =>
  `/projects/${slug}/chat${id === undefined ? "" : `?id=${id}`}`;
const log = (page: Page): Locator => page.getByRole("log", { name: "Messages" });
const status = (page: Page): Locator => page.getByTestId("chat-status");
const title = (page: Page): Locator => page.locator(".chat-head h2");
const button = (page: Page, name: string): Locator =>
  page.getByTestId("chat").getByRole("button", { name, exact: true });
const input = (page: Page): Locator => page.getByRole("textbox", { name: "Message" });
const inList = (page: Page, name: string): Locator =>
  page.getByRole("list", { name: "Chats" }).getByRole("link", { name });

test("a person chats about a project and accepts a proposed draft", async ({ page, request }) => {
  const slug = await createProject(request);
  await signIn(page);
  await quietInbox(page);
  await open(page, `/projects/${slug}`);
  await page.getByRole("link", { name: "Chat", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/chat$`));
  await expect(page.getByTestId("chat-none")).toContainText("No chats yet");
  await expectNoSidewaysScroll(page);

  await button(page, "New chat").click();
  await expect(title(page)).toHaveText("New chat");
  const { chats } = await read<{ chats: { id: string }[] }>(request, `/v1/projects/${slug}/chats`);
  const id = chats[0]?.id as string;

  // The message waits until the agent rests, and is then typed in.
  await input(page).fill("What is stuck?\nAnd why?");
  await button(page, "Send").click();
  await expect(input(page)).toHaveValue("");
  await expect(log(page)).toContainText("Waiting for the agent");
  await expect(title(page)).toHaveText("What is stuck? And why?");
  expect(await agent(request, id, "rest")).toEqual([
    "Message 1 from the person:\nWhat is stuck?\nAnd why?",
  ]);
  await expect(log(page)).not.toContainText("Waiting for the agent");
  await expect(status(page)).toHaveText("The agent is working…");

  // The answers come as they are made, as markdown without raw HTML.
  await agent(request, id, "reply", { text: "The **importer**. <b>raw</b>" });
  await expect(log(page).locator(".from-agent strong").last()).toHaveText("importer");
  await expect(log(page).locator(".from-agent")).toContainText("<b>raw</b>");
  await agent(request, id, "draft", {
    title: "Split the importer",
    tickets: [{ ref: "a", type: "task", title: "Move the parser", body: "Move it." }],
  });
  await agent(request, id, "rest");
  await expect(status(page)).toHaveText("The agent waits for you.");
  await expect(log(page)).toContainText("Split the importer");
  await expectNoSidewaysScroll(page);

  await log(page).getByRole("link", { name: "Open draft" }).click();
  await expect(page.getByTestId("draft-tree")).toContainText("Move the parser");
  await page.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Created" })).toBeVisible();
  const { tickets } = await read<{ tickets: { title: string }[] }>(
    request,
    `/v1/projects/${slug}/tickets`,
  );
  expect(tickets.map((t) => t.title)).toEqual(["Move the parser"]);

  // The history is there again on the way back.
  await open(page, chatPath(slug));
  await expect(log(page).locator("article")).toHaveCount(3);
});

test("an agent that asks leads to its terminal, and the breadcrumb back to the chat", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const id = await openChat(request, slug, "Look around");
  await agent(request, id, "ask");
  await signIn(page);
  await open(page, `/?project=${slug}`);
  // Its inbox item opens the chat.
  await page
    .locator(".inbox-item")
    .filter({ hasText: `${slug} chat` })
    .getByRole("link", { name: "Open", exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`/chat\\?id=${id}$`));
  await expect(status(page)).toContainText("asks something in its terminal");
  await expect(crumb(page).locator('[aria-current="page"]')).toHaveText("Look around");
  await status(page).getByRole("link", { name: "Go to agent" }).click();
  await expect(page.getByTestId("agent")).toBeVisible();
  await crumbLink(page, "Look around").click();
  await expect(page).toHaveURL(new RegExp(`/chat\\?id=${id}$`));
  await expect(title(page)).toHaveText("Look around");
  await expectNoSidewaysScroll(page);
});

test("Rename, End chat and Delete, each asking first where it must, and Reopen", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const id = await openChat(request, slug, "First words");
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug, id));

  await button(page, "Rename").click();
  const field = page.getByRole("textbox", { name: "Chat title" });
  await field.fill("x".repeat(61));
  await expect(button(page, "Save")).toBeDisabled();
  await field.fill("Plans");
  await field.press("Enter");
  await expect(title(page)).toHaveText("Plans");
  await expect(crumb(page).locator('[aria-current="page"]')).toHaveText("Plans");

  await button(page, "End chat…").click();
  const question = page.getByRole("alertdialog", { name: "End chat" });
  await expect(question).toContainText("“Plans”");
  // Enter keeps it.
  await expect(question.getByRole("button", { name: "Keep it open" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(question).toBeHidden();
  expect(await isOpen(request, slug, id)).toBe(true);
  await button(page, "End chat…").click();
  await question.getByRole("button", { name: "End chat" }).click();
  await expect(status(page)).toHaveText("You ended this chat.");
  await expect(input(page)).toBeHidden();

  await button(page, "Reopen").click();
  await expect(input(page)).toBeVisible();
  expect(await isOpen(request, slug, id)).toBe(true);

  await button(page, "Delete…").click();
  const last = page.getByRole("alertdialog", { name: "Delete chat" });
  await expect(last).toContainText("its agent is ended first");
  await last.getByRole("button", { name: "Delete chat" }).click();
  await expect(page.getByTestId("chat-outcome")).toContainText("Deleted “Plans”");
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/chat$`));
  await expect(page.getByTestId("chat-none")).toBeVisible();
});

test("New chat offers to go to the open chat, or to end it first", async ({ page, request }) => {
  const slug = await createProject(request);
  const old = await endedChat(request, slug, "Old talk");
  const now = await openChat(request, slug, "Open talk");
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug, old));
  await expect(title(page)).toHaveText("Old talk");

  await button(page, "New chat").click();
  await expect(page.getByRole("alertdialog")).toContainText("“Open talk” is open");
  await button(page, "Go to it").click();
  await expect(title(page)).toHaveText("Open talk");
  expect(await isOpen(request, slug, now)).toBe(true);

  await button(page, "New chat").click();
  await button(page, "End it and start a new one").click();
  await expect(title(page)).toHaveText("New chat");
  await expect(page.getByRole("list", { name: "Chats" }).getByRole("link")).toHaveCount(3);
  expect(await isOpen(request, slug, now)).toBe(false);
});

test("New chat waits for the chats, so that it asks about the open one", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  await openChat(request, slug, "Open talk");
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/v1/projects/${slug}/chats`, async (route) => {
    await held;
    await route.continue();
  });
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await expect(button(page, "New chat")).toBeDisabled();
  release();
  await button(page, "New chat").click();
  await expect(page.getByRole("alertdialog")).toContainText("“Open talk” is open");
});

test("a new chat refused once the open one was ended says both", async ({ page, request }) => {
  const slug = await createProject(request);
  const now = await openChat(request, slug, "Open talk");
  await page.route(`**/v1/projects/${slug}/chats`, (route) =>
    route.request().method() === "GET"
      ? route.continue()
      : route.fulfill({
          status: 409,
          json: { error: { code: "at_capacity", message: "no node has room" } },
        }),
  );
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await button(page, "New chat").click();
  await button(page, "End it and start a new one").click();
  await expect(page.getByTestId("chat-outcome")).toHaveText(
    "Ended “Open talk”. Couldn't open a chat: No node has room.",
  );
  await expect(status(page)).toHaveText("You ended this chat.");
  expect(await isOpen(request, slug, now)).toBe(false);
});

test("a question is taken back once its chat isn't what it asked about", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const old = await endedChat(request, slug, "Old talk");
  const now = await openChat(request, slug, "Open talk");
  const deleted: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "DELETE") deleted.push(sent.url());
  });
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug, now));
  const question = page.getByRole("alertdialog");

  // Another chat is shown.
  await button(page, "Delete…").click();
  await expect(question).toContainText("“Open talk”");
  await inList(page, "Old talk").click();
  await expect(title(page)).toHaveText("Old talk");
  await expect(question).toBeHidden();
  await inList(page, "Open talk").click();
  await expect(title(page)).toHaveText("Open talk");
  await expect(question).toBeHidden();

  // The chat ended elsewhere meanwhile.
  await button(page, "End chat…").click();
  await expect(question).toBeVisible();
  await end(request, now);
  await expect(status(page)).toHaveText("You ended this chat.");
  await expect(question).toBeHidden();
  expect(deleted).toEqual([]);
  expect(await isOpen(request, slug, old)).toBe(false);
});

test("an answer that comes late stays with its own chat and project", async ({ page, request }) => {
  const slug = await createProject(request);
  const other = await createProject(request);
  const old = await endedChat(request, slug, "Old talk");
  const now = await openChat(request, slug, "Open talk");
  await openChat(request, other, "Other talk");
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug, now));
  await expect(log(page)).toContainText("Open talk");

  // A message refused once the person is at another chat: neither its line nor its text goes there.
  let refuse = () => {};
  const held = new Promise<void>((resolve) => {
    refuse = resolve;
  });
  await page.route(`**/v1/chats/${now}/messages`, async (route) => {
    await held;
    await route.fulfill({
      status: 409,
      json: { error: { code: "chat_ended", message: "the chat has ended" } },
    });
  });
  await input(page).fill("For the open chat");
  await button(page, "Send").click();
  await inList(page, "Old talk").click();
  await expect(title(page)).toHaveText("Old talk");
  const refused = page.waitForResponse(`**/v1/chats/${now}/messages`);
  refuse();
  await refused;
  await expect(log(page)).toContainText("Old talk");
  await expect(page.getByTestId("chat-outcome")).toBeHidden();
  await inList(page, "Open talk").click();
  await expect(page.getByTestId("chat-outcome")).toContainText("Not sent");
  await expect(input(page)).toHaveValue("For the open chat");
  await input(page).fill("");

  // A chat's messages read while the person goes to another one.
  let answer = () => {};
  const slow = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route(`**/v1/chats/${old}`, async (route) => {
    await slow;
    await route.continue();
  });
  await inList(page, "Old talk").click();
  await expect(title(page)).toHaveText("Old talk");
  await open(page, chatPath(slug, old));
  await inList(page, "Open talk").click();
  await expect(title(page)).toHaveText("Open talk");
  answer();
  await expect(log(page)).toContainText("Open talk");
  await expect(log(page)).not.toContainText("Old talk");

  // A new chat that opens once the person is in another project doesn't take them back.
  await end(request, now);
  let opened = () => {};
  const start = new Promise<void>((resolve) => {
    opened = resolve;
  });
  await page.route(`**/v1/projects/${slug}/chats`, async (route) => {
    if (route.request().method() === "POST") await start;
    await route.continue();
  });
  await expect(status(page)).toHaveText("You ended this chat.");
  await button(page, "New chat").click();
  await expect(button(page, "Opening…")).toBeVisible();
  await crumbLink(page, slug).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`));
  await page.getByRole("button", { name: "Switch project" }).click();
  const switcher = page.getByTestId("project-switcher");
  await switcher.getByRole("searchbox").fill(other);
  await switcher.getByRole("link", { name: other, exact: true }).click();
  await page.getByRole("link", { name: "Chat", exact: true }).click();
  await expect(title(page)).toHaveText("Other talk");
  const late = page.waitForResponse(
    (r) => r.url().endsWith(`/projects/${slug}/chats`) && r.request().method() === "POST",
  );
  opened();
  expect((await late).status()).toBe(201);
  await expect(title(page)).toHaveText("Other talk");
  await expect(page).toHaveURL(new RegExp(`/projects/${other}/chat$`));
});

test("leaving with a message not sent asks first; another chat of the project keeps it", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  await endedChat(request, slug, "Old talk");
  await openChat(request, slug, "Open talk");
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await input(page).fill("Half a thought");
  await inList(page, "Old talk").click();
  await expect(title(page)).toHaveText("Old talk");
  await inList(page, "Open talk").click();
  await expect(input(page)).toHaveValue("Half a thought");

  await page.getByRole("link", { name: "Settings", exact: true }).click();
  const asks = page.getByRole("alertdialog", { name: "Unsaved edits" });
  await asks.getByRole("button", { name: "Stay" }).click();
  await expect(input(page)).toHaveValue("Half a thought");
  // ⌘Enter sends.
  await input(page).press("ControlOrMeta+Enter");
  await expect(input(page)).toHaveValue("");
  await expect(log(page)).toContainText("Half a thought");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
});

test("text whose Send is out isn't unsent, until that Send fails", async ({ page, request }) => {
  const slug = await createProject(request);
  const id = await openChat(request, slug, "Open talk");
  let refuse = () => {};
  const held = new Promise<void>((resolve) => {
    refuse = resolve;
  });
  await page.route(`**/v1/chats/${id}/messages`, async (route) => {
    await held;
    await route.fulfill({ status: 503, json: { error: { code: "busy", message: "try again" } } });
  });
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  const settings = page.getByRole("link", { name: "Settings", exact: true });
  const asks = page.getByRole("alertdialog", { name: "Unsaved edits" });

  await input(page).fill("On its way");
  await button(page, "Send").click();
  await expect(button(page, "Sending…")).toBeVisible();
  // What is typed after it is unsent.
  await input(page).fill("On its way, and more");
  await settings.click();
  await asks.getByRole("button", { name: "Stay" }).click();
  await input(page).fill("On its way");
  refuse();
  await expect(page.getByTestId("chat-outcome")).toContainText("Not sent");
  await settings.click();
  await asks.getByRole("button", { name: "Stay" }).click();
  await expect(input(page)).toHaveValue("On its way");

  // Leaving while it is out doesn't ask.
  await page.unroute(`**/v1/chats/${id}/messages`);
  await page.route(`**/v1/chats/${id}/messages`, () => {});
  await button(page, "Send").click();
  await expect(button(page, "Sending…")).toBeVisible();
  await settings.click();
  await expect(page).toHaveURL(/\/settings$/);
});

test("the messages follow new ones, also in a box that shrinks, until scrolled up", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const id = await openChat(request, slug, "Tell me a lot");
  await agent(request, id, "rest");
  const long = Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n\n");
  await agent(request, id, "reply", { text: `${long}\n\nThe end` });
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await expect(log(page).getByText("The end")).toBeInViewport();
  await button(page, "End chat…").click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await expect(log(page).getByText("The end")).toBeInViewport();
  await button(page, "Keep it open").click();

  await log(page).evaluate((box: HTMLElement) => {
    box.scrollTop = 0;
  });
  await expect(log(page).getByText("Line 0", { exact: true })).toBeInViewport();
  await agent(request, id, "reply", { text: "One more" });
  await expect(log(page)).toContainText("One more");
  await expect(log(page).getByText("Line 0", { exact: true })).toBeInViewport();
});

test("waits, refusals and an unreadable chat say so", async ({ page, request }) => {
  const slug = await createProject(request);
  const at = "2026-12-01T10:00:00.000Z";
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  const run = { id: "r_1", node: "self", terminal: "self/t1", started_at: at, ended_at: at };
  const chat = {
    id: "c_000000000001",
    title: "Plans",
    project: slug,
    created: at,
    updated: at,
    open: true,
    agent: null,
    runs: [{ ...run, state: "stopped" }],
    last_seq: 1,
    queued: [1],
    handoff_wait: { until },
  };
  let shown: Record<string, unknown> = chat;
  await page.route(`**/v1/projects/${slug}/chats`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { chats: [shown] } })
      : route.fulfill({
          status: 409,
          json: {
            error: { code: "accounts_exhausted", message: "no account", details: { until } },
          },
        }),
  );
  const message = { seq: 1, at, from: "person", text: "Hello?", run: null, queued: true };
  await page.route(`**/v1/chats/${chat.id}*`, (route) =>
    route.fulfill({ json: { chat: shown, messages: [message] } }),
  );
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await expect(status(page)).toContainText(/Waiting for an account until .*\d\d:\d\d\./);
  await expect(log(page)).toContainText("Waiting for the agent");

  const { handoff_wait: _, ...rest } = chat;
  const failed = { ...run, state: "failed", error: "no such command" };
  shown = { ...rest, open: false, runs: [failed] };
  await open(page, chatPath(slug));
  await expect(status(page)).toHaveText("The agent failed: no such command.");
  await button(page, "New chat").click();
  await expect(page.getByTestId("chat-outcome")).toContainText(
    "Couldn't open a chat: no account of the pool is free until",
  );

  // An invalid file: what is wrong, and End chat as the only way on.
  shown = { ...rest, agent: "resting", problem: `${slug}/${chat.id}.json: not JSON` };
  await open(page, chatPath(slug));
  await expect(status(page)).toContainText("not JSON. Its messages can't be shown.");
  await expect(button(page, "End chat…")).toBeVisible();
  for (const name of ["Delete…", "Rename", "Send"]) await expect(button(page, name)).toBeHidden();
  await expectNoSidewaysScroll(page);
});

test("a refused first message stays typed, and ending a named chat lets it through", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const other = await createProject(request);
  const idle = await endedChat(request, other, "Third talk");
  const busy = await openChat(request, other, "Other talk");
  const chats = [
    { id: busy, title: "Other talk", project: other },
    { id: idle, title: "Third talk", project: other },
  ];
  await page.route(`**/v1/projects/${slug}/chats`, async (route) => {
    const refuse = route.request().method() === "POST" && (await isOpen(request, other, busy));
    if (!refuse) return route.continue();
    const error = { code: "at_capacity", message: "full", details: { node: "gpu-box", chats } };
    await route.fulfill({ status: 409, json: { error } });
  });
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await expect(button(page, "Send")).toBeDisabled();
  await input(page).fill("What is going on?");
  await button(page, "Send").click();
  const outcome = page.getByTestId("chat-outcome");
  await expect(outcome).toContainText("gpu-box has as many open chats as it may: “Other talk” in");
  await expect(input(page)).toHaveValue("What is going on?");
  await expect(page.getByRole("alertdialog")).toContainText("End one of them and start yours?");
  await expect(button(page, `End “Third talk” (${other})`)).toBeVisible();
  await expectNoSidewaysScroll(page);
  // The refusal stands right above the input.
  const [above, field] = [await outcome.boundingBox(), await input(page).boundingBox()];
  expect(above && field && above.y < field.y).toBe(true);

  // Keeping them leaves both.
  await button(page, "Not now").click();
  await expect(outcome).toBeVisible();
  await button(page, "Send").click();
  await button(page, `End “Other talk” (${other})`).click();
  await expect(title(page)).toHaveText("What is going on?");
  await expect(log(page)).toContainText("What is going on?");
  await expect(input(page)).toHaveValue("");
  expect(await isOpen(request, other, busy)).toBe(false);
});

test("a chat that starts shows at once, with each step it waits for", async ({ page, request }) => {
  const slug = await createProject(request);
  const old = await endedChat(request, slug, "Old talk");
  let opened = () => {};
  const held = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const step = { now: "clone" as string | undefined, failed: false };
  // The engine has the chat already while its answer is held back.
  await page.route(`**/v1/projects/${slug}/chats`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.route(/\/v1\/chats\/c_[0-9a-f]+(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as { chat: Record<string, unknown> & { runs: object[] } };
    if (json.chat.id !== old && json.chat.open) {
      if (step.now !== undefined) json.chat.step = step.now;
      if (step.failed) {
        json.chat.open = false;
        json.chat.runs = [{ ...json.chat.runs[0], state: "failed", error: "no such repository" }];
      }
    }
    await route.fulfill({ response, json });
  });
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug, old));
  await button(page, "New chat").click();
  await expect(title(page)).toHaveText("New chat");
  await expect(status(page)).toHaveText("Cloning the project on self…");
  await input(page).fill("And then?");

  const { chats } = await read<{ chats: { id: string; open: boolean }[] }>(
    request,
    `/v1/projects/${slug}/chats`,
  );
  const id = chats.find((c) => c.open)?.id as string;
  step.now = "agent";
  await agent(request, id, "work");
  await expect(status(page)).toHaveText("Starting the agent on self…");
  await agent(request, id, "ask");
  await expect(status(page)).toContainText("The agent asks something in its terminal.");
  // The start fails: why, and what was typed isn't lost.
  step.failed = true;
  opened();
  await expect(status(page)).toHaveText("The agent failed: no such repository.");
  await expect(page.getByTestId("chat")).toContainText("What you typed isn't lost");
  step.failed = false;
  step.now = undefined;
  await agent(request, id, "work");
  await expect(input(page)).toHaveValue("And then?");
});

/** New chat of a project reaches the engine at `reach`, and its answer the page at `answer`. */
async function heldStart(page: Page, slug: string) {
  let reach = () => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let give = () => {};
  const given = new Promise<void>((resolve) => {
    give = resolve;
  });
  await page.route(`**/v1/projects/${slug}/chats`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await reached;
    const response = await route.fetch();
    await given;
    await route.fulfill({ response });
  });
  const answer = async () => {
    give();
    // New chat can be pressed again once the page is done with the answer.
    await expect(button(page, "New chat")).toBeEnabled();
  };
  return { reach, answer };
}

test("a chat that starts is gone to once: back at the old one, the person stays there", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const old = await endedChat(request, slug, "Old talk");
  const start = await heldStart(page, slug);
  await signIn(page);
  await quietInbox(page);
  // Without `?id=` too: the address of the open chat would be the new one's by now.
  await open(page, chatPath(slug));
  await expect(title(page)).toHaveText("Old talk");
  await button(page, "New chat").click();
  start.reach();
  await expect(title(page)).toHaveText("New chat");

  const staysAtOld = async () => {
    await expect(page).toHaveURL(new RegExp(`id=${old}$`));
    await expect(log(page)).toContainText("Old talk");
    // A change of the list, which the page has taken in once the title shows.
    const renamed = `Renamed ${Math.random()}`;
    const { chats } = await read<{ chats: { id: string; open: boolean }[] }>(
      request,
      `/v1/projects/${slug}/chats`,
    );
    const id = chats.find((c) => c.open)?.id;
    await request.patch(`/v1/chats/${id}`, { headers: AUTH, data: { title: renamed } });
    await expect(inList(page, renamed)).toBeVisible();
    await expect(title(page)).toHaveText("Old talk");
  };
  await page.goBack();
  await staysAtOld();
  await page.goForward();
  await expect(title(page)).not.toHaveText("Old talk");
  await inList(page, "Old talk").click();
  await staysAtOld();
  await start.answer();
  await staysAtOld();
});

test("whoever went elsewhere and came back isn't moved, by the list or by the answer", async ({
  page,
  request,
}) => {
  await signIn(page);
  await quietInbox(page);
  for (const early of [true, false]) {
    const slug = await createProject(request);
    await endedChat(request, slug, "Older talk");
    const old = await endedChat(request, slug, "Recent talk");
    const start = await heldStart(page, slug);
    await open(page, chatPath(slug));
    await expect(title(page)).toHaveText("Recent talk");
    await button(page, "New chat").click();
    await inList(page, "Older talk").click();
    await expect(title(page)).toHaveText("Older talk");
    await page.goBack();
    await expect(title(page)).toHaveText("Recent talk");
    start.reach();
    if (early) await expect(inList(page, "New chat")).toBeVisible();
    await start.answer();
    await expect(inList(page, "New chat")).toBeVisible();
    await expect(title(page)).toHaveText("Recent talk");
    await expect(page).toHaveURL(new RegExp(`id=${old}$`));
  }
});

test("a refused New chat doesn't go to a chat that opens after it", async ({ page, request }) => {
  const slug = await createProject(request);
  await endedChat(request, slug, "Old talk");
  const error = { code: "node_unavailable", message: "gpu-box can't be reached" };
  await page.route(`**/v1/projects/${slug}/chats`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { error } })
      : route.fallback(),
  );
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await button(page, "New chat").click();
  await expect(page.getByTestId("chat-outcome")).toContainText("can't be reached");
  await openChat(request, slug, "Their talk");
  await expect(inList(page, "Their talk")).toBeVisible();
  await expect(title(page)).toHaveText("Old talk");
});

test("a named chat of another project that can't be ended says so, and the message stays", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  const other = await createProject(request);
  const busy = await openChat(request, other, "Other talk");
  const chats = [{ id: busy, title: "Other talk", project: other }];
  const refuse = (code: string, message: string, details = {}) => ({
    status: 409,
    json: { error: { code, message, details } },
  });
  await page.route(`**/v1/projects/${slug}/chats`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill(refuse("at_capacity", "full", { node: "gpu-box", chats }))
      : route.fallback(),
  );
  await page.route(`**/v1/chats/${busy}/end`, (route) =>
    route.fulfill(refuse("node_unavailable", "gpu-box can't be reached")),
  );
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await input(page).fill("What is going on?");
  await button(page, "Send").click();
  await button(page, `End “Other talk” (${other})`).click();
  await expect(page.getByTestId("chat-outcome")).toHaveText(
    /^Couldn't end “Other talk”: gpu-box can't be reached\.$/i,
  );
  await expect(input(page)).toHaveValue("What is going on?");
  await expectNoSidewaysScroll(page);
});

test("what is typed after Send goes along to the first chat, and typing goes on in it", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let reach = () => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let start = () => {};
  const starts = new Promise<void>((resolve) => {
    start = resolve;
  });
  await page.route(`**/v1/projects/${slug}/chats`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    reach();
    await starts;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await input(page).fill("Hi");
  await button(page, "Send").click();
  await reached;
  await input(page).focus();
  await page.keyboard.press("End");
  await page.keyboard.type(" and");
  await expect(input(page)).toHaveValue("Hi and");
  // The chat shows while the answer is still out.
  start();
  await expect(title(page)).toHaveText("Hi");
  await expect(input(page)).toHaveValue(" and");
  await expect(input(page)).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(" then?");
  const answered = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith(`/projects/${slug}/chats`),
  );
  answer();
  await answered;
  await expect(button(page, "New chat")).toBeEnabled();
  await expect(input(page)).toHaveValue(" and then?");
  await button(page, "Send").click();
  await expect(log(page)).toContainText("and then?");
  await expect(input(page)).toHaveValue("");
});

test("a first message refused as another chat opened meanwhile is in that one's input", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  await page.route(`**/v1/projects/${slug}/chats`, async (route) => {
    if (route.request().method() === "POST") await openChat(request, slug, "Their talk");
    return route.fallback();
  });
  await signIn(page);
  await quietInbox(page);
  await open(page, chatPath(slug));
  await input(page).fill("What is going on?");
  await button(page, "Send").click();
  await expect(title(page)).toHaveText("Their talk");
  await expect(page.getByTestId("chat-outcome")).toContainText("has an open chat already");
  await expect(input(page)).toHaveValue("What is going on?");
});
