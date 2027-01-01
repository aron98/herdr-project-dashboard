/**
 * Runs routed to the account pool (§7.11), with a temporary data folder and
 * the fake runtime: the account, model and effort each kind of run starts
 * with, and what waits when no account fits.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type AccountMark,
  type AgentProfile,
  DEFAULT_WORKFLOW,
  type GlobalConfig,
  GlobalConfigSchema,
  type Project,
  type Run,
} from "@herdr-board/core";
import { type ExecHandler, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { OMAC_CHECK } from "../sandbox/omac.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { AccountsExhaustedError } from "./accounts.ts";
import { RunActionError, restartRun } from "./actions.ts";
import { Dispatcher } from "./dispatcher.ts";
import { plainGit } from "./git.ts";
import { planDispatch } from "./placement.ts";
import { PlanError } from "./plan.ts";
import { startReworkRun } from "./rework.ts";
import { startRun } from "./start.ts";

const NOW = new Date("2026-12-18T12:00:00Z");
const LATER = "2026-12-18T15:00:00.000Z";
const URL = "http://127.0.0.1:7317";
const topology = Topology.fromConfig({});

/** The pool of §12.1's example. */
const POOL = GlobalConfigSchema.parse({
  accounts: {
    company: {
      provider: "anthropic",
      kind: "subscription",
      harness: "claude",
      env: { CLAUDE_CONFIG_DIR: "~/.claude-company" },
    },
    personal: {
      provider: "anthropic",
      kind: "subscription",
      harness: "claude",
      env: { CLAUDE_CONFIG_DIR: "/srv/claude-personal" },
    },
    "openai-api": { provider: "openai", kind: "api", harness: "opencode" },
  },
  pool: { order: ["company", "personal", "openai-api"] },
  tiers: {
    light: { anthropic: { model: "claude-haiku-5-5" }, openai: { model: "openai/gpt-small" } },
    standard: {
      anthropic: { model: "claude-sonnet-5-5", effort: "high" },
      openai: { model: "gpt-standard", effort: "medium" },
    },
    strong: {
      anthropic: { model: "claude-opus-5-5", effort: "high" },
      openai: { model: "openai/gpt-large", effort: "high" },
    },
  },
});

const omac: AgentProfile = { argv: ["claude"], sandbox: "omac" };
const READY =
  "omac_herdr_path=/home/dev/.local/bin/omac-herdr\nomac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes\n";

let dir: string;
let configDir: string;
let store: Store;

beforeEach(async () => {
  dir = await tempDir();
  configDir = await tempDir();
});
afterEach(async () => {
  await store?.close();
  await removeDir(dir);
  await removeDir(configDir);
});

async function open(tickets: Record<string, string[]>, global: GlobalConfig = POOL): Promise<void> {
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
  );
  for (const [key, fields] of Object.entries(tickets)) {
    await writeFile(
      join(dir, `projects/dash/tickets/${key}.md`),
      [
        "---",
        `key: ${key}`,
        "type: task",
        `title: Ticket ${key}`,
        ...(fields.some((f) => f.startsWith("status:")) ? [] : ["status: refined"]),
        ...fields,
        "created: 2026-11-30T10:00:00Z",
        "updated: 2026-11-30T10:00:00Z",
        "---",
        "Do it.",
        "",
      ].join("\n"),
    );
  }
  store = await Store.open({ dataDir: dir, global, watch: false });
}

/** Answers what checkout (implementation, review and planning) asks of the node, and the omac check. */
const answers: ExecHandler = (_node, argv) => {
  const line = plainGit(argv).join(" ");
  if (argv[3] === OMAC_CHECK) return { stdout: READY };
  if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
  const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
  if (commit !== undefined) {
    return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
  }
  if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
  if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
  if (line.includes("rev-parse --verify")) return { code: 1 };
  if (line.includes("rev-list --count")) return { stdout: "1\n" };
  return {};
};

function fakeRuntime(): FakeRuntime {
  return new FakeRuntime({ topology })
    .onExec(answers)
    .program("omac-herdr", { start: (agent) => void agent.status("idle") });
}

