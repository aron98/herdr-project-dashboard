/**
 * The account pool on the web (§3.1, §3.4, §7.11): the Accounts row above
 * the pulse, what an `accounts_exhausted` item lists, a run's account,
 * model, tier and hand-offs on the Runs tab, and the Settings page's
 * Accounts section with its marks and Clear.
 *
 * Every test shares one engine and one `config.toml`, and a pool there would
 * change every other test's runs, so the accounts, the settings and the runs
 * that show them come from `page.route`; the tests that write the pool start
 * an engine of their own (`poolTest`). No real account is used.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import {
  createEditor,
  removeAccount,
  SETTINGS_PATH,
  writeBody,
} from "../../../mods/board-settings/settings.js";
import { E2E_PORT, SERVER_PORTS } from "./fixture.ts";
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

/** An hour from now: today, or tomorrow when the test runs late. */
const UNTIL = new Date(Date.now() + 60 * 60_000).toISOString();

const account = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  provider: "anthropic",
  kind: "subscription",
  harness: "claude",
  family: "anthropic",
  models: null,
  limits: ["5h"],
  use_extra_usage: false,
  mark: null,
  running: [],
  ...extra,
});
const MARK = { until: UNTIL, reason: "session", run: "r_1", at: "2026-12-01T08:00:00.000Z" };

/** Answers `/v1/accounts` with a pool whose `company` account is marked until it is cleared. */
async function mockAccounts(page: Page): Promise<{ cleared: string[] }> {
  const state = { cleared: [] as string[] };
  await page.route("**/v1/accounts", (route) =>
    route.fulfill({
      json: {
        accounts: [
          account("personal", { running: ["r_2"] }),
          account("company", { mark: state.cleared.includes("company") ? null : MARK }),
        ],
        problem: null,
      },
    }),
  );
  await page.route("**/v1/accounts/*/clear", (route) => {
    state.cleared.push(new URL(route.request().url()).pathname.split("/")[3] ?? "");
    return route.fulfill({ json: { cleared: true } });
  });
  return state;
}

/** Adds a pool to what `/v1/settings` answers, and records the patches sent. */
async function mockSettings(page: Page): Promise<Record<string, unknown>[]> {
  const patches: Record<string, unknown>[] = [];
  const tier = { anthropic: { model: "claude-sonnet-5-5" } };
  const env = { CLAUDE_CONFIG_DIR: "~/.claude-company", OTHER: "1" };
  const base = { provider: "anthropic", kind: "subscription", harness: "claude" };
  const pool = {
    accounts: { company: { ...base, env }, personal: base },
    pool: { order: ["personal", "company"] },
    tiers: { light: tier, standard: tier, strong: tier },
  };
  await page.route("**/v1/settings", async (route) => {
    if (route.request().method() === "PATCH") {
      patches.push((route.request().postDataJSON() as { patch: Record<string, unknown> }).patch);
      await route.fulfill({ json: { changes: [], diff: "" } });
      return;
    }
    const response = await route.fetch();
    const answer = await response.json();
    await route.fulfill({
      response,
      json: {
        ...answer,
        settings: { ...answer.settings, ...pool },
        effective: { ...answer.effective, ...pool },
      },
    });
  });
  return patches;
}

