/**
 * Placement by capability (§4.3, §7.3): nodes declare capabilities, the
 * project, the ticket's `needs:` labels and the agent profiles add up to
 * what a run needs, and a ticket no node can take waits with a notice that
 * names what is missing. A temporary data folder and the fake runtime in
 * place of herdr-core.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { board } from "../views/board.ts";
import { inboxItems } from "../views/inbox.ts";
import { ticketDetail } from "../views/tickets.ts";
import { Dispatcher } from "./dispatcher.ts";
import {
  type PlanOptions,
  placeTicket,
  planDispatch,
  raiseNodeUnreachable,
  resolveNodeNotices,
  ticketCapacity,
  ticketRequirements,
  waitReason,
} from "./placement.ts";
import { placeProjectRun, planRequirements } from "./plan.ts";
import { planReview, type ReviewPlanOptions } from "./review.ts";
import { planRework } from "./rework.ts";
import { nodeAliases } from "./start.ts";

const NOW = new Date("2026-12-01T12:00:00Z");

/** homelab is the default; only laptop reaches the company's Bitbucket, and has mail. */
const GLOBAL: GlobalConfig = {
  default_node: "homelab",
  nodes: {
    self: { roles: ["control"] },
    homelab: { roles: ["worker"], capabilities: ["gpu"] },
    "gpu-box": { roles: ["worker"], capabilities: ["gpu", "company-vpn"], max_agents: 1 },
    laptop: {
      roles: ["worker"],
      capabilities: ["company-vpn", "bitbucket:company", "omac", "mail"],
    },
    phone: { roles: ["client"], capabilities: ["slack"] },
  },
};

function ticketFile(key: string, fields: string[] = [], status = "refined"): string {
  return [
    "---",
    `key: ${key}`,
    "type: task",
    `title: Ticket ${key}`,
    `status: ${status}`,
    ...fields,
    "created: 2026-11-30T10:00:00Z",
    "updated: 2026-11-30T10:00:00Z",
    "---",
    "## Description",
    "",
    "Do it.",
    "",
  ].join("\n");
}

function run(id: string, fields: Partial<Run>): Run {
  return {
    id,
    kind: "implement",
    project: "dash",
    ticket: null,
    profile: "implementer",
    node: "homelab",
    terminal: "t1",
    worktree: null,
    branch: null,
    state: "working",
    started_at: "2026-12-01T11:00:00Z",
    ended_at: null,
    ...fields,
  };
}

let dir: string;
let store: Store;
let topology: Topology;

beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await store?.close();
  await removeDir(dir);
});

interface Setup {
  project?: string;
  tickets: Record<string, string[]>;
  /** Tickets in another state than `refined`. */
  status?: Record<string, string>;
  runs?: Run[];
  global?: GlobalConfig;
}