function dispatcher(
  runtime: FakeRuntime,
  marks: AccountMark[] = [],
  onError: (error: unknown) => void = () => {},
  maxStartsPerPass?: number,
): Dispatcher {
  return new Dispatcher({
    store,
    runtime,
    nodes: new NodesService(topology, runtime, { now: () => NOW }),
    configDir,
    engineUrl: URL,
    now: () => NOW,
    onError,
    delivery: { timeoutMs: 200 },
    accountMarks: () => marks,
    ...(maxStartsPerPass === undefined ? {} : { maxStartsPerPass }),
  });
}

function loaded(): Project {
  const project = store.project("dash");
  if (!project) throw new Error("the project isn't loaded");
  return project;
}

function withAgents(agents: Record<string, AgentProfile>, extra: GlobalConfig = {}): GlobalConfig {
  return GlobalConfigSchema.parse({ ...POOL, ...extra, agents });
}

const marked = (...accounts: string[]): AccountMark[] =>
  accounts.map((account) => ({ account, until: LATER }));

describe("implementation runs on the pool (§7.11)", () => {
  test("start on the first account with the tier's model, effort and the account's env", async () => {
    await open({ "DASH-1": [] });
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime).pass();
    expect(result?.run).toMatchObject({
      state: "working",
      account: "company",
      model: "claude-sonnet-5-5",
      effort: "high",
      tier: "standard",
    });
    const start = runtime.callsOf("start")[0];
    expect(start?.argv.slice(0, 5)).toEqual([
      "claude",
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "high",
    ]);
    // A leading ~ is the node's home; the engine's own variables stay its own.
    expect(start?.options.env).toMatchObject({
      CLAUDE_CONFIG_DIR: "/home/dev/.claude-company",
      BOARD_URL: URL,
      BOARD_TICKET: "DASH-1",
    });
    // The run record holds no part of the account's env.
    expect(JSON.stringify(store.runs())).not.toContain("claude-company");
  });

  test("a marked account is skipped; the ticket's tier picks the model", async () => {
    await open({ "DASH-1": ["risk: low"], "DASH-2": ["risk: high", "labels: [size:large]"] });
    const runtime = fakeRuntime();
    const results = await dispatcher(runtime, marked("company")).pass();
    expect(results.map((r) => [r.run.ticket, r.run.account, r.run.model, r.run.tier])).toEqual([
      ["DASH-1", "personal", "claude-haiku-5-5", "light"],
      ["DASH-2", "personal", "claude-opus-5-5", "strong"],
    ]);
    expect(runtime.callsOf("start")[0]?.options.env?.CLAUDE_CONFIG_DIR).toBe(
      "/srv/claude-personal",
    );
  });

  /** DASH-1 in progress, implemented by `r_impl` and rejected by a review. */
  async function rejected(run: Partial<Run> = {}): Promise<Run> {
    await open({ "DASH-1": ["risk: low", "status: in_progress"] });
    const written = await store.writeRun({
      id: "r_impl",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "self",
      terminal: "t9",
      worktree: "/home/dev/wt/DASH-1",
      branch: "board/DASH-1",
      state: "submitted",
      submitted_at: "2026-12-18T10:00:00Z",
      started_at: "2026-12-18T09:00:00Z",
      ended_at: "2026-12-18T10:01:00Z",
      ...run,
    });
    await store.addReview(
      "dash",
      "DASH-1",
      (round) => ({
        ticket: "DASH-1",
        round,
        run: "r_rev",
        profile: "reviewer",
        base: "main@3f2c1a0",
        head: "board/DASH-1@9e8d7b6",
        verdict: "reject",
        risk: "low",
        criteria: [],
        findings: [{ severity: "major", title: "Off by one" }],
        submitted: "2026-12-18T11:00:00Z",
      }),
      "agent:r_rev",
    );
    return written;
  }

  test("a rejected review raises the rework run's tier", async () => {
    await rejected();
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime).pass();
    expect(result?.run).toMatchObject({ kind: "implement", tier: "standard" });
  });

  test("without a sandbox, an opencode account doesn't fit: the ticket stays ready", async () => {
    await open({ "DASH-1": [] });
    const runtime = fakeRuntime();
    const marks = marked("company", "personal");
    expect(await dispatcher(runtime, marks).pass()).toEqual([]);
    expect(runtime.callsOf("start")).toEqual([]);
    expect(store.runs()).toEqual([]);
    expect(store.ticket("dash", "DASH-1")?.status).toBe("refined");
    const plan = await planDispatch(store, loaded(), {
      topology,
      reachability: undefined,
      now: NOW,
      accountMarks: marks,
    });
    expect(plan.next).toBeUndefined();
    // Before a node check the ticket waits for its node; with one, for an account.
    const checked = await new NodesService(topology, runtime, { now: () => NOW }).check();
    const plan2 = await planDispatch(store, loaded(), {
      topology,
      reachability: checked,
      now: NOW,
      accountMarks: marks,
    });
    expect(plan2.skipped).toEqual([
      {
        ticket: "DASH-1",
        reason: expect.stringContaining(`every account that fits is out until ${LATER}`),
      },
    ]);
    // Once the marks pass, it starts.
    const [result] = await dispatcher(runtime).pass();
    expect(result?.run).toMatchObject({ account: "company", state: "working" });
  });

  test("an account marked between planning and starting leaves the ticket ready, without an error", async () => {
    await open({ "DASH-1": [] });
    const runtime = fakeRuntime();
    // A pass reads the marks for the rework plan, then the dispatch plan,
    // then once more as the run starts: from that read on, every account
    // that fits is marked.
    let reads = 0;
    const accountMarks = () => (++reads >= 3 ? marked("company", "personal") : []);
    const errors: unknown[] = [];
    const results = await new Dispatcher({
      store,
      runtime,
      nodes: new NodesService(topology, runtime, { now: () => NOW }),
      configDir,
      engineUrl: URL,
      now: () => NOW,
      onError: (error) => errors.push(error),
      delivery: { timeoutMs: 200 },
      accountMarks,
    }).pass();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(errors).toEqual([]);
    expect(results).toEqual([]);
    expect(store.runs()).toEqual([]);
    expect(store.ticket("dash", "DASH-1")?.status).toBe("refined");
  });

  test("a rework run routes before it ends the runs it replaces", async () => {
    // The implementation agent still rests in the worktree after submitting.
    const resting = await rejected({ state: "working", ended_at: null });
    const runtime = fakeRuntime();
    const ticket = store.ticket("dash", "DASH-1");
    if (!ticket) throw new Error("not loaded");
    // Every account that fits was marked since the rework was planned.
    const error = await startReworkRun(
      {
        store,
        runtime,
        topology,
        configDir,
        engineUrl: URL,
        now: () => NOW,
        accountMarks: () => marked("company", "personal"),
      },
      loaded(),
      {
        ticket,
        to: "in_progress",
        node: topology.control,
        profile: "implementer",
        replaced: [resting],
      },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountsExhaustedError);
    expect(store.run("r_impl")).toMatchObject({ state: "working", ended_at: null });
    expect(store.runs().map((r) => r.id)).toEqual(["r_impl"]);
    expect(runtime.callsOf("kill")).toEqual([]);
  });

  test("startRun throws accounts_exhausted and records nothing when no account fits", async () => {
    await open({ "DASH-1": [] });
    const runtime = fakeRuntime();
    const project = store.project("dash");
    const ticket = store.ticket("dash", "DASH-1");
    if (!project || !ticket) throw new Error("not loaded");
    const error = await startRun(
      {
        store,
        runtime,
        topology,
        configDir,
        engineUrl: URL,
        now: () => NOW,
        accountMarks: () => marked("company", "personal"),
      },
      project,
      { ticket, to: "in_progress", node: topology.control },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountsExhaustedError);
    expect((error as AccountsExhaustedError).until).toBe(LATER);
    expect(store.runs()).toEqual([]);
    expect(store.ticket("dash", "DASH-1")?.status).toBe("refined");
  });

  test("an omac run passes the model and effort to omac-herdr, and the account's env", async () => {
    await open({ "DASH-1": [] }, withAgents({ implementer: omac }));
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime).pass();
    const start = runtime.callsOf("start")[0];
    const worktree = result?.run.worktree as string;
    expect(start?.argv).toEqual([
      "omac-herdr",
      "start",
      "claude-code",
      "--workdir",
      worktree,
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "high",
      "--sandbox-profile",
      `board-${result?.run.id}`,
    ]);
    expect(start?.options.env?.CLAUDE_CONFIG_DIR).toBe("/home/dev/.claude-company");
  });

  test("an omac run moved to an opencode account runs its harness with <provider>/<model>", async () => {
    await open({ "DASH-1": [] }, withAgents({ implementer: omac }));
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime, marked("company", "personal")).pass();
    expect(result?.run).toMatchObject({
      account: "openai-api",
      model: "openai/gpt-standard",
      effort: "medium",
    });
    const start = runtime.callsOf("start")[0];
    expect(start?.argv).toEqual([
      "omac-herdr",
      "start",
      "opencode",
      "--workdir",
      result?.run.worktree as string,
      "--model",
      "openai/gpt-standard",
      "--effort",
      "medium",
      "--sandbox-profile",
      `board-${result?.run.id}`,
    ]);
    expect(start?.options.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  test("a pinned profile runs its own model on an account of its harness", async () => {
    await open(
      { "DASH-1": [] },
      withAgents({ implementer: { argv: ["claude"], model: "claude-opus-5-5", effort: "max" } }),
    );
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime, marked("company")).pass();
    expect(result?.run).toMatchObject({
      account: "personal",
      model: "claude-opus-5-5",
      effort: "max",
    });
  });

  test("a restart is refused with accounts_exhausted while no account fits, and ends nothing", async () => {
    await open({ "DASH-1": [] });
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime).pass();
    const run = result?.run;
    if (!run) throw new Error("no run");
    const error = await restartRun(
      {
        store,
        runtime,
        topology,
        configDir,
        engineUrl: URL,
        now: () => NOW,
        accountMarks: () => marked("company", "personal"),
      },
      run,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunActionError);
    expect(error).toMatchObject({ code: "accounts_exhausted", details: { until: LATER } });
    expect(store.run(run.id)?.state).toBe("working");
    expect(runtime.callsOf("kill")).toEqual([]);
  });
});

