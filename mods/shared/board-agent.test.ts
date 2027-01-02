import { describe, expect, test } from "bun:test";
import { RUN_STATES } from "@herdr-board/core";
import { agentReachable as coreRule, offersAgent } from "@herdr-board/core/run-actions";
import {
  agentReachable,
  CONNECT_HINT,
  findRun,
  goToAgent,
  nativeAddress,
  peekCommand,
  projectNames,
  runsPath,
  SpaceNamer,
  spaceRenames,
} from "./board-agent.js";

const RUN = {
  id: "r_1",
  ticket: "DASH-42",
  terminal: "gpu-box/t7",
  state: "working" as const,
};

function labels(run: string, ticket = "DASH-42", project = "dash") {
  return {
    "board.run": run,
    "board.ticket": ticket,
    "board.project": project,
    "herdr.space": `board-${project}`,
    "herdr.tab": ticket,
  };
}

describe("go to agent (§7.10)", () => {
  test("focuses the terminal natively when the app shows it as an agent", () => {
    const app = {
      terminals: [{ address: "gpu-box/t7", labels: labels("r_1") }],
      agents: [{ address: "gpu-box/t7" }],
    };
    expect(goToAgent(RUN, app)).toEqual({
      kind: "native",
      address: "gpu-box/t7",
      command: { name: "agent.focus", args: { terminal: "gpu-box/t7" } },
    });
  });

  test("finds the terminal by its board.run label under the app's own machine names", () => {
    // The engine's control node says `t7`; this app reaches it as `homelab/t7`.
    const run = { ...RUN, terminal: "t7" };
    const app = {
      terminals: [
        { address: "homelab/t3", labels: labels("r_other") },
        { address: "homelab/t7", labels: labels("r_1") },
      ],
      agents: [{ address: "homelab/t3" }, { address: "homelab/t7" }],
    };
    expect(nativeAddress(run, app)).toBe("homelab/t7");
    expect(goToAgent(run, app)).toMatchObject({ kind: "native", address: "homelab/t7" });
  });

  test("falls back to the run's address when no terminal carries the label", () => {
    const app = { terminals: [], agents: [{ address: "gpu-box/t7" }] };
    expect(nativeAddress(RUN, app)).toBe("gpu-box/t7");
  });

  test("a labelled terminal the app doesn't list as an agent isn't native", () => {
    const app = { terminals: [{ address: "gpu-box/t7", labels: labels("r_1") }], agents: [] };
    expect(nativeAddress(RUN, app)).toBeNull();
  });

  test("attaches through the engine when the app doesn't know the worker", () => {
    for (const state of ["working", "blocked", "starting"] as const) {
      expect(goToAgent({ ...RUN, state }, { terminals: [], agents: [] })).toEqual({
        kind: "attach",
        command: {
          name: "terminal.open",
          args: { argv: ["board", "attach", "DASH-42", "--run", "r_1"], place: "right" },
        },
        hint: CONNECT_HINT,
      });
    }
    expect(CONNECT_HINT).toContain("board nodes connect");
  });

  test("can't reach a run without a terminal, a finished one, or one without a ticket", () => {
    const none = { terminals: [], agents: [] };
    expect(goToAgent({ ...RUN, terminal: null, state: "starting" }, none)).toMatchObject({
      kind: "none",
      reason: "The run is still starting.",
    });
    expect(goToAgent({ ...RUN, state: "stopped" }, none)).toMatchObject({
      kind: "none",
      reason: expect.stringContaining("stopped"),
    });
    expect(goToAgent({ ...RUN, ticket: null }, none)).toMatchObject({ kind: "none" });
  });

  test("attaches to a stopped run whose agent rests and may have asked (§7.8)", () => {
    const none = { terminals: [], agents: [] };
    const rested = { ...RUN, state: "stopped", rested: true } as const;
    expect(goToAgent(rested, none)).toMatchObject({
      kind: "attach",
      command: { args: { argv: ["board", "attach", "DASH-42", "--run", "r_1"] } },
    });
    // A planning run has no key to attach by: the ways out are named.
    expect(goToAgent({ ...rested, ticket: null }, none)).toMatchObject({
      kind: "none",
      reason: expect.stringContaining("board nodes connect"),
    });
  });

  test("the mods' rule is the core's, and what an inbox item offers can be reached", () => {
    const none = { terminals: [], agents: [] };
    for (const state of RUN_STATES) {
      for (const terminal of ["t7", null]) {
        for (const rested of [{ rested: true }, {}] as const) {
          const run = { ...RUN, state, terminal, ...rested };
          expect(agentReachable(run)).toBe(coreRule(run));
          expect(goToAgent(run, none).kind).toBe(coreRule(run) ? "attach" : "none");
        }
      }
    }
    for (const rested of [{ rested: true }, {}] as const) {
      for (const [kind, state] of [
        ["agent_blocked", "blocked"],
        ["agent_stopped", "stopped"],
      ] as const) {
        const reached = goToAgent({ ...RUN, state, ...rested }, none).kind !== "none";
        expect(offersAgent({ kind, run: RUN.id, ...rested })).toBe(reached);
      }
    }
  });

  test("a finished run's terminal the app still shows is focused natively", () => {
    const app = { terminals: [], agents: [{ address: "gpu-box/t7" }] };
    expect(goToAgent({ ...RUN, state: "submitted" }, app)).toMatchObject({ kind: "native" });
  });

  test("peeks only at a terminal the app shows", () => {
    expect(peekCommand(RUN, { terminals: [], agents: [{ address: "gpu-box/t7" }] })).toEqual({
      name: "terminal.peek",
      args: { terminal: "gpu-box/t7" },
    });
    expect(peekCommand(RUN, { terminals: [], agents: [] })).toBeNull();
  });

  test("finds a run among a ticket's runs", () => {
    expect(runsPath("DASH-42")).toBe("/v1/tickets/DASH-42/runs");
    const answer = { runs: [{ id: "r_0" }, { id: "r_1", state: "working" }] };
    expect(findRun(answer, "r_1")).toBe(answer.runs[1] as never);
    expect(findRun(answer, "r_9")).toBeUndefined();
    expect(findRun({}, "r_1")).toBeUndefined();
    expect(findRun(null, "r_1")).toBeUndefined();
  });
});

