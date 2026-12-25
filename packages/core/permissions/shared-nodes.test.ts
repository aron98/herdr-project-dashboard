import { expect, test } from "bun:test";
import type { AgentProfile } from "../model/config.ts";
import {
  sharedNodes as compare,
  type NodeUser,
  nodeUse,
  projectNodes,
  sharedNodeMark,
  sharedNodeWarnings,
} from "./shared-nodes.ts";

const omac: AgentProfile = { argv: ["claude"], sandbox: "omac", task: "send" };
const none: AgentProfile = { argv: ["claude"], sandbox: "none" };
const sandboxed = { implementer: omac, reviewer: omac, planner: omac, chat: omac };
const workflow = { states: [] };
const user = (slug: string, more: Partial<NodeUser> = {}): NodeUser => ({
  slug,
  workflow,
  agents: sandboxed,
  ...more,
});

const sharedNodes = (
  project: NodeUser,
  projects: NodeUser[],
  global: undefined,
  nameOf?: (node: string) => string,
) =>
  compare(
    nodeUse(project, global, nameOf),
    projects.map((p) => nodeUse(p, global, nameOf)),
  );

test("a project's nodes: its default, those with a clone and those with a worktree, once each", () => {
  const project = user("dash", {
    default_node: "homelab",
    nodes: { "gpu-box": { clone: "~/dash" } },
    worktreeNodes: ["server", "gpu-box"],
  });
  expect(projectNodes(project, undefined)).toEqual(["homelab", "gpu-box", "server"]);
  expect(projectNodes(user("a"), { default_node: "server" })).toEqual(["server"]);
  expect(projectNodes(user("a"), undefined)).toEqual(["self"]);
});

test("another project's unsandboxed profile on a shared node is named, once per node and profile", () => {
  const dash = user("dash", { nodes: { "gpu-box": { clone: "~/dash" } } });
  const site = user("site", {
    agents: { ...sandboxed, implementer: none, planner: none },
    worktreeNodes: ["gpu-box"],
  });
  const shared = sharedNodes(dash, [dash, site], undefined);
  expect(shared).toHaveLength(4);
  expect(shared.map(sharedNodeMark)).toContain(
    "shares gpu-box with site: implementer (implementation) runs there without a sandbox",
  );
  // Site has no other unsandboxed project on its nodes, and its own profiles aren't told twice.
  expect(sharedNodes(site, [dash, site], undefined)).toEqual([]);
});

test("no node in common, or no unsandboxed profile: nothing to say", () => {
  const dash = user("dash", { default_node: "homelab" });
  const site = user("site", {
    default_node: "server",
    agents: { ...sandboxed, implementer: none },
  });
  expect(sharedNodes(dash, [dash, site], undefined)).toEqual([]);
  expect(sharedNodes(dash, [dash, user("other")], undefined)).toEqual([]);
  // `self` is the control node under its own name too.
  const nameOf = (node: string) => (node === "self" ? "homelab" : node);
  const local = { ...site, default_node: "self" };
  expect(sharedNodes(dash, [dash, local], undefined, nameOf)).toHaveLength(1);
});

test("the config's warnings name each shared node once, however many projects are on it", () => {
  const site = user("site", { agents: { ...sandboxed, implementer: none } });
  const uses = [user("dash"), site, user("shop")].map((p) => nodeUse(p, undefined));
  expect(sharedNodeWarnings(uses)).toEqual([
    "node self is shared by dash, shop with agents of other projects that run there without a sandbox and can undo what a sandbox holds (site: implementer (implementation))",
  ]);
  expect(sharedNodeWarnings(uses, () => false)).toEqual([]);
  expect(sharedNodeWarnings(uses.slice(1, 2))).toEqual([]);
});