describe("review runs on the pool (§7.11, §8.1)", () => {
  async function implementedBy(account: string | undefined, ticket = "DASH-1"): Promise<void> {
    await store.writeRun({
      id: ticket === "DASH-1" ? "r_impl" : `r_impl_${ticket}`,
      kind: "implement",
      project: "dash",
      ticket,
      profile: "implementer",
      node: "self",
      terminal: "t9",
      worktree: `/home/dev/wt/${ticket}`,
      branch: `board/${ticket}`,
      state: "submitted",
      submitted_at: "2026-12-18T11:00:00Z",
      head: `board/${ticket}@9e8d7b6`,
      ...(account ? { account } : {}),
      started_at: "2026-12-18T10:00:00Z",
      ended_at: "2026-12-18T11:01:00Z",
    });
  }

  test('with model_family = "different", the reviewer avoids the family that wrote the code', async () => {
    await open(
      { "DASH-1": ["status: agent_review", "risk: high"] },
      withAgents({ reviewer: omac }, { review: { model_family: "different" } }),
    );
    await implementedBy("company");
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime).pass();
    expect(result?.run).toMatchObject({
      kind: "review",
      account: "openai-api",
      model: "openai/gpt-large",
      tier: "strong",
    });
  });

  test("with the default policy, the reviewer takes the first account", async () => {
    await open({ "DASH-1": ["status: agent_review"] }, withAgents({ reviewer: omac }));
    await implementedBy("company");
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime).pass();
    expect(result?.run).toMatchObject({ kind: "review", account: "company" });
  });

  test("a review that no account fits now waits: nothing starts", async () => {
    await open(
      { "DASH-1": ["status: agent_review"] },
      withAgents({ reviewer: omac }, { review: { model_family: "different" } }),
    );
    await implementedBy("company");
    const runtime = fakeRuntime();
    expect(await dispatcher(runtime, marked("openai-api")).pass()).toEqual([]);
    expect(store.runs().filter((r) => r.kind === "review")).toEqual([]);
  });

  test("a pass that stops at its cap keeps what waits for an account", async () => {
    await open(
      { "DASH-1": ["status: agent_review"], "DASH-2": ["status: agent_review"] },
      withAgents({ reviewer: omac }, { review: { model_family: "different" } }),
    );
    // DASH-1's review needs openai-api, which is out; DASH-2's can start.
    await implementedBy("company");
    await implementedBy("openai-api", "DASH-2");
    const runtime = fakeRuntime();
    const marks = marked("openai-api");
    const [started] = await dispatcher(runtime, marks, () => {}, 1).pass();
    expect(started?.run).toMatchObject({ kind: "review", ticket: "DASH-2" });
    const waiting = store.accounts?.waiting() ?? [];
    expect(waiting.map((w) => [w.ticket, w.run_kind])).toEqual([["DASH-1", "review"]]);
    const since = waiting[0]?.since as string;

    // Another pass cut short at the cap merges: the earlier wait and its since stay.
    store.accounts?.setWaiting([], NOW, new Set(["dash"]));
    expect(store.accounts?.waiting().map((w) => [w.ticket, w.since])).toEqual([["DASH-1", since]]);
    // A whole pass replaces.
    store.accounts?.setWaiting([], NOW);
    expect(store.accounts?.waiting()).toEqual([]);
  });

  test("a review no account could ever take is reported once, and nothing starts", async () => {
    // Validation rejects this config (§12.1's pool, "different", the built-in
    // reviewer); given to the store unchecked, the dispatcher still says why.
    const unchecked: GlobalConfig = { ...POOL, review: { model_family: "different" } };
    await open({ "DASH-1": ["status: agent_review"] }, unchecked);
    await implementedBy("company");
    const errors: string[] = [];
    const d = dispatcher(fakeRuntime(), [], (e) => errors.push(String(e)));
    expect(await d.pass()).toEqual([]);
    expect(await d.pass()).toEqual([]);
    expect(store.runs().filter((r) => r.kind === "review")).toEqual([]);
    expect(errors).toEqual([
      expect.stringContaining(
        "DASH-1: its review run can't start: no account fits: every account that fits is of the family anthropic",
      ),
    ]);
  });
});

