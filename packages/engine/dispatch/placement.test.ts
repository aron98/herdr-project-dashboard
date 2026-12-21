/**
 * Node choice, capacity and the unreachable-node notice (§7.1–§7.4), with a
 * temporary data folder and the fake runtime in place of herdr-core.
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
import { inboxItems } from "../views/inbox.ts";
import {
  capacityFor,
  NODE_NOT_READY,
  NODE_UNREACHABLE,
  type PlanOptions,
  placeTicket,
  planDispatch,
  resolveNodeNotices,
  ticketCapacity,
  ticketRequirements,
} from "./placement.ts";

const NOW = new Date("2026-12-01T12:00:00Z");

const GLOBAL: GlobalConfig = {
  nodes: {
    self: { roles: ["control", "worker"] },
    "gpu-box": { roles: ["worker"], max_agents: 2 },
    homelab: { roles: ["worker"] },
    relay: { roles: ["worker"] },
    laptop: { roles: ["client"] },
  },
};
const topology = Topology.fromConfig(GLOBAL);

function ticketFile(key: string, fields: string[] = []): string {
  return [
    "---",
    `key: ${key}`,
    "type: task",
    `title: Ticket ${key}`,
    "status: refined",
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
    node: "self",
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
  runs?: Run[];
  global?: GlobalConfig;
}

async function open(setup: Setup): Promise<void> {
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n${setup.project ?? ""}`,
  );
  // Another project, whose runs share the nodes.
  await mkdir(join(dir, "projects/web/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/web/project.toml"),
    'name = "Web"\nkey_prefix = "WEB"\nrepo = "git@example.com:example/web.git"\n',
  );
  for (const [key, fields] of Object.entries(setup.tickets)) {
    await writeFile(join(dir, `projects/dash/tickets/${key}.md`), ticketFile(key, fields));
  }
  if (setup.runs) {
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(
      join(dir, "runtime/runs.jsonl"),
      setup.runs.map((r) => `${JSON.stringify(r)}\n`).join(""),
    );
  }
  store = await Store.open({ dataDir: dir, global: setup.global ?? GLOBAL, watch: false });
}

function project() {
  return store.project("dash") as NonNullable<ReturnType<Store["project"]>>;
}

function ticket(key: string) {
  return store.ticket("dash", key) as NonNullable<ReturnType<Store["ticket"]>>;
}

/** The runtime, its node check, and plan options from it. */
async function nodes(configure: (runtime: FakeRuntime) => void = () => {}) {
  const runtime = new FakeRuntime({ topology, now: () => NOW.getTime() });
  configure(runtime);
  const service = new NodesService(topology, runtime, { now: () => NOW });
  const options: PlanOptions = { topology, reachability: await service.check(), now: NOW };
  return { runtime, options };
}