async function open(setup: Setup): Promise<void> {
  const global = setup.global ?? GLOBAL;
  topology = Topology.fromConfig(global);
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n${setup.project ?? ""}`,
  );
  for (const [key, fields] of Object.entries(setup.tickets)) {
    await writeFile(
      join(dir, `projects/dash/tickets/${key}.md`),
      ticketFile(key, fields, setup.status?.[key]),
    );
  }
  if (setup.runs) {
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(
      join(dir, "runtime/runs.jsonl"),
      setup.runs.map((r) => `${JSON.stringify(r)}\n`).join(""),
    );
  }
  store = await Store.open({ dataDir: dir, global, watch: false });
}

function project() {
  return store.project("dash") as NonNullable<ReturnType<Store["project"]>>;
}

function ticket(key: string) {
  return store.ticket("dash", key) as NonNullable<ReturnType<Store["ticket"]>>;
}

/** The node check with the fake runtime, and plan options from it. */
async function nodes(configure: (runtime: FakeRuntime) => void = () => {}): Promise<PlanOptions> {
  const runtime = new FakeRuntime({ topology, now: () => NOW.getTime() });
  configure(runtime);
  const service = new NodesService(topology, runtime, { now: () => NOW });
  return { topology, reachability: await service.check(), now: NOW };
}

const stopped = () =>
  inboxItems(store, NOW)
    .filter((i) => i.kind === "agent_stopped")
    .map((i) => [i.ticket, i.reason]);

describe("requirements add up (§7.3)", () => {
  test("the project's requires, the ticket's needs: labels and the profiles' requires", async () => {
    await open({
      project: '[placement]\nrequires = ["company-vpn"]\n',
      tickets: { "DASH-1": ["labels: [backend, 'needs:mail', 'needs:company-vpn']"] },
      global: {
        ...GLOBAL,
        agents: {
          implementer: { argv: ["claude"], requires: ["omac"] },
          reviewer: { argv: ["claude"], requires: ["bitbucket:company"] },
          planner: { argv: ["claude"], requires: ["slack"] },
        },
      },
    });
    expect(ticketRequirements(store, project(), ticket("DASH-1"))).toEqual([
      "company-vpn",
      "mail",
      "omac",
      "bitbucket:company",
    ]);
    // Planning: the project's and the planner's.
    expect(planRequirements(store, project())).toEqual(["company-vpn", "slack"]);
  });

  test("a planning run goes where the project's and the planner's requirements hold", async () => {
    await open({
      project: '[placement]\nrequires = ["company-vpn"]\n',
      tickets: {},
      global: { ...GLOBAL, agents: { planner: { argv: ["claude"], requires: ["mail"] } } },
    });
    const placed = placeTicket(
      topology,
      store,
      project(),
      { labels: [] },
      (await nodes()).reachability,
      { requires: planRequirements(store, project()) },
    );
    expect(placed).toMatchObject({ ok: true, node: { name: "laptop" } });
  });

  test("without requirements, placement is as before: the default node", async () => {
    await open({ tickets: { "DASH-1": [] } });
    const options = await nodes();
    expect(ticketRequirements(store, project(), ticket("DASH-1"))).toEqual([]);
    expect(
      placeTicket(topology, store, project(), ticket("DASH-1"), options.reachability),
    ).toMatchObject({ ok: true, node: { name: "homelab" }, choice: { source: "global" } });
  });
});

describe("placing by capability (§7.3)", () => {
  test("the default node when it has them, else the first worker that has them all", async () => {
    await open({
      tickets: {
        "DASH-1": ["labels: ['needs:gpu']"],
        "DASH-2": ["labels: ['needs:company-vpn']"],
        "DASH-3": ["labels: ['needs:company-vpn', 'needs:mail']"],
      },
    });
    const options = await nodes();
    const place = (key: string) =>
      placeTicket(topology, store, project(), ticket(key), options.reachability);
    expect(place("DASH-1")).toMatchObject({ ok: true, node: { name: "homelab" } });
    expect(place("DASH-2")).toMatchObject({
      ok: true,
      node: { name: "gpu-box" },
      choice: { node: "gpu-box", source: "capability" },
    });
    expect(place("DASH-3")).toMatchObject({ ok: true, node: { name: "laptop" } });
  });

  test("a project's requirement holds for every ticket of the project", async () => {
    await open({
      project: '[placement]\nrequires = ["bitbucket:company"]\n',
      tickets: { "DASH-1": [] },
    });
    const plan = await planDispatch(store, project(), await nodes());
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-1" }, node: { name: "laptop" } });
  });

  test("a profile's requirement holds for its runs", async () => {
    await open({
      tickets: { "DASH-1": [] },
      global: { ...GLOBAL, agents: { implementer: { argv: ["claude"], requires: ["omac"] } } },
    });
    const plan = await planDispatch(store, project(), await nodes());
    expect(plan.next).toMatchObject({ node: { name: "laptop" } });
  });

  test("a capable worker with room comes before a full one", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['needs:company-vpn']"] },
      runs: [run("a", { ticket: "DASH-9", node: "gpu-box" })],
    });
    const plan = await planDispatch(store, project(), await nodes());
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-1" }, node: { name: "laptop" } });
    expect(ticketCapacity(store, topology, project(), ticket("DASH-1"))).toBe(true);
  });

  test("a capable worker whose agent is signed in comes before one where it isn't (§7.8)", async () => {
    await open({
      project: '[placement]\nrequires = ["company-vpn"]\n',
      tickets: { "DASH-1": [], "DASH-2": [] },
      status: { "DASH-2": "agent_review" },
    });
    const options = await nodes();
    for (const node of options.reachability?.nodes ?? []) {
      if (node.node === "gpu-box") node.logins = [{ agent: "claude", state: "expired" }];
    }
    const plan = await planDispatch(store, project(), options);
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-1" }, node: { name: "laptop" } });
    // A review without a worktree, a planning run and a chat choose the same way.
    expect(planReview(store, project(), options)).toMatchObject({
      ticket: { key: "DASH-2" },
      node: { name: "laptop" },
    });
    for (const [kind, profile] of [
      ["plan", "planner"],
      ["chat", "chat"],
    ] as const) {
      const placed = placeProjectRun(
        { store, topology, reachability: options.reachability, now: () => NOW },
        project(),
        kind,
        profile,
      );
      expect(placed.node.name).toBe("laptop");
    }
  });

  test("a signed-out notice stays while its run would go there, and goes once it can go elsewhere (§7.8)", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['needs:company-vpn']"] },
    });
    const options = await nodes();
    const logins = (node: string, state: "expired" | "valid") => {
      const view = options.reachability?.nodes.find((n) => n.node === node);
      if (view) view.logins = [{ agent: "claude", state }];
    };
    logins("gpu-box", "expired");
    logins("laptop", "expired");
    const reason = "agent signed out: claude on gpu-box";
    await raiseNodeUnreachable(store, project(), ticket("DASH-1"), NOW, reason);
    await resolveNodeNotices(store, topology, options.reachability);
    expect(stopped()).toEqual([["DASH-1", reason]]);
    logins("laptop", "valid");
    await resolveNodeNotices(store, topology, options.reachability);
    expect(stopped()).toEqual([]);
  });

  test("when every capable worker is full, the ticket waits without a notice", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['needs:gpu', 'needs:company-vpn']"] },
      runs: [run("a", { ticket: "DASH-9", node: "gpu-box" })],
    });
    const plan = await planDispatch(store, project(), await nodes());
    expect(plan.next).toBeUndefined();
    expect(plan.skipped).toEqual([
      { ticket: "DASH-1", reason: "node gpu-box's limit of 1 agent is reached" },
    ]);
    expect(stopped()).toEqual([]);
    expect(ticketCapacity(store, topology, project(), ticket("DASH-1"))).toBe(
      "node gpu-box's limit of 1 agent is reached",
    );
  });

  test("a client node's capabilities don't count: it takes no runs", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:slack']"] } });
    expect(
      placeTicket(topology, store, project(), ticket("DASH-1"), (await nodes()).reachability),
    ).toMatchObject({ ok: false, reason: "needs slack: no node has it" });
  });
});

describe("a ticket no node can take waits with a notice (§7.3)", () => {
  test("no node has the capability: the inbox item names it", async () => {
    await open({
      tickets: {
        "DASH-1": ["priority: 1", "labels: ['needs:printer']"],
        "DASH-2": ["priority: 2"],
      },
    });
    const plan = await planDispatch(store, project(), await nodes());
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-2" }, node: { name: "homelab" } });
    expect(plan.skipped).toEqual([
      {
        ticket: "DASH-1",
        reason: "no worker has what the ticket needs: needs printer: no node has it",
      },
    ]);
    expect(ticket("DASH-1").status).toBe("refined");
    expect(stopped()).toEqual([["DASH-1", "needs printer: no node has it"]]);
    // Once.
    await planDispatch(store, project(), { ...(await nodes()), now: new Date(NOW.getTime() + 1) });
    expect(store.inbox().notices).toHaveLength(1);
  });

  test("each capability exists, but no node has them all", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:gpu', 'needs:mail']"] } });
    await planDispatch(store, project(), await nodes());
    expect(stopped()).toEqual([["DASH-1", "needs gpu and mail: no node has them all"]]);
  });

  test("the only node that has it is unreachable, then back", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:mail']"] } });
    const down = await nodes((runtime) => runtime.machine("laptop", "unreachable"));
    const plan = await planDispatch(store, project(), down);
    expect(plan.next).toBeUndefined();
    expect(stopped()).toEqual([["DASH-1", "needs mail: laptop has it but is unreachable"]]);

    // Back: the run starts there, and the notice goes.
    const up = await planDispatch(store, project(), await nodes());
    expect(up.next).toMatchObject({ node: { name: "laptop" } });
    expect(stopped()).toEqual([]);
  });

  test("several capable nodes, none of which can take runs", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:company-vpn']"] } });
    await planDispatch(
      store,
      project(),
      await nodes((runtime) => {
        runtime.machine("laptop", "unreachable");
        runtime.machine("gpu-box", "unreachable");
      }),
    );
    expect(stopped()).toEqual([
      ["DASH-1", "needs company-vpn: gpu-box and laptop have it but are unreachable"],
    ]);
  });

  test("a capable node that isn't ready", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:mail']"] } });
    await planDispatch(
      store,
      project(),
      await nodes((runtime) =>
        runtime.onExec((node) => (node === "laptop" ? { stdout: "problem=board_missing\n" } : {})),
      ),
    );
    expect(stopped()).toEqual([["DASH-1", "needs mail: laptop has it but isn't ready"]]);
  });

  test("before the first node check, it waits without a notice", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:mail']"] } });
    const plan = await planDispatch(store, project(), {
      topology,
      reachability: undefined,
      now: NOW,
    });
    expect(plan.next).toBeUndefined();
    expect(store.inbox().notices ?? []).toEqual([]);
  });

  test("while a capable node hasn't been checked yet, it waits without a notice", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:company-vpn']"] } });
    const options = await nodes((runtime) => runtime.machine("gpu-box", "unreachable"));
    // A check that has seen gpu-box (down) but not yet laptop, which may still take the run.
    const partial = options.reachability as NonNullable<PlanOptions["reachability"]>;
    const reachability = { ...partial, nodes: partial.nodes.filter((n) => n.node !== "laptop") };
    expect(placeTicket(topology, store, project(), ticket("DASH-1"), reachability)).toMatchObject({
      ok: false,
      unchecked: true,
    });
    expect(waitReason(store, topology, project(), ticket("DASH-1"), reachability)).toBe(
      "unchecked",
    );
    const plan = await planDispatch(store, project(), { ...options, reachability });
    expect(plan.next).toBeUndefined();
    expect(store.inbox().notices ?? []).toEqual([]);

    // Once laptop has been seen, the run goes there.
    expect((await planDispatch(store, project(), options)).next).toMatchObject({
      node: { name: "laptop" },
    });
  });

  test("a default node that has every capability but isn't a worker says so", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['needs:gpu']"] },
      global: {
        ...GLOBAL,
        nodes: { ...GLOBAL.nodes, homelab: { roles: ["client"], capabilities: ["gpu"] } },
      },
    });
    const plan = await planDispatch(store, project(), await nodes());
    expect(plan.next).toBeUndefined();
    expect(plan.skipped).toEqual([{ ticket: "DASH-1", reason: "node homelab isn't a worker" }]);
    expect(stopped()).toEqual([["DASH-1", "node isn't a worker"]]);
    expect(ticketDetail(store, project(), ticket("DASH-1")).node_warning).toBe(
      "node isn't a worker",
    );
  });

  test("a node: label still pins the node, and is refused when it lacks a requirement", async () => {
    await open({
      project: '[placement]\nrequires = ["company-vpn"]\n',
      tickets: {
        "DASH-1": ["labels: ['node:homelab']"],
        "DASH-2": ["labels: ['node:gpu-box']"],
      },
    });
    const options = await nodes();
    expect(
      placeTicket(topology, store, project(), ticket("DASH-2"), options.reachability),
    ).toMatchObject({ ok: true, node: { name: "gpu-box" }, choice: { source: "label" } });
    const plan = await planDispatch(store, project(), options);
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-2" } });
    expect(plan.skipped).toEqual([{ ticket: "DASH-1", reason: "node homelab lacks company-vpn" }]);
    expect(stopped()).toEqual([
      ["DASH-1", "needs company-vpn: homelab (its node: label) lacks it"],
    ]);
  });

  test("the notice goes when the ticket no longer needs what's missing", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:printer']"] } });
    const options = await nodes();
    await planDispatch(store, project(), options);
    expect(stopped()).toHaveLength(1);
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, labels: [] }), "human");
    expect(waitReason(store, topology, project(), ticket("DASH-1"), options.reachability)).toBe(
      undefined,
    );
    const plan = await planDispatch(store, project(), options);
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-1" }, node: { name: "homelab" } });
    expect(stopped()).toEqual([]);
  });
});

describe("the views say why a ticket waits (§3.1, §7.3)", () => {
  test("the card's node_warning and the ticket's", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['needs:printer']"], "DASH-2": [] } });
    await planDispatch(store, project(), await nodes());
    const cards = board(store, project(), NOW).lanes.flatMap((l) => Object.values(l.cells).flat());
    expect(cards.find((c) => c.key === "DASH-1")?.node_warning).toBe(
      "needs printer: no node has it",
    );
    expect(ticketDetail(store, project(), ticket("DASH-1")).node_warning).toBe(
      "needs printer: no node has it",
    );
    expect(ticketDetail(store, project(), ticket("DASH-2")).node_warning).toBeNull();
  });
});

describe("review and rework runs go where the worktree is (§7.3, §8)", () => {
  test("a review waits, with a notice, when the worktree's node lacks the reviewer's requirement", async () => {
    await open({
      tickets: { "DASH-1": [] },
      status: { "DASH-1": "agent_review" },
      runs: [
        run("a", {
          ticket: "DASH-1",
          node: "homelab",
          state: "submitted",
          submitted_at: "2026-12-01T11:30:00Z",
          ended_at: "2026-12-01T11:30:00Z",
        }),
      ],
      global: { ...GLOBAL, agents: { reviewer: { argv: ["claude"], requires: ["mail"] } } },
    });
    const options = await nodes();
    const waiting: NonNullable<ReviewPlanOptions["waiting"]> = [];
    expect(planReview(store, project(), { ...options, waiting })).toBeUndefined();
    expect(waiting.map((w) => [w.ticket.key, w.reason])).toEqual([
      ["DASH-1", "needs mail: homelab, where its worktree is, lacks it"],
    ]);
    expect(waitReason(store, topology, project(), ticket("DASH-1"), options.reachability)).toBe(
      "needs mail: homelab, where its worktree is, lacks it",
    );
  });

  test("a review on a worktree node that has everything starts there", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['needs:mail']"] },
      status: { "DASH-1": "agent_review" },
      runs: [
        run("a", {
          ticket: "DASH-1",
          node: "laptop",
          state: "submitted",
          submitted_at: "2026-12-01T11:30:00Z",
          ended_at: "2026-12-01T11:30:00Z",
        }),
      ],
    });
    const next = planReview(store, project(), await nodes());
    expect(next).toMatchObject({ ticket: { key: "DASH-1" }, node: { name: "laptop" } });
  });

  test("a rework run waits when the worktree's node lacks a capability added since", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['needs:mail']"] },
      status: { "DASH-1": "in_progress" },
      runs: [
        run("a", {
          ticket: "DASH-1",
          node: "homelab",
          state: "submitted",
          submitted_at: "2026-12-01T11:00:00Z",
          ended_at: "2026-12-01T11:00:00Z",
        }),
        run("r", {
          kind: "review",
          ticket: "DASH-1",
          node: "homelab",
          state: "submitted",
          started_at: "2026-12-01T11:10:00Z",
          submitted_at: "2026-12-01T11:20:00Z",
          ended_at: "2026-12-01T11:20:00Z",
        }),
      ],
    });
    await store.addReview(
      "dash",
      "DASH-1",
      (round) => ({
        ticket: "DASH-1",
        round,
        run: "r",
        profile: "reviewer",
        base: "main@3f2c1a0",
        head: "board/DASH-1@9e8d7b6",
        verdict: "reject",
        risk: "med",
        criteria: [],
        findings: [{ severity: "major", title: "Off by one" }],
        submitted: "2026-12-01T11:20:00Z",
      }),
      "agent:r",
    );
    const options = await nodes();
    const waiting: NonNullable<ReviewPlanOptions["waiting"]> = [];
    expect(planRework(store, project(), { ...options, waiting })).toBeUndefined();
    expect(waiting.map((w) => [w.ticket.key, w.reason])).toEqual([
      ["DASH-1", "needs mail: homelab, where its worktree is, lacks it"],
    ]);

    // Without the label, the rework run starts on the worktree's node.
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, labels: [] }), "human");
    expect(planRework(store, project(), options)).toMatchObject({
      ticket: { key: "DASH-1" },
      node: { name: "homelab" },
    });
  });
});

describe("a dispatcher pass raises the review's notice (§7.3, §8.2)", () => {
  test("it reaches the inbox, is kept while it holds, and goes when it no longer does", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['needs:mail']"] },
      status: { "DASH-1": "agent_review" },
      runs: [
        run("a", {
          ticket: "DASH-1",
          node: "homelab",
          state: "submitted",
          submitted_at: "2026-12-01T11:30:00Z",
          ended_at: "2026-12-01T11:30:00Z",
        }),
      ],
    });
    const configDir = join(dir, "config");
    await mkdir(configDir, { recursive: true });
    const runtime = new FakeRuntime({ topology, now: () => NOW.getTime() });
    const service = new NodesService(topology, runtime, { now: () => NOW });
    const errors: unknown[] = [];
    const dispatcher = new Dispatcher({
      store,
      runtime,
      nodes: service,
      configDir,
      engineUrl: "http://127.0.0.1:7317",
      now: () => NOW,
      onError: (error) => errors.push(error),
      delivery: { timeoutMs: 200 },
    });
    const reason = "needs mail: homelab, where its worktree is, lacks it";

    expect(await dispatcher.pass()).toEqual([]);
    expect(errors).toEqual([]);
    // Written to runtime/inbox.json, not only to the store's memory.
    const file = JSON.parse(await Bun.file(join(dir, "runtime/inbox.json")).text());
    expect(file.notices).toMatchObject([
      { kind: "agent_stopped", ticket: "DASH-1", status: "agent_review", reason },
    ]);
    expect(stopped()).toEqual([["DASH-1", reason]]);

    // A second pass keeps it, and raises it only once.
    await dispatcher.pass();
    expect(store.inbox().notices).toHaveLength(1);
    const reachability = service.latest();
    expect(await resolveNodeNotices(store, topology, reachability, "dash")).toBe(0);

    // Without the label, its reason no longer holds: it goes.
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, labels: [] }), "human");
    expect(await resolveNodeNotices(store, topology, reachability, "dash")).toBe(1);
    expect(stopped()).toEqual([]);
    await dispatcher.stop();
  });
});

describe("the clone path of a run placed for its capabilities (§7.5)", () => {
  test("the default node's [nodes.*] entry isn't an alias of another node", async () => {
    await open({ tickets: {} });
    const laptop = topology.node("laptop");
    expect(nodeAliases(topology, laptop, "homelab")).toEqual([]);
    // `self` still names the control node.
    const control = Topology.fromConfig({
      nodes: { homelab: { roles: ["control", "worker"] } },
    });
    expect(nodeAliases(control, control.node("homelab"), "self")).toEqual(["self"]);
  });
});