describe("planning runs on the pool (§7.11, §9.1)", () => {
  test("use the tier strong", async () => {
    await open({});
    const runtime = fakeRuntime();
    const project = store.project("dash");
    if (!project) throw new Error("not loaded");
    const result = await dispatcher(runtime).plan(project, "Plan the thing");
    expect(result.run).toMatchObject({
      kind: "plan",
      account: "company",
      model: "claude-opus-5-5",
      tier: "strong",
    });
  });

  test("are refused with accounts_exhausted when no account fits", async () => {
    await open({});
    const runtime = fakeRuntime();
    const project = store.project("dash");
    if (!project) throw new Error("not loaded");
    const error = await dispatcher(runtime, marked("company", "personal"))
      .plan(project, "Plan the thing")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlanError);
    expect(error).toMatchObject({ code: "accounts_exhausted", details: { until: LATER } });
    expect(store.runs()).toEqual([]);
  });
});

describe("without an account pool", () => {
  test("runs use their profile as they are and record no account", async () => {
    await open({ "DASH-1": [] }, {});
    const runtime = fakeRuntime();
    const [result] = await dispatcher(runtime, marked("company")).pass();
    expect(result?.run.account).toBeUndefined();
    expect(result?.run.model).toBeUndefined();
    expect(runtime.callsOf("start")[0]?.argv[0]).toBe("claude");
    expect(runtime.callsOf("start")[0]?.argv).not.toContain("--model");
  });
});