// A mock still fetching when its test ends would fail the worker, and the tests after it.
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("Home shows the marked accounts above the pulse; the row opens the Accounts section", async ({
  page,
}) => {
  await quietInbox(page);
  await mockAccounts(page);
  await mockSettings(page);
  await signIn(page);
  const row = page.getByTestId("pulse-accounts");
  await expect(row).toContainText("⏸ company");
  await expect(row).not.toContainText("personal");
  await expectNoSidewaysScroll(page);

  await row.click();
  await expect(page).toHaveURL(/\/settings#accounts$/);
  await expect(page.getByRole("heading", { name: "Accounts", exact: true })).toBeInViewport();
});

test("without a marked account Home has no Accounts row", async ({ page }) => {
  await quietInbox(page);
  await signIn(page);
  await expect(page.getByTestId("pulse")).toBeVisible();
  await expect(page.getByTestId("pulse-accounts")).toHaveCount(0);
});

test("the accounts_exhausted item opens a waiting chat, and ends it after asking", async ({
  page,
}) => {
  const wait = { project: "dash", until: UNTIL, since: "2026-12-01T08:00:00.000Z" };
  const chat = { ...wait, ticket: null, run_kind: "chat", run: "r_5", handoff: true };
  const item = {
    id: "accounts_exhausted",
    kind: "accounts_exhausted",
    project: null,
    ticket: null,
    title: null,
    until: UNTIL,
    since: wait.since,
    rank: 1,
    waiting: [{ ...chat, title: "Plans", chat: "c_1" }],
  };
  await page.route("**/v1/inbox", (route) => route.fulfill({ json: { items: [item] } }));
  const ended: string[] = [];
  await page.route("**/v1/chats/*/end", (route) => {
    ended.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { chat: { id: "c_1" } } });
  });
  await signIn(page);
  await page.getByTestId("toasts").evaluate((stack: HTMLElement) => {
    stack.style.display = "none";
  });
  const waiting = page.getByTestId("accounts-waiting");
  await expect(waiting.getByRole("link", { name: "dash chat" })).toHaveAttribute(
    "href",
    "/projects/dash/chat?id=c_1",
  );
  await waiting.getByRole("button", { name: "End chat…" }).click();
  await expect(waiting.getByRole("alertdialog")).toContainText("“Plans”");
  expect(ended).toEqual([]);
  await waiting.getByRole("button", { name: "End chat", exact: true }).click();
  await expect(page.getByTestId("run-action-message")).toHaveText("Ended “Plans”.");
  expect(ended).toEqual(["/v1/chats/c_1/end"]);
});

test("the accounts_exhausted item lists what waits; a planning run is cancelled there", async ({
  page,
}) => {
  const wait = { project: "dash", until: UNTIL, since: "2026-12-01T08:00:00.000Z" };
  await page.route("**/v1/inbox", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: "accounts_exhausted",
            kind: "accounts_exhausted",
            project: null,
            ticket: null,
            title: null,
            reason: `2 runs wait for an account until ${UNTIL}`,
            until: UNTIL,
            since: wait.since,
            rank: 1,
            waiting: [
              {
                ...wait,
                ticket: "DASH-1",
                title: "Make it go",
                run_kind: "implement",
                run: "r_1",
                handoff: true,
              },
              { ...wait, ticket: null, title: null, run_kind: "plan", run: "r_9", handoff: true },
            ],
          },
        ],
      },
    }),
  );
  const cancelled: string[] = [];
  await page.route("**/v1/runs/*/cancel", (route) => {
    cancelled.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { run: { id: "r_9", state: "cancelled" } } });
  });
  await signIn(page);
  await page.getByTestId("toasts").evaluate((stack: HTMLElement) => {
    stack.style.display = "none";
  });
  const waiting = page.getByTestId("accounts-waiting");
  await expect(waiting).toContainText("Earliest reset:");
  await expect(waiting.locator("li")).toHaveCount(2);
  await expect(waiting).toContainText("implementation waits for a hand-off");
  await expect(waiting.getByRole("link", { name: "DASH-1" })).toHaveAttribute(
    "href",
    "/tickets/DASH-1?tab=runs",
  );
  // The reset is in local time, not as the engine's ISO time.
  await expect(page.getByTestId("inbox")).not.toContainText(UNTIL);
  await expectNoSidewaysScroll(page);

  await waiting.getByRole("button", { name: "Cancel run" }).click();
  expect(cancelled).toEqual([]);
  // A planning run has no ticket for the question to speak of.
  await expect(waiting.getByRole("alertdialog")).toContainText("the run is cancelled.");
  await expect(waiting.getByRole("alertdialog")).not.toContainText("ticket");
  await waiting.locator("button.danger").click();
  await expect.poll(() => cancelled).toEqual(["/v1/runs/r_9/cancel"]);
});