describe("naming run spaces and tabs (§7.6)", () => {
  const names = new Map([["dash", "Dashboard"]]);

  function app(spaceNamed = false, tabNamed = false) {
    return {
      terminals: [
        { address: "gpu-box/t7", labels: labels("r_1") },
        { address: "gpu-box/t8", labels: labels("r_2", "DASH-43") },
        { address: "t1", labels: {} },
      ],
      panes: [
        { terminal: "gpu-box/t7", tab: "gpu-box/tab1" },
        { terminal: "gpu-box/t8", tab: "gpu-box/tab2" },
        { terminal: "t1", tab: "tab9" },
      ],
      spaces: [
        {
          id: "gpu-box/s1",
          name: "dev",
          named: spaceNamed,
          tabs: [
            { id: "gpu-box/tab1", name: "1", named: tabNamed },
            { id: "gpu-box/tab2", name: "2", named: false },
          ],
        },
        { id: "s9", name: "home", named: false, tabs: [{ id: "tab9", name: "1", named: false }] },
      ],
    };
  }

  test("names the space after the project and each tab after its ticket", () => {
    expect(spaceRenames(app(), names)).toEqual([
      { name: "tab.rename", args: { id: "gpu-box/tab1", name: "DASH-42" } },
      { name: "tab.rename", args: { id: "gpu-box/tab2", name: "DASH-43" } },
      { name: "space.rename", args: { id: "gpu-box/s1", name: "Dashboard" } },
    ]);
  });

  test("keeps names someone gave", () => {
    expect(spaceRenames(app(true, true), names)).toEqual([
      { name: "tab.rename", args: { id: "gpu-box/tab2", name: "DASH-43" } },
    ]);
  });

  test("uses the slug while the project's name isn't known", () => {
    expect(spaceRenames(app(false, true), new Map())).toContainEqual({
      name: "space.rename",
      args: { id: "gpu-box/s1", name: "dash" },
    });
  });

  test("leaves a tab with several tickets and a space with several projects alone", () => {
    const mixed = app();
    mixed.panes[1] = { terminal: "gpu-box/t8", tab: "gpu-box/tab1" };
    mixed.terminals[1] = { address: "gpu-box/t8", labels: labels("r_2", "OPS-1", "ops") };
    expect(spaceRenames(mixed, names)).toEqual([]);
  });

  test("does nothing without run terminals", () => {
    expect(spaceRenames({ terminals: [], panes: [], spaces: [] }, names)).toEqual([]);
  });

  test("a view sends each rename once", () => {
    const namer = new SpaceNamer();
    expect(namer.next(app(), names)).toHaveLength(3);
    expect(namer.next(app(), names)).toEqual([]);
  });

  test("reads project names", () => {
    expect(
      projectNames({ projects: [{ slug: "dash", name: "Dashboard" }, { slug: 3 }, null] }),
    ).toEqual(new Map([["dash", "Dashboard"]]));
    expect(projectNames(undefined)).toEqual(new Map());
  });
});
