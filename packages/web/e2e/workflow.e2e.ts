/**
 * Workflow (§3.4): the project's workflow graph, read-only, as the editor
 * draws it, with the same workflow as lists; live; the phone layout.
 *
 * Every test shares one engine, so each makes its own project.
 */
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { E2E_TOKEN } from "./token.ts";

const AUTH = { Authorization: `Bearer ${E2E_TOKEN}` };

interface WorkflowAnswer {
  workflow: {
    states: { id: string; name: string; category: string }[];
    transitions: { from: string; to: string; actor: string[]; guards?: string[] }[];
  };
}

async function signIn(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Human token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Projects");
}

/** A project no other test (or browser project) uses. */
async function createProject(request: APIRequestContext): Promise<string> {
  const id = `${test.info().project.name}${test.info().testId}${Date.now()}${Math.random()}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const hash = h.toString(36);
  const slug = `w${hash}`;
  const response = await request.post("/v1/projects", {
    headers: AUTH,
    data: {
      slug,
      name: slug,
      key_prefix: `W${hash.toUpperCase()}`,
      repo: `git@example.com:x/${slug}.git`,
    },
  });
  expect(response.status()).toBe(201);
  return slug;
}

async function getWorkflow(request: APIRequestContext, slug: string): Promise<WorkflowAnswer> {
  const response = await request.get(`/v1/projects/${slug}/workflow`, { headers: AUTH });
  expect(response.ok()).toBe(true);
  return (await response.json()) as WorkflowAnswer;
}

async function openWorkflow(page: Page, slug: string): Promise<void> {
  await signIn(page);
  await page.goto(`/projects/${slug}/workflow`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Workflow");
}

test("shows the default workflow as a graph and as lists, read-only", async ({ page, request }) => {
  const slug = await createProject(request);
  const { workflow } = await getWorkflow(request, slug);
  await openWorkflow(page, slug);

  await expect(page.getByTestId("workflow-source")).toContainText("The default workflow");
  const graph = page.getByTestId("workflow-graph");
  await expect(graph.getByRole("img")).toHaveAttribute(
    "aria-label",
    `The workflow of ${slug}: ${workflow.states.length} states, ${workflow.transitions.length} transitions`,
  );
  // A box per state, with its name and its board column; an arrow per transition.
  await expect(graph.locator("[data-testid^='state-']")).toHaveCount(workflow.states.length);
  await expect(graph.locator("[data-testid^='transition-']")).toHaveCount(
    workflow.transitions.length,
  );
  const [first] = workflow.states;
  const box = graph.getByTestId(`state-${first?.id}`);
  await expect(box).toContainText(first?.name ?? "");
  await expect(box.locator(".box-order-number")).toHaveText("1");
  await expect(box).toHaveClass(new RegExp(`cat-${first?.category}`));
  // Every arrow is labelled with its actors' letters, and its guard count.
  for (const [index, t] of workflow.transitions.entries()) {
    const label = page.getByTestId(`transition-${index}`).locator(".arrow-label");
    await expect(label).toHaveText(
      new RegExp(`^[HAS]+${t.guards?.length ? ` · ${t.guards.length}` : ""}$`),
    );
  }

  const states = page.getByTestId("workflow-states").locator("li");
  await expect(states).toHaveCount(workflow.states.length);
  await expect(states.first()).toContainText(first?.name ?? "");
  await expect(page.getByTestId("workflow-transitions").locator("li")).toHaveCount(
    workflow.transitions.length,
  );

  // Read-only: nothing to edit or save, and the way back to the board.
  await expect(page.locator(".workflow").getByRole("button")).toHaveCount(0);
  await expect(
    page.getByTestId("breadcrumb").getByRole("link", { name: slug, exact: true }),
  ).toHaveAttribute("href", `/projects/${slug}`);
});

test("follows a change to the workflow without a reload", async ({ page, request }) => {
  const slug = await createProject(request);
  const { workflow } = await getWorkflow(request, slug);
  await openWorkflow(page, slug);
  await expect(page.getByTestId("workflow-source")).toContainText("The default workflow");
  let reloaded = false;
  page.on("framenavigated", () => {
    reloaded = true;
  });

  const response = await request.put(`/v1/projects/${slug}/workflow`, {
    headers: AUTH,
    data: {
      workflow: {
        states: [...workflow.states, { id: "qa_check", name: "QA check", category: "review" }],
        transitions: [
          ...workflow.transitions,
          {
            from: workflow.states[0]?.id,
            to: "qa_check",
            actor: ["human", "agent"],
            guards: ["deps_done"],
          },
        ],
      },
    },
  });
  expect(response.ok()).toBe(true);

  await expect(page.getByTestId("workflow-source")).toContainText("This project's own workflow");
  const box = page.getByTestId("state-qa_check");
  await expect(box).toContainText("QA check");
  await expect(box).toHaveClass(/cat-review/);
  const arrow = page.getByTestId(`transition-${workflow.transitions.length}`);
  await expect(arrow.locator(".arrow-label")).toHaveText("HA · 1");
  await expect(page.getByTestId("workflow-transitions")).toContainText(
    `${workflow.states[0]?.name} → QA check`,
  );
  expect(reloaded).toBe(false);
});

test("an unknown project says so", async ({ page }) => {
  await openWorkflow(page, "no-such-project");
  await expect(page.getByRole("alert")).toContainText("There is no project “no-such-project”");
  await expect(page.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/");
});

test("on any screen the page never scrolls sideways; the graph scrolls in its frame", async ({
  page,
  request,
}) => {
  const slug = await createProject(request);
  await openWorkflow(page, slug);
  const graph = page.getByTestId("workflow-graph");
  await expect(graph.locator("svg")).toBeVisible();
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    viewport: document.documentElement.clientWidth,
  }));
  expect(widths.page).toBeLessThanOrEqual(widths.viewport);
  const frame = await graph.evaluate((el) => ({ client: el.clientWidth, scroll: el.scrollWidth }));
  expect(frame.client).toBeLessThanOrEqual(widths.viewport);
  // The default workflow is wider than a phone: its frame scrolls.
  if (widths.viewport < 640) expect(frame.scroll).toBeGreaterThan(frame.client);
});

test("names the engine's problems with the workflow's files", async ({ page, request }) => {
  const slug = await createProject(request);
  await page.route("**/v1/health", async (route) => {
    const response = await route.fetch();
    // Refused before the sign-in.
    if (!response.ok()) return route.fulfill({ response });
    const health = await response.json();
    health.problems.invalid_files.push({
      path: `projects/${slug}/workflow.toml`,
      field: "states.0",
      message: "needs a name",
    });
    await route.fulfill({ response, json: health });
  });
  await openWorkflow(page, slug);
  await expect(page.getByTestId("workflow-problems")).toContainText(
    `projects/${slug}/workflow.toml states.0: needs a name`,
  );
  await expect(page.getByTestId("workflow-graph")).toBeVisible();
});