describe("choosing the node (§7.3)", () => {
  test("the ticket's first node: label wins over the defaults", async () => {
    await open({
      project: 'default_node = "homelab"\n',
      tickets: { "DASH-1": ["labels: [backend, 'node:gpu-box', 'node:relay']"] },
      global: { ...GLOBAL, default_node: "relay" },
    });
    const { options } = await nodes();
    const placed = placeTicket(topology, store, project(), ticket("DASH-1"), options.reachability);
    expect(placed).toMatchObject({
      ok: true,
      node: { name: "gpu-box" },
      choice: { source: "label" },
    });
  });

  test("the project's default_node, then the global one, then self", async () => {
    await open({ project: 'default_node = "homelab"\n', tickets: { "DASH-1": [] } });
    const { options } = await nodes();
    expect(
      placeTicket(topology, store, project(), ticket("DASH-1"), options.reachability),
    ).toMatchObject({ ok: true, node: { name: "homelab" }, choice: { source: "project" } });

    await store.close();
    await removeDir(dir);
    dir = await tempDir();
    await open({ tickets: { "DASH-1": [] }, global: { ...GLOBAL, default_node: "relay" } });
    expect(
      placeTicket(topology, store, project(), ticket("DASH-1"), options.reachability),
    ).toMatchObject({ ok: true, node: { name: "relay" }, choice: { source: "global" } });

    await store.close();
    await removeDir(dir);
    dir = await tempDir();
    await open({ tickets: { "DASH-1": [] } });
    expect(
      placeTicket(topology, store, project(), ticket("DASH-1"), options.reachability),
    ).toMatchObject({
      ok: true,
      node: { name: "self" },
      choice: { node: "self", source: "global" },
    });
  });

  test("an unknown node, a node that isn't a worker, an unreachable one", async () => {
    await open({
      tickets: {
        "DASH-1": ["labels: ['node:nowhere']"],
        "DASH-2": ["labels: ['node:laptop']"],
        "DASH-3": ["labels: ['node:gpu-box']"],
        "DASH-4": ["labels: ['node:homelab']"],
      },
    });
    const { options } = await nodes((runtime) => {
      runtime.machine("gpu-box", "unreachable", "connection refused");
      runtime.forgetMachine("homelab");
    });
    const place = (key: string) =>
      placeTicket(topology, store, project(), ticket(key), options.reachability);
    expect(place("DASH-1")).toMatchObject({
      ok: false,
      message: "no node named nowhere in the config",
    });
    expect(place("DASH-2")).toMatchObject({ ok: false, message: "node laptop isn't a worker" });
    expect(place("DASH-3")).toMatchObject({
      ok: false,
      node: "gpu-box",
      message: "machine gpu-box is unreachable: connection refused",
    });
    expect(place("DASH-4")).toMatchObject({ ok: false, node: "homelab" });
    // Before any check, no worker is known to be reachable.
    expect(placeTicket(topology, store, project(), ticket("DASH-3"), undefined)).toMatchObject({
      ok: false,
      message: "node gpu-box hasn't been checked yet",
    });
  });
});

describe("capacity (§7.4)", () => {
  test("implementation runs per project: max_agents, 3 by default", async () => {
    await open({
      tickets: { "DASH-1": [] },
      runs: [
        run("a", { ticket: "DASH-7" }),
        run("b", { ticket: "DASH-8" }),
        run("c", { kind: "plan", ticket: null }),
        run("d", { project: "web", ticket: "WEB-1" }),
      ],
    });
    expect(capacityFor(store, topology, project(), "implement", "self")).toBe(
      "the project's limit of 3 agents is reached",
    );
  });

  test("a project's max_agents overrides the global one", async () => {
    await open({
      project: "max_agents = 5\n",
      tickets: { "DASH-1": [] },
      runs: [run("a", { ticket: "DASH-7" }), run("b", { ticket: "DASH-8" })],
      global: { ...GLOBAL, max_agents: 1 },
    });
    expect(capacityFor(store, topology, project(), "implement", "self")).toBe(true);
  });

  test("review runs per project: max_reviewers, 2 by default", async () => {
    await open({
      tickets: { "DASH-1": [] },
      runs: [
        run("a", { kind: "review", ticket: "DASH-7" }),
        run("b", { kind: "review", ticket: "DASH-8" }),
      ],
    });
    expect(capacityFor(store, topology, project(), "review", "self")).toBe(
      "the project's limit of 2 reviewers is reached",
    );
    expect(capacityFor(store, topology, project(), "implement", "self")).toBe(true);
  });

  test("runs per node count every project; self and the control node's name are one node", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['node:gpu-box']"] },
      runs: [
        run("a", { project: "web", ticket: "WEB-1", node: "gpu-box" }),
        run("b", { project: "web", ticket: "WEB-2", node: "gpu-box", kind: "review" }),
      ],
    });
    expect(ticketCapacity(store, topology, project(), ticket("DASH-1"))).toBe(
      "node gpu-box's limit of 2 agents is reached",
    );
    expect(capacityFor(store, topology, project(), "implement", "homelab")).toBe(true);
  });

  test("a removed project's unfinished runs count nowhere (§7.4)", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['node:gpu-box']"] },
      runs: [
        run("a", { project: "web", ticket: "WEB-1", node: "gpu-box" }),
        // The project "gone" was removed; its run keeps its state.
        run("b", { project: "gone", ticket: "GONE-1", node: "gpu-box" }),
      ],
    });
    expect(store.run("b")?.state).toBe("working");
    expect(ticketCapacity(store, topology, project(), ticket("DASH-1"))).toBe(true);
  });
});

