/**
 * Starting runs and the dispatcher (§7.6), and submissions (§6.3
 * `has_submission`), with a temporary data folder and the fake runtime.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_WORKFLOW, type GlobalConfig, type Run } from "@herdr-board/core";
import { type ExecHandler, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService, READINESS_CHECK } from "../nodes/service.ts";
import { type NodeSpec, Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { Dispatcher } from "./dispatcher.ts";
import { agentEngineUrl } from "./engine-url.ts";
import { plainGit } from "./git.ts";
import { planDispatch } from "./placement.ts";
import { dispatchProfile, type StartRunResult, startRun } from "./start.ts";
import { SubmitError, submitRun, submitTarget } from "./submit.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const URL = "http://127.0.0.1:7317";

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

function ticketFile(key: string, fields: string[] = []): string {
  return [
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
  ].join("\n");
}

async function open(
  tickets: Record<string, string[]>,
  global: GlobalConfig = {},
  project = "",
): Promise<void> {
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n${project}`,
  );
  for (const [key, fields] of Object.entries(tickets)) {
    await writeFile(join(dir, `projects/dash/tickets/${key}.md`), ticketFile(key, fields));
  }
  store = await Store.open({ dataDir: dir, global, watch: false });
}

/** The fake runtime with a worker whose git does what checkout and submit ask. */
function fakeRuntime(topology: Topology, commits = 1, failOn?: string): FakeRuntime {
  return new FakeRuntime({ topology }).onExec(gitAnswers(commits, failOn));
}

/** Answers what checkout and submit ask of git on the node. */
function gitAnswers(commits = 1, failOn?: string): ExecHandler {
  return (_node, argv) => {
    const line = plainGit(argv).join(" ");
    if (failOn && line.includes(failOn)) return { code: 128, stderr: "fatal: no route" };
    if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
    if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
    if (line.includes("rev-parse --verify")) return { code: 1 };
    if (line.includes("rev-list --count")) return { stdout: `${commits}\n` };
    return {};
  };
}

function dispatcher(runtime: FakeRuntime, topology: Topology): Dispatcher {
  return new Dispatcher({
    store,
    runtime,
    nodes: new NodesService(topology, runtime, { now: () => NOW }),
    configDir,
    engineUrl: URL,
    now: () => NOW,
    onError: () => {},
    delivery: { timeoutMs: 200 },
  });
}

const single = Topology.fromConfig({});

