/**
 * The account pool on the web (§3.1, §3.4, §7.11): the Accounts row above
 * the pulse, what an `accounts_exhausted` item lists, a run's account,
 * model, tier and hand-offs on the Runs tab, and the Settings page's
 * Accounts section with its marks and Clear.
 *
 * Every test shares one engine and one `config.toml`, and a pool there would
 * change every other test's runs, so the accounts, the settings and the runs
 * that show them come from `page.route`. No real account is used.
 */
import { expect, type Page, test } from "@playwright/test";
import {
  createProject,
  createTicket,
  expectNoSidewaysScroll,
  open,
  quietInbox,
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
  await waiting.locator("button.danger").click();
  await expect.poll(() => cancelled).toEqual(["/v1/runs/r_9/cancel"]);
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
  await expect(page.getByTestId("no-pool")).toBeVisible();
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByLabel(/account.*name|name.*account/i).fill("company");
  await page.keyboard.press("Enter");
  // The new account, the order that lists it, and a model per tier for its provider.
  await expect(page.getByTestId("field-pool.order").locator("textarea")).toHaveValue("company");
  await expect(page.getByTestId("field-tiers.strong.anthropic.model")).toBeVisible();
});