describe("planDispatch (§7.1–§7.4)", () => {
  test("the first ready ticket in order, on its node", async () => {
    await open({
      tickets: {
        "DASH-1": ["priority: 3"],
        "DASH-2": ["priority: 1", "labels: ['node:gpu-box']"],
        "DASH-3": ["priority: 1", "agent: never"],
      },
    });
    const { options } = await nodes();
    const plan = await planDispatch(store, project(), options);
    expect(plan.full).toBeUndefined();
    expect(plan.skipped).toEqual([]);
    expect(plan.next).toMatchObject({
      ticket: { key: "DASH-2" },
      to: "in_progress",
      node: { name: "gpu-box" },
    });
  });

  test("an unreachable node: the ticket stays ready and raises agent_stopped once", async () => {
    await open({
      tickets: {
        "DASH-1": ["priority: 1", "labels: ['node:gpu-box']"],
        "DASH-2": ["priority: 2"],
      },
    });
    const { options } = await nodes((runtime) => runtime.machine("gpu-box", "unreachable"));
    const plan = await planDispatch(store, project(), options);
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-2" }, node: { name: "self" } });
    expect(plan.skipped).toEqual([{ ticket: "DASH-1", reason: "machine gpu-box is unreachable" }]);
    expect(ticket("DASH-1").status).toBe("refined");

    const stopped = () => inboxItems(store, NOW).filter((i) => i.kind === "agent_stopped");
    expect(stopped()).toMatchObject([
      { project: "dash", ticket: "DASH-1", reason: NODE_UNREACHABLE },
    ]);
    // Again: no second item.
    await planDispatch(store, project(), { ...options, now: new Date(NOW.getTime() + 30_000) });
    expect(store.inbox().notices).toHaveLength(1);
    expect(stopped()).toHaveLength(1);
  });

  test("a node that isn't ready: the ticket waits with a 'node not ready' notice until it is (§4.3)", async () => {
    await open({
      tickets: {
        "DASH-1": ["priority: 1", "labels: ['node:gpu-box']"],
        "DASH-2": ["priority: 2"],
      },
    });
    // gpu-box has no board on its PATH.
    const missing = (runtime: FakeRuntime) =>
      // Other nodes answer as the fake runtime does by default: ready.
      runtime.onExec((node) => (node === "gpu-box" ? { stdout: "problem=board_missing\n" } : {}));
    const { options } = await nodes(missing);
    const plan = await planDispatch(store, project(), options);
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-2" }, node: { name: "self" } });
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]?.reason).toStartWith("not ready: board isn't on the PATH");
    const stopped = () => inboxItems(store, NOW).filter((i) => i.kind === "agent_stopped");
    expect(stopped()).toMatchObject([{ ticket: "DASH-1", reason: NODE_NOT_READY }]);
    expect(
      placeTicket(topology, store, project(), ticket("DASH-1"), options.reachability),
    ).toMatchObject({ ok: false, unchecked: false, notReady: true });

    // Unreachable now: the notice says so instead.
    const down = await nodes((runtime) => missing(runtime.machine("gpu-box", "unreachable")));
    await planDispatch(store, project(), down.options);
    expect(stopped()).toMatchObject([{ ticket: "DASH-1", reason: NODE_UNREACHABLE }]);

    // Fixed: the ticket starts there, and the notice goes.
    const fixed = await nodes();
    const next = await planDispatch(store, project(), fixed.options);
    expect(next.next).toMatchObject({ ticket: { key: "DASH-1" }, node: { name: "gpu-box" } });
    expect(stopped()).toEqual([]);
  });

  test("before the first node check, the ticket waits without a notice", async () => {
    await open({ tickets: { "DASH-1": ["labels: ['node:gpu-box']"] } });
    const plan = await planDispatch(store, project(), {
      topology,
      reachability: undefined,
      now: NOW,
    });
    expect(plan.next).toBeUndefined();
    expect(plan.skipped).toEqual([
      { ticket: "DASH-1", reason: "node gpu-box hasn't been checked yet" },
    ]);
    expect(store.inbox().notices ?? []).toEqual([]);
    expect(placeTicket(topology, store, project(), ticket("DASH-1"), undefined)).toMatchObject({
      ok: false,
      unchecked: true,
    });
  });

  test("the notice is resolved when the node is reachable again, and raised again next spell", async () => {
    await open({
      tickets: {
        "DASH-1": ["labels: ['node:gpu-box']"],
        "DASH-2": ["labels: ['node:gpu-box']", "priority: 4"],
      },
      runs: [
        run("a", { project: "web", ticket: "WEB-1", node: "gpu-box" }),
        run("b", { project: "web", ticket: "WEB-2", node: "gpu-box" }),
      ],
    });
    const stopped = () =>
      inboxItems(store, NOW)
        .filter((i) => i.kind === "agent_stopped")
        .map((i) => i.ticket);
    const down = await nodes((runtime) => runtime.machine("gpu-box", "unreachable"));
    await planDispatch(store, project(), down.options);
    expect(stopped()).toEqual(["DASH-1", "DASH-2"]);

    // Back, but full: the tickets wait, and the inbox no longer says unreachable.
    const up = await nodes();
    const plan = await planDispatch(store, project(), up.options);
    expect(plan.skipped.map((s) => s.reason)).toEqual([
      "node gpu-box's limit of 2 agents is reached",
      "node gpu-box's limit of 2 agents is reached",
    ]);
    expect(store.inbox().notices).toEqual([]);
    expect(stopped()).toEqual([]);

    // A new spell raises it again, once.
    const later = new Date(NOW.getTime() + 60_000);
    await planDispatch(store, project(), { ...down.options, now: later });
    await planDispatch(store, project(), { ...down.options, now: later });
    expect(store.inbox().notices?.map((n) => [n.ticket, n.since])).toEqual([
      ["DASH-1", later.toISOString()],
      ["DASH-2", later.toISOString()],
    ]);
  });

  test("resolveNodeNotices keeps notices of other projects, unloadable tickets and still-down nodes", async () => {
    await open({
      tickets: { "DASH-1": ["labels: ['node:gpu-box']"], "DASH-2": ["labels: ['node:homelab']"] },
    });
    const notice = (p: string, key: string) => ({
      kind: "agent_stopped" as const,
      project: p,
      ticket: key,
      status: "refined",
      reason: NODE_UNREACHABLE,
      since: NOW.toISOString(),
    });
    await store.writeInbox({
      notices: [
        notice("dash", "DASH-1"),
        notice("dash", "DASH-2"),
        notice("dash", "DASH-9"),
        notice("web", "WEB-1"),
      ],
      dismissed: [],
    });
    const { options } = await nodes((runtime) => runtime.machine("homelab", "unreachable"));
    expect(await resolveNodeNotices(store, topology, undefined)).toBe(0);
    expect(await resolveNodeNotices(store, topology, options.reachability, "dash")).toBe(1);
    expect(store.inbox().notices?.map((n) => n.ticket)).toEqual(["DASH-2", "DASH-9", "WEB-1"]);
  });

  test("a full node: the ticket waits, others go elsewhere", async () => {
    await open({
      tickets: {
        "DASH-1": ["priority: 1", "labels: ['node:gpu-box']"],
        "DASH-2": ["priority: 2"],
      },
      runs: [
        run("a", { project: "web", ticket: "WEB-1", node: "gpu-box" }),
        run("b", { project: "web", ticket: "WEB-2", node: "gpu-box" }),
      ],
    });
    const { options } = await nodes();
    const plan = await planDispatch(store, project(), options);
    expect(plan.skipped).toEqual([
      { ticket: "DASH-1", reason: "node gpu-box's limit of 2 agents is reached" },
    ]);
    expect(plan.next?.ticket.key).toBe("DASH-2");
    expect(store.inbox().notices).toEqual([]);
  });

  test("a full project: nothing starts", async () => {
    await open({
      project: "max_agents = 1\n",
      tickets: { "DASH-1": [], "DASH-2": [] },
      runs: [run("a", { ticket: "DASH-1" })],
    });
    const { options } = await nodes();
    const plan = await planDispatch(store, project(), options);
    expect(plan).toEqual({
      next: undefined,
      skipped: [],
      full: "the project's limit of 1 agent is reached",
    });
  });

  test("tickets that aren't ready are left out", async () => {
    await open({
      tickets: {
        "DASH-1": ["depends_on: [DASH-2]"],
        "DASH-2": [],
        "DASH-3": [],
      },
      runs: [run("a", { ticket: "DASH-2" })],
    });
    const { options } = await nodes();
    const plan = await planDispatch(store, project(), options);
    expect(plan.next?.ticket.key).toBe("DASH-3");
    expect(plan.skipped).toEqual([]);
  });
});

