import { describe, expect, test } from "bun:test";
import type { Health, UpdateHealth } from "@herdr-board/core";
import { healthView, type NodeAnswer, nodeRows, when } from "./settings.ts";

const NOW = new Date(2026, 11, 3, 12, 0);

function health(overrides: Partial<Health> = {}): Health {
  return {
    status: "ok",
    version: "0.11.0",
    started_at: new Date(2026, 11, 3, 8, 5).toISOString(),
    node_reachability: "checked",
    nodes_checked_at: new Date(2026, 11, 3, 11, 59).toISOString(),
    problems: { invalid_files: [], unreachable_nodes: [] },
    ...overrides,
  };
}

function node(overrides: Partial<NodeAnswer> = {}): NodeAnswer {
  return {
    node: "self",
    roles: ["control", "worker"],
    runtime: null,
    max_agents: null,
    reachable: true,
    state: "connected",
    message: null,
    running_agents: 1,
    chat_agents: 0,
    finished_agents: 0,
    ssh: null,
    ...overrides,
  };
}

describe("healthView", () => {
  test("an engine without problems", () => {
    expect(healthView(health(), NOW)).toEqual({
      tone: "ok",
      status: "Running, no problems",
      version: "0.11.0",
      since: "08:05 today",
      nodes: "Nodes last checked 11:59 today.",
      updates: null,
      problems: [],
    });
  });

  test("a degraded engine lists invalid files and unreachable nodes", () => {
    const view = healthView(
      health({
        status: "degraded",
        problems: {
          invalid_files: [
            {
              path: "projects/dash/tickets/DASH-7.md",
              message: "unknown state",
              field: "status",
              line: 4,
            },
            { path: "config.toml", message: "not TOML" },
          ],
          unreachable_nodes: [{ node: "gpu-box", message: "machine gpu-box is unreachable" }],
          stopped_parts: [{ part: "issue sync", message: "disk full" }],
        },
      }),
      NOW,
    );
    expect(view.tone).toBe("bad");
    expect(view.status).toBe("Running with 4 problems");
    expect(view.problems).toEqual([
      "projects/dash/tickets/DASH-7.md (field status, line 4): unknown state",
      "config.toml: not TOML",
      "Node gpu-box: machine gpu-box is unreachable",
      "The engine's issue sync didn't start (it keeps trying): disk full",
    ]);
  });

  test("the update state in words (§4.6)", () => {
    const updates = (update: Partial<UpdateHealth>) =>
      healthView(
        health({
          update: {
            channel: "stable",
            can_switch: true,
            state: "idle",
            available: null,
            previous: null,
            failed: [],
            last: null,
            ...update,
          },
        }),
        NOW,
      ).updates;
    expect(updates({})).toBe("No newer release known (channel stable)");
    expect(updates({ channel: "off", available: "0.14.0" })).toBe(
      "0.14.0 is available (channel off)",
    );
    expect(updates({ available: "0.14.0", failed: ["0.14.0"] })).toBe(
      "The update to 0.14.0 failed (channel stable)",
    );
    // An engine that can't switch never tried: an old mark says nothing.
    expect(updates({ available: "0.14.0", failed: ["0.14.0"], can_switch: false })).toBe(
      "0.14.0 is available (channel stable)",
    );
    expect(updates({ available: "0.14.0", state: "ready" })).toBe(
      "0.14.0 is downloaded and verified (channel stable)",
    );
    const last = {
      result: "updated" as const,
      from: "0.13.0",
      to: "0.14.0",
      at: new Date(2026, 11, 3, 8, 5).toISOString(),
      reason: null,
    };
    expect(updates({ last })).toBe("Updated to 0.14.0 08:05 today (channel stable)");
  });

  test("nodes not checked yet", () => {
    const view = healthView(health({ node_reachability: "unknown", nodes_checked_at: null }), NOW);
    expect(view.nodes).toBe("The nodes haven't been checked yet.");
  });
});

describe("nodeRows", () => {
  test("reachable, unreachable, connecting; agents with and without a limit", () => {
    const rows = nodeRows({
      checked_at: NOW.toISOString(),
      running_agents_error: null,
      nodes: [
        node(),
        node({
          node: "gpu-box",
          roles: ["worker"],
          runtime: "gpu",
          max_agents: 4,
          reachable: false,
          state: "unreachable",
          message: "machine gpu is unreachable: run hc machine add",
          running_agents: 4,
          finished_agents: 3,
        }),
        node({
          node: "server",
          roles: ["worker"],
          runtime: "server",
          reachable: false,
          state: "connecting",
        }),
        node({ node: "odd", reachable: false, state: "something_new", finished_agents: null }),
      ],
    });
    expect(rows.map((r) => [r.node, r.tone, r.state, r.agents, r.machine])).toEqual([
      ["self", "ok", "Connected", "1 running", null],
      ["gpu-box", "bad", "Unreachable", "4 of 4 running, 3 finished and still open", "gpu"],
      ["server", "warn", "Connecting", "1 running", null],
      ["odd", "bad", "something_new", "1 running", null],
    ]);
    expect(rows[0]?.roles).toBe("control, worker");
    expect(rows[1]?.message).toBe("machine gpu is unreachable: run hc machine add");
  });

  test("a node being checked, one not ready, and one herdr-core doesn't know", () => {
    const rows = nodeRows({
      checked_at: NOW.toISOString(),
      running_agents_error: null,
      nodes: [
        node({ node: "gpu-box", check_pending: true, reachable: false, state: "unknown" }),
        node({ node: "server", ready: false, problems: ["not ready: no git"], warnings: ["old"] }),
        node({ node: "homelab", reachable: false, state: "unknown", runtime: "homelab" }),
      ],
    });
    expect(rows.map((r) => [r.node, r.tone, r.state])).toEqual([
      ["gpu-box", "warn", "checking…"],
      ["server", "warn", "Connected, not ready"],
      ["homelab", "bad", "Unknown to herdr-core"],
    ]);
    expect(rows[0]?.hint).toBeNull();
    expect(rows[1]?.problems).toEqual(["not ready: no git", "old"]);
    expect(rows[2]?.hint).toBe(
      "Run hc machine add homelab on the control node to add it to herdr-core.",
    );
  });
});

test("when: today, yesterday, a date, another year", () => {
  expect(when(new Date(2026, 11, 3, 9, 7).toISOString(), NOW)).toBe("09:07 today");
  expect(when(new Date(2026, 11, 2, 23, 0).toISOString(), NOW)).toBe("23:00 yesterday");
  expect(when(new Date(2026, 10, 1, 8, 0).toISOString(), NOW)).toBe("1 Nov 08:00");
  expect(when(new Date(2025, 0, 9, 8, 0).toISOString(), NOW)).toBe("9 Jan 2025 08:00");
  expect(when("not a time", NOW)).toBe("not a time");
});
