/**
 * Pausing and deleting projects on the web (§3.4, §7.1): a project from its
 * board and its settings against the engine, and everything from Home, whose
 * answers are canned since every other test shares the engine.
 */
import { expect, test } from "@playwright/test";
import {
  AUTH,
  createProject,
  createTicket,
  expectNoSidewaysScroll,
  open,
  quietInbox,
  signIn,
} from "./support.ts";

test("a project is paused from its board and resumed from its settings", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  await createTicket(request, slug, { title: "Wait" });
  await quietInbox(page);
  await signIn(page);
  await open(page, `/projects/${slug}`);
  const control = page.getByTestId("pause-project");
  await control.getByRole("button", { name: "Pause project" }).click();
  // Nothing changes until an answer; Escape is the one that keeps it as it is.
  await expect(control.getByRole("button", { name: "Don't pause" })).toBeFocused();
  await page.keyboard.press("Escape");
  await control.getByRole("button", { name: "Pause project" }).click();
  await control.getByRole("button", { name: "Pause, end them now" }).click();
  await expect(control).toContainText("Paused since");
  await expect(control).toContainText("No agent is left.");
  await expectNoSidewaysScroll(page);

  await open(page, `/projects/${slug}/settings`);
  await expect(control).toContainText("Paused since");
  await control.getByRole("button", { name: "Resume project" }).click();
  await expect(control).toContainText(`Resumed ${slug}.`);
  await expect(control).not.toContainText("Paused since");
});

test("a project is deleted once its name is typed, and says how to put it back", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  await createTicket(request, slug, { title: "Go" });
  await quietInbox(page);
  await signIn(page);
  await open(page, `/projects/${slug}/settings`);
  await page.getByRole("button", { name: "Delete project…" }).click();
  const section = page.getByTestId("delete-project");
  await expect(section).toContainText("1 ticket (1 open)");
  await expect(section).toContainText("the clones and their branches");
  await expectNoSidewaysScroll(page);
  const remove = section.getByRole("button", { name: "Delete project" });
  await expect(remove).toBeDisabled();
  await section.getByRole("textbox").fill("something else");
  await expect(remove).toBeDisabled();

  // Something changed since it was shown: it is shown again, and asked again.
  await createTicket(request, slug, { title: "One more" });
  await section.getByRole("textbox").fill(slug);
  await remove.click();
  await expect(section).toContainText("2 tickets (2 open)");
  await remove.click();
  await expect(page.getByTestId("deleted-project")).toContainText(`-- projects/${slug}`);
  await expectNoSidewaysScroll(page);
  const gone = await request.get(`/v1/projects/${slug}`, { headers: AUTH });
  expect(gone.status()).toBe(404);
});

test("everything is paused and resumed from Home", async ({ page }) => {
  const since = "2026-12-01T08:00:00Z";
  let paused = false;
  const sent: unknown[] = [];
  const row = {
    project: "dash",
    progress: { done: 0, total: 1, percent: 0 },
    inbox: 1,
    running: 1,
    blocked: 0,
    next_run: null,
    state: "working",
  };
  await page.route("**/v1/pulse", (route) =>
    route.fulfill({
      json: paused
        ? { rows: [{ ...row, paused: { since, all: true } }], inbox: 1, paused: { since } }
        : { rows: [row], inbox: 1 },
    }),
  );
  const item = {
    id: "agent_stopped:dash:DASH-1",
    kind: "agent_stopped",
    project: "dash",
    ticket: "DASH-1",
    title: "Stopped",
    since,
    rank: 1,
    run: "r1",
    run_kind: "implement",
    state_category: "active",
  };
  await page.route("**/v1/inbox", (route) =>
    route.fulfill({ json: { items: [paused ? { ...item, paused: true } : item] } }),
  );
  await page.route("**/v1/pause", (route) => {
    sent.push(route.request().postDataJSON());
    paused = true;
    return route.fulfill({
      json: {
        paused: { since, all: true },
        running: [{ run: "r1", ticket: "DASH-1", node: "gpu-box" }],
      },
    });
  });
  await page.route("**/v1/resume", (route) => {
    paused = false;
    return route.fulfill({ json: { paused: null, running: [] } });
  });
  await signIn(page);
  await open(page, "/");
  await expect(page.getByRole("button", { name: "Restart" })).toBeVisible();
  const control = page.getByTestId("pause-all");
  await control.getByRole("button", { name: "Pause everything" }).click();
  await control.getByRole("button", { name: "Pause, let them finish" }).click();
  await expect(control).toContainText("Everything is paused since");
  await expect(control).toContainText("1 agent finishes its run: DASH-1 on gpu-box.");
  await expect(page.getByTestId("pulse-dash")).toContainText("⏸ paused");
  // Nothing can be restarted in a paused project.
  await expect(page.getByRole("button", { name: "Restart" })).toHaveCount(0);
  await expectNoSidewaysScroll(page);
  expect(sent).toEqual([{ agents: "finish" }]);
  await control.getByRole("button", { name: "Resume everything" }).click();
  await expect(control).toContainText("Resumed everything.");
  await expect(page.getByTestId("pulse-dash")).not.toContainText("⏸ paused");
});
