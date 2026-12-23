/**
 * `POST /v1/tickets/:key/reviews` (§8.2, §13.3): a review run submits its
 * result with its run token. A reviewer token can do nothing else that
 * changes anything (§8.1, §13.2); the review is checked and stored as
 * `reviews/<KEY>/round-<n>.json`, a `pass` that breaks the rule as a `reject`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Review, ReviewSubmission, Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import { type ApiContext, apiRouter, createHandler } from "./server.ts";

const HUMAN = "human-token-0123456789";
const REVIEWER = "reviewer-token-0123456789";
const IMPLEMENTER = "implementer-token-0123456789";
const NOW = new Date("2026-12-01T12:00:00Z");
const GLOBAL: GlobalConfig = {
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
};
const topology = Topology.fromConfig(GLOBAL);

function ticket(key: string, status: string): string {
  return [
    "---",
    `key: ${key}`,
    "type: task",
    `title: Ticket ${key}`,
    `status: ${status}`,
    "created: 2026-11-30T10:00:00Z",
    "updated: 2026-11-30T10:00:00Z",
    "---",
    "## Acceptance criteria",
    "",
    "- [ ] Answers 200",
    "",
  ].join("\n");
}

const RUN_BASE = {
  project: "dash",
  ticket: "DASH-1",
  node: "gpu-box",
  state: "working",
  started_at: "2026-12-01T11:00:00Z",
  ended_at: null,
} as const;

let dir: string;
let store: Store;
let handle: (request: Request) => Promise<Response>;
let submitted: string[];

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
  );
  await writeFile(join(dir, "projects/dash/tickets/DASH-1.md"), ticket("DASH-1", "agent_review"));
  await writeFile(join(dir, "projects/dash/tickets/DASH-2.md"), ticket("DASH-2", "agent_review"));
  await openStore();
  await store.writeRun(
    {
      ...RUN_BASE,
      id: "r_impl",
      kind: "implement",
      profile: "implementer",
      terminal: "gpu-box/t1",
      worktree: "/home/dev/wt/DASH-1",
      branch: "board/DASH-1",
      submitted_at: "2026-12-01T11:30:00Z",
    },
    { token: IMPLEMENTER },
  );
  await store.writeRun(
    {
      ...RUN_BASE,
      id: "r_rev",
      kind: "review",
      profile: "reviewer",
      terminal: "gpu-box/t2",
      worktree: "/home/dev/wt/DASH-1-review",
      branch: "board/DASH-1",
      base: "main@3f2c1a0",
      head: "board/DASH-1@9e8d7b6",
    },
    { token: REVIEWER },
  );
});

/** Opens the store on `dir` and the API on it. */
async function openStore(): Promise<void> {
  store = await Store.open({ dataDir: dir, global: GLOBAL, watch: false });
  submitted = [];
  const context: ApiContext = {
    store,
    startedAt: NOW,
    feed: DEFAULT_FEED_OPTIONS,
    now: () => NOW,
    // A node whose clone already has the branch's changes on main (§8.5).
    runtime: new FakeRuntime({ topology }).onExec((_node, argv) => {
      if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
      if (argv.includes("rev-parse")) return { stdout: "9e8d7b6\n" };
      return {};
    }),
    tracker: { submitted: (id) => void submitted.push(id) },
  };
  handle = createHandler(
    apiRouter(context),
    HUMAN,
    () => {},
    (t) => store.runOfToken(t),
  );
}