describe("the dispatcher (§7.1–§7.6)", () => {
  test("starts runs in dispatch order up to the project's limit", async () => {
    await open(
      { "DASH-1": ["priority: 2"], "DASH-2": ["priority: 1"], "DASH-3": ["priority: 3"] },
      { max_agents: 2 },
    );
    const runtime = fakeRuntime(single);
    const results = await dispatcher(runtime, single).pass();
    expect(results.map((r) => [r.started, r.run.ticket])).toEqual([
      [true, "DASH-2"],
      [true, "DASH-1"],
    ]);
    expect(store.ticket("dash", "DASH-2")?.status).toBe("in_progress");
    expect(store.ticket("dash", "DASH-3")?.status).toBe("refined");
    expect(store.runs().map((r) => [r.ticket, r.state, r.node, r.terminal])).toEqual([
      ["DASH-2", "working", "self", "t1"],
      ["DASH-1", "working", "self", "t2"],
    ]);
    // A second pass starts nothing: the limit is reached and the others have runs.
    expect(await dispatcher(runtime, single).pass()).toEqual([]);
  });

  test("each run records its granted sets: default and the pre-approved ones, unenforced without a sandbox (§5.3, §7.12)", async () => {
    await open(
      { "DASH-1": ["permissions: [registries, { set: mail, by: human }]"] },
      {
        permissions: {
          registries: { network: ["registry.npmjs.org"] },
          mail: { network: ["smtp.example.com:587"] },
        },
      },
      '[permissions]\napproved = ["registries", "mail"]\n',
    );
    const [result] = await dispatcher(fakeRuntime(single), single).pass();
    expect(result?.started).toBe(true);
    expect(store.runs()[0]?.permissions).toEqual({
      sets: ["default", "registries", "mail"],
      pre_approved: ["registries", "mail"],
      enforced: false,
    });
  });

  test("starts on the control node by its configured name, with `[nodes.self] clone`", async () => {
    const topology = Topology.fromConfig({ nodes: { homelab: { roles: ["control", "worker"] } } });
    await open(
      { "DASH-1": [] },
      { nodes: { homelab: { roles: ["control", "worker"] } } },
      '[nodes.self]\nclone = "/srv/dash"\n',
    );
    const runtime = fakeRuntime(topology);
    const [result] = await dispatcher(runtime, topology).pass();
    expect(result?.run).toMatchObject({ node: "homelab", state: "working" });
    expect(
      runtime.callsOf("exec").some((c) => plainGit(c.argv).join(" ").includes("-C /srv/dash")),
    ).toBe(true);
  });

  test("a node's git_author is the run's git identity (§7.6)", async () => {
    const global: GlobalConfig = {
      nodes: {
        self: { roles: ["control", "worker"], git_author: "Board Agent <agent@example.com>" },
      },
    };
    const topology = Topology.fromConfig(global);
    await open({ "DASH-1": [] }, global);
    const runtime = fakeRuntime(topology);
    const [result] = await dispatcher(runtime, topology).pass();
    expect(result?.started).toBe(true);
    expect(runtime.callsOf("start")[0]?.options.env).toMatchObject({
      GIT_AUTHOR_NAME: "Board Agent",
      GIT_AUTHOR_EMAIL: "agent@example.com",
      GIT_COMMITTER_NAME: "Board Agent",
      GIT_COMMITTER_EMAIL: "agent@example.com",
      BOARD_TICKET: "DASH-1",
    });
  });

  test("without git_author, the run's environment leaves git's identity to the node", async () => {
    await open({ "DASH-1": [] });
    const runtime = fakeRuntime(single);
    await dispatcher(runtime, single).pass();
    const env = runtime.callsOf("start")[0]?.options.env ?? {};
    expect(Object.keys(env).filter((k) => /^GIT_(AUTHOR|COMMITTER)_/.test(k))).toEqual([]);
    // Every run's commits leave git's automatic gc off (§7.12).
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "gc.auto",
      GIT_CONFIG_VALUE_0: "0",
    });
  });

  test("no run starts on a node that isn't ready, until it is (§4.3)", async () => {
    await open({ "DASH-1": [] });
    let ready = false;
    const git = gitAnswers();
    const runtime = new FakeRuntime({ topology: single }).onExec((node, argv, options) =>
      argv[3] === READINESS_CHECK && !ready
        ? { stdout: "problem=git_identity\n" }
        : git(node, argv, options),
    );
    const d = dispatcher(runtime, single);
    expect(await d.pass()).toEqual([]);
    expect(runtime.callsOf("start")).toEqual([]);
    expect(store.ticket("dash", "DASH-1")?.status).toBe("refined");
    expect(inboxItems(store, NOW).map((i) => [i.kind, (i as { reason?: string }).reason])).toEqual([
      ["agent_stopped", "node not ready"],
    ]);
    ready = true;
    const [result] = await dispatcher(runtime, single).pass();
    expect(result?.started).toBe(true);
    expect(inboxItems(store, NOW).filter((i) => i.kind === "agent_stopped")).toEqual([]);
  });

  test("a checkout that fails fails the run with its error and leaves the ticket in progress", async () => {
    await open({ "DASH-1": [] });
    const runtime = fakeRuntime(single, 1, "fetch --prune");
    const [result] = (await dispatcher(runtime, single).pass()) as StartRunResult[];
    expect(result).toMatchObject({ started: false, run: { state: "failed" } });
    const run = store.runs()[0] as Run;
    expect(run.error).toContain(
      "fetch on self failed for the remote origin (git@example.com:example/dash.git)",
    );
    expect(run.error).toContain("fatal: no route");
    expect(run.ended_at).toBe(NOW.toISOString());
    expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
    expect(runtime.callsOf("start")).toEqual([]);
    expect(
      inboxItems(store, NOW).map((i) => [i.kind, i.ticket, (i as { reason?: string }).reason]),
    ).toContainEqual(["agent_stopped", "DASH-1", `the run failed: ${run.error}`]);
    // The failed run's token is revoked.
    expect(await Bun.file(join(dir, "runtime/runs.jsonl")).text()).toEndWith(
      `${JSON.stringify(run)}\n`,
    );
  });

  describe("BOARD_URL (§7.6)", () => {
    const nodes = {
      self: { roles: ["control" as const] },
      "gpu-box": { roles: ["worker" as const] },
    };
    const urlFor = (topology: Topology, publicUrl?: string) => (node: NodeSpec) =>
      agentEngineUrl(topology, node, { publicUrl, listenUrl: URL });

    test("a worker's run gets public_url, or its node's engine_url", async () => {
      const global = {
        default_node: "gpu-box",
        nodes,
        public_url: "https://homelab.example:7317/",
      };
      await open({ "DASH-1": [] }, global);
      const topology = Topology.fromConfig(global);
      const runtime = fakeRuntime(topology);
      const d = new Dispatcher({
        store,
        runtime,
        nodes: new NodesService(topology, runtime, { now: () => NOW }),
        configDir,
        engineUrl: urlFor(topology, global.public_url),
        now: () => NOW,
        onError: () => {},
      });
      const [result] = await d.pass();
      expect(result?.started).toBe(true);
      expect(runtime.callsOf("start")[0]?.options.env?.BOARD_URL).toBe(
        "https://homelab.example:7317",
      );
      const worker = topology.node("gpu-box");
      expect(
        agentEngineUrl(
          topology,
          { ...worker, engineUrl: "http://100.64.0.1:7317" },
          {
            publicUrl: global.public_url,
            listenUrl: URL,
          },
        ),
      ).toBe("http://100.64.0.1:7317");
    });

    test("a worker's run fails when the engine has only a loopback URL", async () => {
      const global = { default_node: "gpu-box", nodes };
      await open({ "DASH-1": [] }, global);
      const topology = Topology.fromConfig(global);
      const runtime = fakeRuntime(topology);
      const d = new Dispatcher({
        store,
        runtime,
        nodes: new NodesService(topology, runtime, { now: () => NOW }),
        configDir,
        engineUrl: urlFor(topology),
        now: () => NOW,
        onError: () => {},
      });
      const [result] = await d.pass();
      expect(result).toMatchObject({ started: false, run: { state: "failed", node: "gpu-box" } });
      expect(result?.run.error).toContain("can't reach the engine at http://127.0.0.1:7317");
      expect(result?.run.error).toContain("public_url");
      expect(runtime.callsOf("start")).toEqual([]);
      // The control node's own runs reach a loopback address.
      expect(agentEngineUrl(topology, topology.control, { listenUrl: URL })).toBe(URL);
    });
  });

  test("a `send` profile gets its task once the agent is idle", async () => {
    await open({ "DASH-1": [] }, { agents: { implementer: { argv: ["agent"], task: "send" } } });
    const runtime = fakeRuntime(single);
    const typed: string[] = [];
    runtime.program("agent", {
      start: (agent) => void agent.status("idle"),
      send: (_agent, text) => void typed.push(text),
    });
    const d = dispatcher(runtime, single);
    const [result] = await d.pass();
    expect(result?.started).toBe(true);
    expect(runtime.callsOf("start")[0]?.argv).toEqual(["agent"]);
    await d.delivered();
    expect(typed).toHaveLength(1);
    expect(typed[0]).toContain("board submit DASH-1");
    expect(store.runs()[0]?.state).toBe("working");
  });

  test("a `send` agent that never gets idle fails its run", async () => {
    await open({ "DASH-1": [] }, { agents: { implementer: { argv: ["agent"], task: "send" } } });
    const runtime = fakeRuntime(single);
    runtime.program("agent", { start: (agent) => void agent.status("working") });
    const d = dispatcher(runtime, single);
    await d.pass();
    await d.delivered();
    expect(store.runs()[0]).toMatchObject({ state: "failed" });
    expect(store.runs()[0]?.error).toContain("the task wasn't delivered");
  });

  test("runs pass after every change and stop with the dispatcher", async () => {
    await open({ "DASH-1": ["status: todo"] });
    const runtime = fakeRuntime(single);
    const d = dispatcher(runtime, single);
    d.start();
    await Bun.sleep(50);
    expect(store.runs()).toEqual([]);
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "refined" }), "human");
    const deadline = Date.now() + 2000;
    while (store.runs().length === 0 && Date.now() < deadline) await Bun.sleep(10);
    await d.stop();
    expect(store.runs()).toHaveLength(1);
    expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
  });
});

