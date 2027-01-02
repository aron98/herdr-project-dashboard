import { describe, expect, test } from "bun:test";
import type { Review } from "../model/review.ts";
import type { Run } from "../model/run.ts";
import type { Ticket } from "../model/ticket.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  capabilityList,
  chooseNode,
  combineRequirements,
  missingCapabilities,
  nodeLabel,
  type ReadinessContext,
  readiness,
  readyTickets,
  runCapacity,
  ticketBrief,
  ticketNeeds,
} from "./index.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const context: ReadinessContext = {
  workflow: DEFAULT_WORKFLOW,
  now: NOW,
  maxRounds: 3,
  humanReview: "risk",
};

function ticket(key: string, fields: Partial<Ticket> = {}): Ticket {
  return {
    key,
    type: "task",
    title: `Ticket ${key}`,
    status: "refined",
    created: "2026-11-01T00:00:00Z",
    updated: "2026-11-01T00:00:00Z",
    body: "## Description\n\nDo it.\n",
    ...fields,
  };
}

function run(fields: Partial<Run> = {}): Run {
  return {
    id: "r_1",
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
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

describe("readiness (§7.1)", () => {
  test("a refined leaf ticket whose guards hold is ready, for in_progress", () => {
    expect(readiness(ticket("DASH-1"), [ticket("DASH-1")], [], context)).toEqual({
      ready: true,
      to: "in_progress",
    });
  });

  test("a ticket with children isn't a leaf", () => {
    const all = [ticket("DASH-1", { type: "story" }), ticket("DASH-2", { parent: "DASH-1" })];
    expect(readiness(all[0] as Ticket, all, [], context)).toEqual({
      ready: false,
      reason: "it has child tickets",
    });
  });

  test("agent: never", () => {
    const t = ticket("DASH-1", { agent: "never" });
    expect(readiness(t, [t], [], context)).toMatchObject({ ready: false });
  });

  test("an outsider's issue isn't ready until it is accepted, whatever the workflow allows", () => {
    // No triage state: agents start work straight from the first todo state.
    const states = DEFAULT_WORKFLOW.states.filter((s) => s.id !== "triage");
    const start = { from: "todo", to: "in_progress", actor: ["agent" as const] };
    const workflow = { ...DEFAULT_WORKFLOW, states, transitions: [start] };
    const t = ticket("DASH-1", { status: "todo" });
    expect(readiness(t, [t], [], { ...context, workflow })).toMatchObject({ ready: true });
    for (const from_outside of ["waiting", "unknown"] as const) {
      const theirs = { ...t, from_outside };
      expect(readiness(theirs, [theirs], [], { ...context, workflow })).toEqual({
        ready: false,
        reason:
          "someone outside [sync] people wrote it on GitHub: read it, then move it or accept it",
      });
      // Nor from the state agents start from in the default workflow.
      const refined = ticket("DASH-1", { from_outside });
      expect(readiness(refined, [refined], [], context)).toMatchObject({ ready: false });
    }
    const done = ticket("DASH-1", { from_outside: "accepted" });
    expect(readiness(done, [done], [], context)).toMatchObject({ ready: true });
  });

  test("an unfinished run blocks; a finished one doesn't", () => {
    const t = ticket("DASH-1");
    expect(readiness(t, [t], [run()], context)).toEqual({
      ready: false,
      reason: "it has an unfinished run",
    });
    const ended = run({ state: "failed", ended_at: "2026-12-01T11:30:00Z" });
    expect(readiness(t, [t], [ended], context)).toMatchObject({ ready: true });
  });

  test("guards other than capacity must hold: dependencies and not_before", () => {
    const dep = ticket("DASH-2", { status: "in_progress" });
    const t = ticket("DASH-1", { depends_on: ["DASH-2"] });
    expect(readiness(t, [t, dep], [], context)).toEqual({
      ready: false,
      reason: "waiting for DASH-2",
    });
    const later = ticket("DASH-1", { not_before: "2026-12-05T00:00:00Z" });
    expect(readiness(later, [later], [], context)).toMatchObject({ ready: false });
    const done = { ...dep, status: "done" };
    expect(readiness(t, [t, done], [], context)).toMatchObject({ ready: true });
  });

  test("a state without an agent transition to an active state isn't ready", () => {
    for (const status of ["todo", "triage", "in_progress", "human_review", "done"]) {
      const t = ticket("DASH-1", { status });
      expect(readiness(t, [t], [], context)).toMatchObject({ ready: false });
    }
  });
});

describe("readyTickets (§7.2)", () => {
  test("only ready tickets, in dispatch order", () => {
    const all = [
      ticket("DASH-1", { priority: 3 }),
      ticket("DASH-2", { priority: 1 }),
      ticket("DASH-3", { status: "todo", priority: 1 }),
      ticket("DASH-4", { priority: 2 }),
      ticket("DASH-5", { priority: 2, depends_on: ["DASH-1"] }),
    ];
    expect(readyTickets(all, [], context).map((r) => [r.ticket.key, r.to])).toEqual([
      ["DASH-2", "in_progress"],
      ["DASH-4", "in_progress"],
      ["DASH-1", "in_progress"],
    ]);
  });
});

describe("chooseNode (§7.3)", () => {
  test("the first node: label wins", () => {
    const t = { labels: ["backend", "node:gpu-box", "node:homelab"] };
    expect(nodeLabel(t)).toBe("gpu-box");
    expect(chooseNode(t, { default_node: "server" }, { default_node: "homelab" })).toEqual({
      node: "gpu-box",
      source: "label",
    });
  });

  test("then the project's default_node, then the global one, then self", () => {
    expect(chooseNode({}, { default_node: "server" }, { default_node: "homelab" })).toEqual({
      node: "server",
      source: "project",
    });
    expect(chooseNode({ labels: ["backend"] }, {}, { default_node: "homelab" })).toEqual({
      node: "homelab",
      source: "global",
    });
    expect(chooseNode({}, {}, undefined)).toEqual({ node: "self", source: "global" });
  });
});

describe("runCapacity (§7.4)", () => {
  const limits = { maxAgents: 2, maxReviewers: 1, nodeMaxAgents: 3 };

  test("implementation and planning runs count against max_agents", () => {
    const runs = [run({ id: "a" }), run({ id: "b", kind: "plan", ticket: null })];
    expect(runCapacity("implement", "dash", "self", runs, limits)).toBe(
      "the project's limit of 2 agents is reached",
    );
    expect(runCapacity("plan", "dash", "self", runs, limits)).not.toBe(true);
    expect(runCapacity("implement", "web", "self", runs, limits)).toBe(true);
  });

  test("review runs count against max_reviewers only", () => {
    const runs = [run({ id: "a", kind: "review" })];
    expect(runCapacity("review", "dash", "self", runs, limits)).toBe(
      "the project's limit of 1 reviewer is reached",
    );
    expect(runCapacity("implement", "dash", "self", runs, limits)).toBe(true);
  });

  test("the node's max_agents counts every project's runs on it", () => {
    const runs = [
      run({ id: "a", project: "web", node: "gpu-box" }),
      run({ id: "b", project: "api", node: "gpu-box", kind: "review" }),
      run({ id: "c", project: "docs", node: "gpu-box" }),
      run({ id: "d", project: "docs", node: "self" }),
    ];
    expect(runCapacity("implement", "dash", "gpu-box", runs, limits)).toBe(
      "node gpu-box's limit of 3 agents is reached",
    );
    expect(runCapacity("implement", "dash", "self", runs, limits)).toBe(true);
    expect(runCapacity("implement", "dash", undefined, runs, limits)).toBe(true);
    expect(
      runCapacity("implement", "dash", "gpu-box", runs, { ...limits, nodeMaxAgents: undefined }),
    ).toBe(true);
  });

  test("a chat run takes no place and needs none", () => {
    const chats = ["a", "b", "c"].map((id) => run({ id, kind: "chat", ticket: null }));
    expect(runCapacity("implement", "dash", "self", chats, limits)).toBe(true);
    const full = ["d", "e", "f"].map((id) => run({ id }));
    expect(runCapacity("implement", "dash", "self", full, limits)).not.toBe(true);
    expect(runCapacity("chat", "dash", "self", full, limits)).toBe(true);
  });

  test("finished runs don't count", () => {
    const runs = [
      run({ id: "a", state: "submitted", ended_at: "2026-12-01T11:30:00Z" }),
      run({ id: "b", state: "stopped", ended_at: "2026-12-01T11:30:00Z" }),
    ];
    expect(runCapacity("implement", "dash", "self", runs, { ...limits, maxAgents: 1 })).toBe(true);
  });
});

describe("ticketBrief (§7.5)", () => {
  test("the ticket, its dependencies' titles and the latest review's findings", () => {
    const review: Pick<Review, "round" | "verdict" | "findings" | "criteria"> = {
      round: 2,
      verdict: "reject",
      criteria: [
        { text: "It answers 200", met: true },
        { text: "It is documented", met: false, evidence: "no docs" },
      ],
      findings: [
        { severity: "major", title: "Wrong status", file: "api.ts", line: 4, detail: "Use 200." },
      ],
    };
    const brief = ticketBrief({
      ticket: ticket("DASH-3", { depends_on: ["DASH-1", "DASH-9"], labels: ["node:gpu-box"] }),
      project: { slug: "dash", name: "Dashboard" },
      branch: "board/DASH-3",
      dependencies: [
        { key: "DASH-1", title: "Add a store", status: "done" },
        { key: "DASH-9", title: null, status: null },
      ],
      review,
    });
    expect(brief).toBe(`# DASH-3: Ticket DASH-3

- Project: Dashboard (dash)
- Type: task
- Labels: node:gpu-box
- Branch: board/DASH-3

## Description

Do it.

## Dependencies

- DASH-1: Add a store (done)
- DASH-9 (no such ticket)

## Latest review (round 2: reject)

Criteria not met:

- It is documented: no docs

Findings:

- [major] Wrong status (api.ts:4)
  Use 200.
`);
  });

  test("without dependencies or a review, only the ticket", () => {
    const brief = ticketBrief({
      ticket: ticket("DASH-1"),
      project: { slug: "dash", name: "Dashboard" },
      branch: "board/DASH-1",
      dependencies: [],
    });
    expect(brief).not.toContain("## Dependencies");
    expect(brief).not.toContain("## Latest review");
    expect(brief.endsWith("Do it.\n")).toBe(true);
  });

  test("a review run's brief names the submitted commit and the diff (§8.2)", () => {
    const brief = ticketBrief({
      ticket: ticket("DASH-1"),
      project: { slug: "dash", name: "Dashboard" },
      branch: "board/DASH-1",
      dependencies: [],
      diff: { base: "3f2c1a0", head: "9e8d7b6" },
    });
    expect(brief).toContain(
      "- Branch: board/DASH-1\n- Commit: 9e8d7b6\n- Diff: `git diff 3f2c1a0 9e8d7b6`\n",
    );
  });
});

describe("capabilities (§7.3)", () => {
  test("a ticket's needs: labels, in order", () => {
    expect(
      ticketNeeds({ labels: ["backend", "needs:company-vpn", "node:gpu-box", "needs:mail"] }),
    ).toEqual(["company-vpn", "mail"]);
    expect(ticketNeeds({})).toEqual([]);
  });

  test("requirements add up, each once", () => {
    expect(combineRequirements(["a", "b"], undefined, ["b", "c"], [])).toEqual(["a", "b", "c"]);
    expect(combineRequirements()).toEqual([]);
  });

  test("what a node lacks", () => {
    expect(missingCapabilities(["a", "c"], ["a", "b", "c", "d"])).toEqual(["b", "d"]);
    expect(missingCapabilities(undefined, ["a"])).toEqual(["a"]);
    expect(missingCapabilities(undefined, [])).toEqual([]);
  });

  test("a list for a message", () => {
    expect(capabilityList(["a"])).toBe("a");
    expect(capabilityList(["a", "b"])).toBe("a and b");
    expect(capabilityList(["a", "b", "c"])).toBe("a, b and c");
  });
});