test("Home keeps the pool's item, a sign-off and a restart with sets apart", async ({ page }) => {
  const since = "2026-12-01T08:00:00.000Z";
  const ticket = { project: "dash", since, title: "Make it go" };
  const wait = { ...ticket, until: UNTIL, title: null, ticket: null, run_kind: "plan" };
  const items = [
    {
      ...ticket,
      id: "elevation:dash:DASH-1",
      kind: "elevation",
      ticket: "DASH-1",
      rank: 1,
      elevation: { sets: [], marks: [], refusal: null },
    },
    {
      id: "accounts_exhausted",
      kind: "accounts_exhausted",
      project: null,
      ticket: null,
      title: null,
      until: UNTIL,
      since,
      rank: 2,
      waiting: [{ ...wait, run: "r_9", handoff: true }],
    },
    {
      ...ticket,
      id: "agent_stopped:r_3",
      kind: "agent_stopped",
      ticket: "DASH-3",
      rank: 3,
      run: "r_3",
      run_kind: "implement",
      state_category: "active",
      restart_sets: ["mail"],
    },
  ];
  await page.route("**/v1/inbox", (route) => route.fulfill({ json: { items } }));
  const posts: string[] = [];
  await page.route("**/v1/runs/**", (route) => {
    posts.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { run: { id: "r_next", node: "self" }, previous: null } });
  });
  await signIn(page);
  await page.getByTestId("toasts").evaluate((stack: HTMLElement) => {
    stack.style.display = "none";
  });
  const lines = page.getByTestId("inbox").locator(":scope > li");
  await expect(lines).toHaveCount(3);
  await expect(page.getByTestId("elevation")).toHaveCount(1);
  await expect(lines.nth(0).getByTestId("elevation")).toBeVisible();
  await expect(lines.nth(1).getByTestId("accounts-waiting")).toContainText("Earliest reset:");
  await expectNoSidewaysScroll(page);

  await lines.nth(2).getByRole("button", { name: "Restart" }).click();
  const question = page.getByRole("alertdialog");
  await expect(question).toHaveCount(1);
  await expect(question).toContainText("This approves mail again for the new run.");
  expect(posts).toEqual([]);
  await question.getByRole("button", { name: "Restart" }).click();
  await expect.poll(() => posts).toEqual(["/v1/runs/r_3/restart"]);
});

test("the Runs tab shows each run's account, model, tier and hand-offs", async ({
  page,
  request,
}) => {
  await quietInbox(page);
  await signIn(page);
  const project = await createProject(request);
  const key = await createTicket(request, project, { title: "Make it go" });
  await seed(request, "run", { project, key, state: "stopped" });
  await page.route(`**/v1/tickets/${key}/runs`, async (route) => {
    const response = await route.fetch();
    const [run] = ((await response.json()) as { runs: Record<string, unknown>[] }).runs;
    const runs = [
      {
        ...run,
        account: "company",
        model: "claude-opus-5-5",
        effort: "high",
        tier: "strong",
        handed_off_to: "r_next",
        // Its permission sets (§7.12) stand next to its account.
        permissions: {
          sets: ["mail"],
          pre_approved: [],
          enforced: true,
          elevation: { sets: ["mail"], how: "approval" },
        },
      },
      { ...run, id: "r_next", account: "personal", handed_off_from: run?.id },
      { ...run, id: "r_review", kind: "review", handoff_wait: { until: UNTIL } },
    ];
    await route.fulfill({ response, json: { runs } });
  });
  await open(page, `/tickets/${key}?tab=runs`);
  await expect(page.getByTestId("run-account")).toHaveText([
    "personal",
    "company · claude-opus-5-5, high effort · tier strong",
  ]);
  await expect(page.getByTestId("run-handoff")).toHaveText([
    /^waiting for an account until /,
    /^handed off from company/,
    "handed off to personal (run r_next)",
  ]);
  const both = page.locator(".runs li", { hasText: "tier strong" });
  await expect(both.locator(".run-sets")).toHaveText("sets: mail (approved by you)");
  // A review run whose hand-off waits can be cancelled here only (§3.1).
  const review = page.locator(".runs li", { hasText: "waiting for an account" });
  await expect(review.locator(".run-actions button")).toHaveText(["Cancel run"]);
  await expectNoSidewaysScroll(page);
});

