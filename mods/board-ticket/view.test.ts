/**
 * The ticket dialog drawn in the fake app (`mods/fake-app.ts`): the account
 * and hand-off lines of the Runs tab (§3.1, §7.11), and the Review tab's
 * links to the pull request (§8.5).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  click,
  commands,
  draw,
  FakeCx,
  type FakeElement,
  given,
  having,
  installFakeApp,
  resetApp,
  textOf,
} from "../fake-app.js";

installFakeApp();

interface TicketView {
  init(props: unknown, cx: FakeCx): void;
  render(cx: FakeCx): unknown;
  tab: string;
  detail: { data: unknown };
  runs: { data: unknown };
  workflow: { data: unknown };
}

const TICKET = {
  key: "DASH-1",
  type: "task",
  title: "Say hello",
  status: "in_progress",
  created: "2026-12-01T10:00:00Z",
  updated: "2026-12-01T10:00:00Z",
  body: "Greet the reader.",
};
const WORKFLOW = {
  states: [
    { id: "in_progress", category: "active" },
    { id: "agent_review", category: "review" },
  ],
  transitions: [],
};

const run = (id: string, more: object = {}) => ({
  id,
  kind: "implement",
  project: "dash",
  ticket: "DASH-1",
  profile: "implementer",
  node: "gpu-box",
  terminal: null,
  worktree: null,
  branch: null,
  state: "stopped",
  started_at: "2026-12-01T10:00:00Z",
  ended_at: "2026-12-01T11:00:00Z",
  ...more,
});

let view: TicketView;

beforeEach(async () => {
  resetApp();
  given.props = { ticket: "DASH-1" };
  const path = `${import.meta.dir}/main.js`;
  const { default: BoardTicket } = await import(path);
  view = new BoardTicket();
  view.init({}, new FakeCx());
  view.detail.data = {
    project: "dash",
    ticket: TICKET,
    entered_at: null,
    criteria: null,
    dependencies: [],
    dependents: [],
    children: [],
    reviews: [],
    decisions: [],
    fixes: [],
    permissions: { requests: [], problems: [] },
    pr: null,
  };
  view.workflow.data = WORKFLOW;
});
afterEach(resetApp);

/** The lines a run shows under its first one. */
function lines(root: FakeElement, id: string): string[] {
  const [row] = having(root, "id", `run-${id}`);
  if (row === undefined) throw new Error(`run ${id} isn't drawn`);
  return textOf(row).split("\n");
}

test("Runs: each run's account, model and tier, its hand-offs, one that waits and one refused", () => {
  view.tab = "runs";
  const limit = { account: "company", reason: "session", until: "2026-12-01T15:00:00Z" };
  view.runs.data = {
    runs: [
      run("r_1", {
        account: "company",
        model: "large",
        effort: "high",
        tier: "strong",
        limit,
        handed_off_to: "r_2",
      }),
      run("r_2", {
        account: "personal",
        model: "small",
        handed_off_from: "r_1",
        limit,
        handoff_wait: { until: "2026-12-01T15:00:00Z" },
      }),
      run("r_3", { kind: "review", limit, handoff_wait: { until: null } }),
      run("r_4", { limit, handoff_refused: "the project runs unsandboxed now" }),
      run("r_5"),
    ],
  };
  const root = draw(view);
  expect(lines(root, "r_1")).toContain("company · large, high effort · tier strong");
  expect(lines(root, "r_1")).toContain("handed off to personal (run r_2)");
  expect(lines(root, "r_2")).toContain("personal · small");
  expect(lines(root, "r_2")).toContain("handed off from company (run r_1)");
  expect(lines(root, "r_2").join("\n")).toMatch(/waiting for an account until 2026-12-01 \d\d:00/);
  expect(lines(root, "r_3")).toContain("waiting for its hand-off to start");
  expect(lines(root, "r_4")).toContain(
    "its hand-off was refused: the project runs unsandboxed now",
  );
  // A run without a pool says nothing of accounts.
  expect(lines(root, "r_5").join("\n")).not.toMatch(/account|hand|tier/);
});

test("Review: a round posted on the pull request links to its review there; one that wasn't doesn't", () => {
  view.tab = "review";
  const url = "https://github.com/example/dash/pull/1#pullrequestreview-7";
  const round = (n: number, more: object = {}) => ({
    ticket: "DASH-1",
    round: n,
    run: `r_rev_${n}`,
    profile: "reviewer",
    base: "main@3f2c1a0",
    head: "board/DASH-1@9e8d7b6",
    verdict: "reject",
    risk: "low",
    criteria: [],
    findings: [],
    submitted: "2026-12-01T11:30:00Z",
    ...more,
  });
  view.detail.data = {
    ...(view.detail.data as object),
    reviews: [round(1, { url }), round(2)],
  };
  const root = draw(view);
  expect(having(root, "id", "round-2")).toHaveLength(1);
  expect(having(root, "id", "round-pr-2")).toEqual([]);
  const cx = new FakeCx();
  click(root, "round-pr-1", cx);
  expect(cx.opened).toEqual([url]);
});

test("Runs: Go to agent on a run whose agent rests attaches to that run (§7.8, §7.10)", () => {
  view.tab = "runs";
  view.runs.data = {
    runs: [
      run("r_1", { terminal: "gpu-box/t1" }),
      run("r_2", { kind: "review", terminal: "gpu-box/t2", rested: true }),
    ],
  };
  const root = draw(view);
  expect(having(root, "id", "agent-r_1")).toEqual([]);
  click(root, "agent-r_2");
  expect(commands.at(-1)).toEqual({
    name: "terminal.open",
    args: { argv: ["board", "attach", "DASH-1", "--run", "r_2"], place: "right" },
  });
});