describe("a ticket that changes after it was planned", () => {
  test("cancels the run, leaves the ticket alone and revokes the token", async () => {
    await open({ "DASH-1": [] });
    const runtime = fakeRuntime(single);
    const nodes = new NodesService(single, runtime, { now: () => NOW });
    const plan = await planDispatch(
      store,
      store.project("dash") as NonNullable<ReturnType<Store["project"]>>,
      {
        topology: single,
        reachability: await nodes.check(),
        now: NOW,
      },
    );
    expect(plan.next?.ticket.key).toBe("DASH-1");
    // The person moves the ticket between the plan and the start.
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "cancelled" }), "human");

    const result = await startRun(
      { store, runtime, topology: single, configDir, engineUrl: URL, now: () => NOW },
      store.project("dash") as NonNullable<ReturnType<Store["project"]>>,
      plan.next as NonNullable<typeof plan.next>,
    );
    expect(result).toMatchObject({
      started: false,
      run: { state: "cancelled", ended_at: NOW.toISOString() },
    });
    expect((result as { reason: string }).reason).toContain("the ticket can't move");
    expect(store.ticket("dash", "DASH-1")?.status).toBe("cancelled");
    expect(store.runs()).toEqual([result.run]);
    expect(result.run.error).toBeUndefined();
    // Nothing ran on the node, and the run's token is gone from the file.
    expect(runtime.callsOf("exec").filter((c) => c.argv[3] !== READINESS_CHECK)).toEqual([]);
    expect(runtime.callsOf("start")).toEqual([]);
    const lines = (await Bun.file(join(dir, "runtime/runs.jsonl")).text()).trim().split("\n");
    expect(JSON.parse(lines[0] as string)).toHaveProperty("token_sha256");
    expect(JSON.parse(lines.at(-1) as string)).not.toHaveProperty("token_sha256");
    // A cancelled run raises nothing in the inbox.
    expect(inboxItems(store, NOW).filter((i) => i.ticket === "DASH-1")).toEqual([]);
  });
});