/** Sets the project's `[review]` settings (§12.2) and opens the store again. */
async function reviewSettings(settings: string): Promise<void> {
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n[review]\n${settings}\n`,
  );
  await store.close();
  await openStore();
}

afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

async function call(
  path: string,
  token: string,
  body: unknown = undefined,
  method = "POST",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handle(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const errorCode = (body: Record<string, unknown>) => (body.error as { code: string }).code;

const PASS: ReviewSubmission = {
  verdict: "pass",
  risk: "low",
  criteria: [{ text: "Answers 200", met: true, evidence: "health.test.ts" }],
  findings: [{ severity: "nit", file: "src/health.ts", line: 3, title: "Typo" }],
};

describe("submitting a review", () => {
  test("stores round 1 with the engine's fields, and the run has submitted", async () => {
    const { status, body } = await call("/v1/tickets/DASH-1/reviews", REVIEWER, PASS);
    expect(status).toBe(200);
    const expected: Review = {
      ticket: "DASH-1",
      round: 1,
      run: "r_rev",
      profile: "reviewer",
      base: "main@3f2c1a0",
      head: "board/DASH-1@9e8d7b6",
      verdict: "pass",
      risk: "low",
      criteria: PASS.criteria,
      findings: PASS.findings,
      submitted: NOW.toISOString(),
    };
    expect(body.review).toEqual(expected);
    // A low-risk pass closes the ticket under the default policy, `risk` (§8.4).
    expect(body.ticket).toMatchObject({ key: "DASH-1", status: "done" });
    expect(body.run).toMatchObject({ id: "r_rev", submitted_at: NOW.toISOString() });
    expect(submitted).toEqual(["r_rev"]);

    const file = join(dir, "projects/dash/reviews/DASH-1/round-1.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);
    expect(store.reviews("dash")).toEqual([expected]);
    // The run stays unfinished until its agent rests (§7.8).
    expect(store.run("r_rev")?.state).toBe("working");
    expect(store.ticket("dash", "DASH-1")?.status).toBe("done");

    // Committed as the run.
    await store.commit();
    const log = Bun.spawnSync(["git", "-C", dir, "log", "-1", "--format=%B"]).stdout.toString();
    expect(log).toContain("agent:r_rev");
  });

  test("a pass with a blocker is stored as a reject, with the reason", async () => {
    const { status, body } = await call("/v1/tickets/DASH-1/reviews", REVIEWER, {
      ...PASS,
      findings: [{ severity: "blocker", title: "Crashes on start" }],
    });
    expect(status).toBe(200);
    expect(body.review).toMatchObject({
      verdict: "reject",
      verdict_note: "pass turned into reject: blocker finding: Crashes on start",
    });
    expect(store.reviews("dash")[0]?.verdict).toBe("reject");
  });

  test("a pass with an unmet criterion is stored as a reject", async () => {
    const { body } = await call("/v1/tickets/DASH-1/reviews", REVIEWER, {
      ...PASS,
      criteria: [{ text: "Answers 200", met: false }],
    });
    expect(body.review).toMatchObject({
      verdict: "reject",
      verdict_note: "pass turned into reject: criterion not met: Answers 200",
    });
  });

  test("the round follows the ticket's latest, even an invalid file on disk", async () => {
    const reviews = join(dir, "projects/dash/reviews/DASH-1");
    await mkdir(reviews, { recursive: true });
    await writeFile(join(reviews, "round-2.json"), "{ not json");
    const { body } = await call("/v1/tickets/DASH-1/reviews", REVIEWER, PASS);
    expect(body.review).toMatchObject({ round: 3 });
    expect(await readFile(join(reviews, "round-2.json"), "utf8")).toBe("{ not json");
  });

  test("an invalid review is a 400 naming the fields, and nothing is stored", async () => {
    const { status, body } = await call("/v1/tickets/DASH-1/reviews", REVIEWER, {
      ...PASS,
      verdict: "approve",
      risk: "medium",
    });
    expect(status).toBe(400);
    expect(errorCode(body)).toBe("invalid_review");
    const problems = (body.error as { details: { problems: { field: string }[] } }).details
      .problems;
    expect(problems.map((p) => p.field).sort()).toEqual(["risk", "verdict"]);
    expect(store.reviews("dash")).toEqual([]);
    expect(store.run("r_rev")?.submitted_at).toBeUndefined();

    const bad = await call("/v1/tickets/DASH-1/reviews", REVIEWER, "{ nope");
    expect(bad.status).toBe(400);
    expect(errorCode(bad.body)).toBe("invalid_json");
  });

  test("a second submission is refused", async () => {
    expect((await call("/v1/tickets/DASH-1/reviews", REVIEWER, PASS)).status).toBe(200);
    const again = await call("/v1/tickets/DASH-1/reviews", REVIEWER, PASS);
    expect(again.status).toBe(409);
    expect(errorCode(again.body)).toBe("already_submitted");
    expect(store.reviews("dash")).toHaveLength(1);
  });

  test("a ticket that left review is refused", async () => {
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "human_review" }), "human");
    const { status, body } = await call("/v1/tickets/DASH-1/reviews", REVIEWER, PASS);
    expect(status).toBe(409);
    expect(errorCode(body)).toBe("not_in_review");
    expect(store.reviews("dash")).toEqual([]);
  });

  test("a review run without its worktree yet is refused", async () => {
    await store.updateRun("r_rev", (r) => {
      const { base: _b, head: _h, ...rest } = r;
      return rest as Run;
    });
    const { status, body } = await call("/v1/tickets/DASH-1/reviews", REVIEWER, PASS);
    expect(status).toBe(409);
    expect(errorCode(body)).toBe("no_worktree");
  });
});

describe("a reviewer token can only submit a review (§8.1, §13.2)", () => {
  test("it can't submit an implementation, move, edit or create tickets", async () => {
    const submit = await call("/v1/tickets/DASH-1/submit", REVIEWER, { summary: "Done" });
    expect(submit.status).toBe(403);
    expect(errorCode(submit.body)).toBe("not_submittable");

    const refused: [string, string, unknown][] = [
      ["POST", "/v1/tickets/DASH-1/transition", { to: "done" }],
      ["PATCH", "/v1/tickets/DASH-1", { title: "Mine now" }],
      ["POST", "/v1/projects/dash/tickets", { type: "task", title: "New" }],
      ["POST", "/v1/runs/r_rev/cancel", {}],
      ["POST", "/v1/runs/r_impl/restart", {}],
      ["GET", "/v1/pulse", undefined],
      ["GET", "/v1/inbox", undefined],
    ];
    for (const [method, path, body] of refused) {
      const answer = await call(path, REVIEWER, body, method);
      expect([path, answer.status]).toEqual([path, 403]);
      expect(errorCode(answer.body)).toBe("run_token_refused");
    }
    expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");
    expect(store.ticket("dash", "DASH-1")?.title).toBe("Ticket DASH-1");
  });

  test("it can't review another ticket", async () => {
    const { status, body } = await call("/v1/tickets/DASH-2/reviews", REVIEWER, PASS);
    expect(status).toBe(403);
    expect(errorCode(body)).toBe("run_token_refused");
    expect(store.reviews("dash")).toEqual([]);
  });

  test("it reads its own ticket and project", async () => {
    expect((await call("/v1/tickets/DASH-1", REVIEWER, undefined, "GET")).status).toBe(200);
    expect((await call("/v1/projects/dash", REVIEWER, undefined, "GET")).status).toBe(200);
  });

  test("an implementation run's token and the person can't submit a review", async () => {
    const implementer = await call("/v1/tickets/DASH-1/reviews", IMPLEMENTER, PASS);
    expect(implementer.status).toBe(403);
    expect(errorCode(implementer.body)).toBe("not_submittable");
    const human = await call("/v1/tickets/DASH-1/reviews", HUMAN, PASS);
    expect(human.status).toBe(403);
    expect(errorCode(human.body)).toBe("run_token_required");
    expect(store.reviews("dash")).toEqual([]);
  });

  test("its token is revoked when the run ends", async () => {
    await store.updateRun("r_rev", (r) => ({
      ...r,
      state: "submitted",
      submitted_at: NOW.toISOString(),
      ended_at: NOW.toISOString(),
    }));
    const { status } = await call("/v1/tickets/DASH-1/reviews", REVIEWER, PASS);
    expect(status).toBe(401);
  });
});

describe("after the verdict (§8.2 step 4, §8.3, §8.4)", () => {
  const submit = (review: Partial<ReviewSubmission>) =>
    call("/v1/tickets/DASH-1/reviews", REVIEWER, { ...PASS, ...review });
  const items = (kind: string) =>
    inboxItems(store, NOW).filter((i) => i.kind === kind && i.ticket === "DASH-1");

  /** Earlier rejected rounds of DASH-1, so the next is round `n + 1`. */
  async function rejectedRounds(n: number): Promise<void> {
    for (let round = 1; round <= n; round++) {
      await store.addReview(
        "dash",
        "DASH-1",
        (r) => ({
          ticket: "DASH-1",
          round: r,
          run: `r_old_${round}`,
          profile: "reviewer",
          base: "main@3f2c1a0",
          head: "board/DASH-1@1111111",
          verdict: "reject",
          risk: "med",
          criteria: [{ text: "Answers 200", met: false }],
          findings: [],
          submitted: "2026-12-01T09:00:00Z",
        }),
        "system",
      );
    }
  }

  test("policy risk: a low-risk pass closes the ticket with an auto_done item", async () => {
    const { body } = await submit({ risk: "low" });
    expect(body.ticket).toMatchObject({ status: "done" });
    expect(items("auto_done")).toHaveLength(1);
    expect(items("auto_done")[0]).toMatchObject({ since: NOW.toISOString() });
    expect(items("human_review")).toEqual([]);
    // Moved by the system.
    await store.commit();
    const log = Bun.spawnSync(["git", "-C", dir, "log", "-1", "--format=%B"]).stdout.toString();
    expect(log).toContain("system");
  });

  test("policy risk: a higher-risk pass goes to human review", async () => {
    for (const risk of ["med", "high"] as const) {
      await store.updateTicket(
        "dash",
        "DASH-1",
        (t) => ({ ...t, status: "agent_review" }),
        "human",
      );
      await store.updateRun("r_rev", (r) => {
        const { submitted_at: _s, ...rest } = r;
        return rest as Run;
      });
      const { body } = await submit({ risk });
      expect(body.ticket).toMatchObject({ status: "human_review" });
      expect(items("human_review")).toHaveLength(1);
    }
    expect(items("auto_done")).toEqual([]);
  });

  test("policy risk: the ticket's own higher risk keeps a low-risk pass from closing it", async () => {
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, risk: "high" }), "human");
    const { body } = await submit({ risk: "low" });
    expect(body.ticket).toMatchObject({ status: "human_review" });
  });

  test("policy always: even a low-risk pass goes to human review", async () => {
    await reviewSettings('human = "always"');
    const { body } = await submit({ risk: "low" });
    expect(body.ticket).toMatchObject({ status: "human_review" });
    expect(items("human_review")).toHaveLength(1);
    expect(items("auto_done")).toEqual([]);
  });

  test("policy never: even a high-risk pass closes the ticket, with an auto_done item", async () => {
    await reviewSettings('human = "never"');
    const { body } = await submit({ risk: "high" });
    expect(body.ticket).toMatchObject({ status: "done" });
    expect(items("auto_done")).toHaveLength(1);
  });

  test("a reject with rounds left sends the ticket back to in_progress", async () => {
    const { body } = await submit({
      verdict: "reject",
      findings: [{ severity: "major", title: "No test" }],
    });
    expect(body.review).toMatchObject({ round: 1, verdict: "reject" });
    expect(body.ticket).toMatchObject({ status: "in_progress" });
    expect(items("review_exhausted")).toEqual([]);
  });

  test("a pass turned into a reject counts as a reject", async () => {
    const { body } = await submit({ findings: [{ severity: "blocker", title: "Crashes" }] });
    expect(body.ticket).toMatchObject({ status: "in_progress" });
  });

  test("the last rejected round goes to human review with review_exhausted", async () => {
    await rejectedRounds(2);
    const { body } = await submit({ verdict: "reject" });
    expect(body.review).toMatchObject({ round: 3, verdict: "reject" });
    expect(body.ticket).toMatchObject({ status: "human_review" });
    expect(items("review_exhausted")).toHaveLength(1);
    expect(items("human_review")).toEqual([]);
  });

  test("max_rounds is the project's", async () => {
    await reviewSettings("max_rounds = 1");
    const { body } = await submit({ verdict: "reject" });
    expect(body.ticket).toMatchObject({ status: "human_review" });
    expect(items("review_exhausted")).toHaveLength(1);
  });

  test("a review without an entry for each acceptance criterion is refused", async () => {
    const { status, body } = await submit({ criteria: [] });
    expect(status).toBe(400);
    expect(errorCode(body)).toBe("invalid_review");
    expect((body.error as { details: unknown }).details).toEqual({
      problems: [
        { field: "criteria", message: "no entry for the acceptance criterion: Answers 200" },
      ],
    });
    expect(store.reviews("dash")).toEqual([]);
    expect(store.run("r_rev")?.submitted_at).toBeUndefined();
    expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");
  });
});