test("the Accounts section: the pool in order, a mark with Clear, and its settings", async ({
  page,
}) => {
  await quietInbox(page);
  const { cleared } = await mockAccounts(page);
  const patches = await mockSettings(page);
  await signIn(page);
  await open(page, "/settings#accounts");
  const list = page.getByTestId("account-list");
  await expect(list.locator("li strong")).toHaveText(["personal", "company"]);
  await expect(page.getByTestId("account-personal")).toContainText("1 run");
  await expect(page.getByTestId("account-personal")).toContainText("available");
  const company = page.getByTestId("account-company");
  await expect(company).toContainText("session limit, seen by run r_1");
  await company.getByRole("button", { name: "Clear company" }).click();
  await expect(company).toContainText("available");
  expect(cleared).toEqual(["company"]);

  // Env is NAME=value lines; the patch names the variable taken out.
  const env = page.getByTestId("field-accounts.company.env").locator("textarea");
  // The innermost fold: the account's own, in the section's.
  const fold = page.locator("details", { has: env }).last();
  await fold.locator("summary").first().click();
  await expect(env).toHaveValue("CLAUDE_CONFIG_DIR=~/.claude-company\nOTHER=1");
  await env.fill("CLAUDE_CONFIG_DIR=~/.claude-company");
  await env.blur();
  const order = page.getByTestId("field-pool.order").locator("textarea");
  await expect(order).toHaveValue("personal\ncompany");
  await expect(page.getByTestId("field-tiers.light.anthropic.model")).toBeVisible();
  await expectNoSidewaysScroll(page);
  await page.getByRole("button", { name: "Review and save" }).click();
  await expect.poll(() => patches[0]).toEqual({ accounts: { company: { env: { OTHER: null } } } });
});

test("without a pool the section says so and offers Add account", async ({ page }) => {
  await quietInbox(page);
  await signIn(page);
  await open(page, "/settings#accounts");
  await expect(page.getByTestId("guide-accounts")).toContainText(
    "No accounts: every agent uses the login of its worker.",
  );
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByLabel(/account.*name|name.*account/i).fill("company");
  await page.keyboard.press("Enter");
  // The new account, the order that lists it, and a model per tier for its provider.
  await expect(page.getByTestId("field-pool.order").locator("textarea")).toHaveValue("company");
  await expect(page.getByTestId("field-tiers.strong.anthropic.model")).toBeVisible();
});

/** A test with an engine, and so a `config.toml`, of its own; the page and `request` go to it. */
const poolTest = test.extend<{ engineUrl: string }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures used from the pattern.
  engineUrl: async ({}, use, info) => {
    // Each worker has its own ports (`serve.ts`), clear of the shared engine's.
    const port = E2E_PORT + 10 + SERVER_PORTS * info.parallelIndex;
    const url = `http://127.0.0.1:${port}`;
    const engine = spawn("bun", [fileURLToPath(new URL("serve.ts", import.meta.url)), `${port}`], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    const exited = once(engine, "exit");
    try {
      await expect
        .poll(
          async () => {
            if (engine.exitCode !== null) throw new Error("the test's engine didn't start");
            return fetch(url).then(
              (response) => response.ok,
              () => false,
            );
          },
          { timeout: 20_000 },
        )
        .toBe(true);
      await use(url);
    } finally {
      engine.kill("SIGTERM");
      await exited;
    }
  },
  baseURL: ({ engineUrl }, use) => use(engineUrl),
});

interface GlobalView {
  file: string;
  version: string | null;
  settings: Record<string, unknown>;
}

const ACCOUNT = { provider: "anthropic", kind: "subscription", harness: "claude" };
const TIER = { anthropic: { model: "claude-sonnet-5-5" } };

const globalView = (request: APIRequestContext) => read<GlobalView>(request, SETTINGS_PATH);

/** The engine's `config.toml`, as it is on disk. */
async function configToml(request: APIRequestContext): Promise<string> {
  return readFile((await globalView(request)).file, "utf8");
}

async function patchSettings(request: APIRequestContext, body: object): Promise<void> {
  const response = await request.patch(SETTINGS_PATH, { headers: AUTH, data: body });
  expect(response.status(), await response.text()).toBe(200);
}

/** Writes a pool of these accounts, in this order. */
async function writePool(request: APIRequestContext, names: string[]): Promise<void> {
  const { version } = await globalView(request);
  const patch = {
    accounts: Object.fromEntries(names.map((name) => [name, ACCOUNT])),
    pool: { order: names },
    tiers: { light: TIER, standard: TIER, strong: TIER },
  };
  await patchSettings(request, { patch, version });
}