describe("a set asked for after the ticket was planned", () => {
  test("one that needs sign-off cancels the start, and the ticket waits; never runs without it (§7.12)", async () => {
    await open({ "DASH-1": [] }, { permissions: { mail: { network: ["smtp.example.com:587"] } } });
    const runtime = fakeRuntime(single);
    const nodes = new NodesService(single, runtime, { now: () => NOW });
    const project = () => store.project("dash") as NonNullable<ReturnType<Store["project"]>>;
    const plan = await planDispatch(store, project(), {
      topology: single,
      reachability: await nodes.check(),
      now: NOW,
    });
    expect(plan.next?.ticket.key).toBe("DASH-1");
    // The person asks for an elevated set between the plan and the start.
    await store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({ ...t, permissions: [{ set: "mail", by: "human" }] }),
      "human",
    );
    const result = await startRun(
      { store, runtime, topology: single, configDir, engineUrl: URL, now: () => NOW },
      project(),
      plan.next as NonNullable<typeof plan.next>,
    );
    expect(result).toMatchObject({ started: false, run: { state: "cancelled" } });
    expect((result as { reason: string }).reason).toContain(
      "permission set mail needs the person's sign-off",
    );
    expect(store.ticket("dash", "DASH-1")?.status).toBe("refined");
    expect(runtime.callsOf("start")).toEqual([]);
    // The next plan sees why it waits.
    const again = await planDispatch(store, project(), {
      topology: single,
      reachability: await nodes.check(),
      now: NOW,
    });
    expect(again.next).toBeUndefined();
  });

  test("one the project pre-approves is in the run's record", async () => {
    await open(
      { "DASH-1": [] },
      { permissions: { mail: { network: ["smtp.example.com:587"] } } },
      '[permissions]\napproved = ["mail"]\n',
    );
    const runtime = fakeRuntime(single);
    const nodes = new NodesService(single, runtime, { now: () => NOW });
    const project = () => store.project("dash") as NonNullable<ReturnType<Store["project"]>>;
    const plan = await planDispatch(store, project(), {
      topology: single,
      reachability: await nodes.check(),
      now: NOW,
    });
    await store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({ ...t, permissions: [{ set: "mail", by: "human" }] }),
      "human",
    );
    const result = await startRun(
      { store, runtime, topology: single, configDir, engineUrl: URL, now: () => NOW },
      project(),
      plan.next as NonNullable<typeof plan.next>,
    );
    expect(result.started).toBe(true);
    expect(store.run(result.run.id)?.permissions).toEqual({
      sets: ["default", "mail"],
      pre_approved: ["mail"],
      enforced: false,
    });
  });
});