describe("a project's review policy against the pool (§7.11, §8.1)", () => {
  /** The pool with one family only. */
  const ONE_FAMILY = GlobalConfigSchema.parse({
    ...POOL,
    accounts: { company: POOL.accounts?.company },
    pool: { order: ["company"] },
  });
  const SETTINGS =
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n';

  async function openWith(projectToml: string, global: GlobalConfig): Promise<void> {
    await mkdir(join(dir, "projects/dash"), { recursive: true });
    await writeFile(join(dir, "projects/dash/project.toml"), projectToml);
    store = await Store.open({ dataDir: dir, global, watch: false });
  }

  test('a project.toml with model_family = "different" is reported when loaded', async () => {
    await openWith(`${SETTINGS}\n[review]\nmodel_family = "different"\n`, ONE_FAMILY);
    expect(store.problems()).toContainEqual({
      path: "projects/dash/project.toml",
      field: "review.model_family",
      message: expect.stringContaining("after an implementation on anthropic"),
    });
    // The project still loads; its reviews wait.
    expect(store.project("dash")).toBeDefined();
  });

  test("with §12.1's two-family pool and the built-in profiles, it is reported too (the review's case)", async () => {
    // The built-in implementer and reviewer (sandbox = "none") fit only the
    // claude accounts: a review of anthropic's code has no account of
    // another family, though the pool has two families.
    await openWith(`${SETTINGS}\n[review]\nmodel_family = "different"\n`, POOL);
    expect(store.problems()).toContainEqual({
      path: "projects/dash/project.toml",
      field: "review.model_family",
      message: expect.stringContaining(
        "can't be met for reviews with profile reviewer: after an implementation on anthropic",
      ),
    });
  });

  test("a project reviewer in omac, which openai-api fits, meets it", async () => {
    await openWith(
      `${SETTINGS}\n[review]\nmodel_family = "different"\n\n[agents.reviewer]\nargv = ["claude"]\nsandbox = "omac"\n`,
      POOL,
    );
    expect(store.problems()).toEqual([]);
  });

  test("writing it to the project's settings is refused", async () => {
    await open({}, ONE_FAMILY);
    const error = await store
      .writeProjectSettings(
        "dash",
        (settings) => ({ ...settings, review: { model_family: "different" } }),
        "human",
      )
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "invalid_settings",
      problems: [
        {
          field: "review.model_family",
          message: expect.stringContaining("after an implementation on anthropic"),
        },
      ],
    });
    expect(store.project("dash")?.review).toBeUndefined();
  });

  test("a workflow whose reviews use a profile that can't meet it is refused", async () => {
    await open({}, withAgents({ reviewer: omac, plain: { argv: ["claude"] } }));
    await store.writeProjectSettings(
      "dash",
      (settings) => ({ ...settings, review: { model_family: "different" } }),
      "human",
    );
    const error = await store
      .writeWorkflow(
        "dash",
        {
          states: DEFAULT_WORKFLOW.states.map((state) => ({
            ...state,
            ...(state.on_enter
              ? {
                  on_enter: state.on_enter.map((e) =>
                    e.effect === "review" ? { ...e, profile: "plain" } : e,
                  ),
                }
              : {}),
          })),
        },
        "human",
        NOW,
      )
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "invalid_settings",
      problems: [
        {
          field: "review.model_family",
          message: expect.stringContaining("reviews with profile plain"),
        },
      ],
    });
  });

  test("a global config that leaves the project's policy unmet is refused", async () => {
    await open({}, withAgents({ reviewer: omac }));
    await store.writeProjectSettings(
      "dash",
      (settings) => ({ ...settings, review: { model_family: "different" } }),
      "human",
    );
    expect(store.workflowProblemsWith(withAgents({ reviewer: omac }))).toEqual([]);
    // Without the omac reviewer, the built-in one can't meet it.
    expect(store.workflowProblemsWith(POOL)).toEqual([
      {
        field: "review.model_family",
        message: expect.stringMatching(
          /^project dash: model_family = "different" can't be met for reviews with profile reviewer/,
        ),
      },
    ]);
  });
});

describe("project profiles against the pool (§7.11)", () => {
  test("a project's routed profile can't set --model in argv", async () => {
    await open({});
    await expect(
      store.writeProjectSettings(
        "dash",
        (settings) => ({
          ...settings,
          agents: { implementer: { argv: ["claude", "--model", "x"] } },
        }),
        "human",
      ),
    ).rejects.toThrow("the project settings are invalid");
  });
});