async function openAccounts(page: Page): Promise<void> {
  await quietInbox(page);
  await signIn(page);
  await open(page, "/settings#accounts");
  await expect(page.getByRole("button", { name: "Add account" })).toBeVisible();
}

const orderField = (page: Page): Locator =>
  page.getByTestId("field-pool.order").locator("textarea");

async function addAccount(page: Page, name: string): Promise<void> {
  await page.getByLabel("New account's name").fill(name);
  await page.getByRole("button", { name: "Add account" }).click();
  await expect(page.getByTestId(`accounts-${name}`)).toBeVisible();
}

async function remove(page: Page, name: string): Promise<void> {
  const item = page.getByTestId(`accounts-${name}`);
  const button = item.getByRole("button", { name: `Remove account ${name}` });
  if (!(await button.isVisible())) await item.locator("summary").first().click();
  await button.click();
  await expect(item).toContainText("removed on save");
}

async function reviewAndSave(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Review and save" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("saved")).toBeVisible();
}

poolTest("an added account is saved last in [pool] order", async ({ page, request }) => {
  await openAccounts(page);
  await addAccount(page, "personal");
  for (const tier of ["light", "standard", "strong"]) {
    const model = page.getByTestId(`field-tiers.${tier}.anthropic.model`).locator("input");
    await model.fill("claude-sonnet-5-5");
  }
  await reviewAndSave(page);
  expect(await configToml(request)).toMatch(/^order = \[ ?"personal" ?\]$/m);

  await addAccount(page, "company");
  await reviewAndSave(page);
  expect(await configToml(request)).toMatch(/^order = \[ ?"personal", "company" ?\]$/m);
  const { settings } = await globalView(request);
  expect(settings.accounts).toEqual({ personal: ACCOUNT, company: ACCOUNT });
  await expect(page.getByTestId("account-list").locator("li strong")).toHaveText([
    "personal",
    "company",
  ]);
});

poolTest(
  "a removed account leaves [pool] order; Keep it puts it back in its place",
  async ({ page, request }) => {
    await writePool(request, ["personal", "company", "api"]);
    await openAccounts(page);
    await remove(page, "company");
    await expect(orderField(page)).toHaveValue("personal\napi");
    await page.getByTestId("accounts-company").getByRole("button", { name: "Keep it" }).click();
    await expect(orderField(page)).toHaveValue("personal\ncompany\napi");
    // As it was: nothing to save.
    await expect(page.getByTestId("save-bar")).toHaveCount(0);

    // One kept while another goes: the file has the kept one in its place.
    await remove(page, "personal");
    await remove(page, "company");
    await page.getByTestId("accounts-company").getByRole("button", { name: "Keep it" }).click();
    await reviewAndSave(page);
    expect(await configToml(request)).toMatch(/^order = \[ ?"company", "api" ?\]$/m);
    let { settings } = await globalView(request);
    expect(settings.accounts).toEqual({ company: ACCOUNT, api: ACCOUNT });

    await remove(page, "company");
    await reviewAndSave(page);
    expect(await configToml(request)).toMatch(/^order = \[ ?"api" ?\]$/m);
    ({ settings } = await globalView(request));
    expect(settings.accounts).toEqual({ api: ACCOUNT });
  },
);

poolTest(
  "removing the last account leaves the config.toml the settings mod leaves",
  async ({ page, request }) => {
    await writePool(request, ["company"]);
    const { file } = await globalView(request);
    const withPool = await configToml(request);
    expect(withPool).toContain("[pool]");
    const editor = removeAccount(createEditor("global", await globalView(request)), "company");
    await patchSettings(request, writeBody(editor));
    const byMod = await configToml(request);
    expect(byMod).not.toContain("[pool]");

    // The same file again, as edited by hand: the engine follows it.
    await writeFile(file, withPool);
    await expect
      .poll(async () => (await globalView(request)).settings.pool)
      .toEqual({ order: ["company"] });
    await openAccounts(page);
    await remove(page, "company");
    await reviewAndSave(page);
    expect(await configToml(request)).toBe(byMod);
    const { settings } = await globalView(request);
    expect(settings.accounts ?? {}).toEqual({});
    expect(settings.pool).toBeUndefined();
    await expect(page.getByTestId("guide-accounts")).toContainText(
      "No accounts: every agent uses the login of its worker.",
    );
  },
);