describe("dispatchProfile", () => {
  test("the dispatch effect's profile, else implementer", () => {
    expect(dispatchProfile(DEFAULT_WORKFLOW, "in_progress")).toBe("implementer");
    expect(
      dispatchProfile(
        {
          states: [
            {
              id: "doing",
              name: "Doing",
              category: "active",
              on_enter: [{ effect: "dispatch", profile: "coder" }],
            },
          ],
        },
        "doing",
      ),
    ).toBe("coder");
    expect(dispatchProfile(DEFAULT_WORKFLOW, "refined")).toBe("implementer");
  });
});

describe("submissions (§7.6)", () => {
  test("submitTarget: the agent's has_submission transition, else one into a review state", () => {
    expect(submitTarget(DEFAULT_WORKFLOW, "in_progress")).toBe("agent_review");
    expect(submitTarget(DEFAULT_WORKFLOW, "refined")).toBeUndefined();
    expect(
      submitTarget(
        {
          states: [
            { id: "doing", name: "Doing", category: "active" },
            { id: "check", name: "Check", category: "review" },
          ],
          transitions: [{ from: "doing", to: "check", actor: ["agent"] }],
        },
        "doing",
      ),
    ).toBe("check");
  });

  async function started(): Promise<{ runtime: FakeRuntime; run: Run }> {
    await open({ "DASH-1": [], "DASH-2": [] }, { max_agents: 1 });
    const runtime = fakeRuntime(single, 3);
    await dispatcher(runtime, single).pass();
    return { runtime, run: store.runs()[0] as Run };
  }

  test("moves the ticket as the agent and records the submission once", async () => {
    const { runtime, run } = await started();
    const result = await submitRun(store, runtime, run, "DASH-1", "Done", NOW);
    expect(result.commits).toBe(3);
    expect(result.ticket.status).toBe("agent_review");
    expect(result.run).toMatchObject({ summary: "Done", submitted_at: NOW.toISOString() });
    const again = await submitRun(store, runtime, result.run, "DASH-1", "Again", NOW).catch(
      (e: unknown) => e,
    );
    expect(again).toBeInstanceOf(SubmitError);
    expect((again as SubmitError).code).toBe("already_submitted");
  });

  test("a run can't submit another ticket", async () => {
    const { runtime, run } = await started();
    const error = await submitRun(store, runtime, run, "DASH-2", "Done", NOW).catch(
      (e: unknown) => e,
    );
    expect((error as SubmitError).code).toBe("not_submittable");
    expect(store.ticket("dash", "DASH-2")?.status).toBe("refined");
  });

  test("a node that can't count the commits is reported, and nothing moves", async () => {
    const { run } = await started();
    const broken = fakeRuntime(single, 1, "rev-list");
    const error = await submitRun(store, broken, run, "DASH-1", "Done", NOW).catch(
      (e: unknown) => e,
    );
    expect((error as SubmitError).code).toBe("node_unavailable");
    expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
  });
});