describe("permission sets in dispatch (§7.1, §7.3, §7.12)", () => {
  const withSets: GlobalConfig = {
    ...GLOBAL,
    nodes: { ...GLOBAL.nodes, homelab: { roles: ["worker"], capabilities: ["mail"] } },
    permissions: {
      registries: { network: ["registry.npmjs.org"] },
      mail: { skills: ["mail"], requires: ["mail"] },
    },
  };
  const homelabTopology = Topology.fromConfig(withSets);

  test("a ticket asking only for pre-approved sets dispatches; others wait for sign-off or an unknown set", async () => {
    await open({
      global: withSets,
      project: '[permissions]\napproved = ["registries"]\n',
      tickets: {
        "DASH-1": ["priority: 1", "permissions: [mail]"],
        "DASH-2": ["priority: 1", "permissions: [gpu]"],
        "DASH-3": ["priority: 2", "permissions: [registries]"],
      },
    });
    const { options } = await nodes();
    const plan = await planDispatch(store, project(), options);
    expect(plan.skipped).toEqual([]);
    expect(plan.next).toMatchObject({ ticket: { key: "DASH-3" }, node: { name: "self" } });
  });

  test("a set's requires adds to the ticket's requirements, approved or not", async () => {
    await open({ global: withSets, tickets: { "DASH-1": ["permissions: [mail]"] } });
    expect(ticketRequirements(store, project(), ticket("DASH-1"))).toEqual(["mail"]);
    const runtime = new FakeRuntime({ topology: homelabTopology, now: () => NOW.getTime() });
    const service = new NodesService(homelabTopology, runtime, { now: () => NOW });
    const placed = placeTicket(
      homelabTopology,
      store,
      project(),
      ticket("DASH-1"),
      await service.check(),
    );
    expect(placed).toMatchObject({ ok: true, node: { name: "homelab" } });
  });

  test("default's requires reaches placement for every ticket, asking or not", async () => {
    const withDefault: GlobalConfig = {
      ...withSets,
      permissions: { ...withSets.permissions, default: { requires: ["mail"] } },
    };
    const topology = Topology.fromConfig(withDefault);
    await open({ global: withDefault, tickets: { "DASH-1": [] } });
    expect(ticketRequirements(store, project(), ticket("DASH-1"))).toEqual(["mail"]);
    const runtime = new FakeRuntime({ topology, now: () => NOW.getTime() });
    const service = new NodesService(topology, runtime, { now: () => NOW });
    const placed = placeTicket(topology, store, project(), ticket("DASH-1"), await service.check());
    expect(placed).toMatchObject({ ok: true, node: { name: "homelab" } });
  });
});
