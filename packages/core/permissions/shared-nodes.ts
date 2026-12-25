/**
 * Projects that share a node with another project's unsandboxed agents
 * (§7.12): those run as the node user, so they can undo what the first
 * project's sandbox holds. Said, never refused.
 */
import { CONFIG_DEFAULTS, type GlobalConfig, type ProjectConfig } from "../model/config.ts";
import type { Workflow } from "../model/workflow.ts";
import { type CodeProfile, profileRoles, unsandboxedProfiles } from "./index.ts";

/** A project as far as sharing a node goes. */
export interface NodeUser extends Pick<ProjectConfig, "agents" | "default_node" | "nodes"> {
  slug: string;
  workflow: Pick<Workflow, "states">;
  /** The nodes where it has a worktree. */
  worktreeNodes?: readonly string[];
}

/** One unsandboxed profile of another project on a node of this one. */
export interface SharedNode extends CodeProfile {
  node: string;
  project: string;
}

/**
 * The nodes a project's runs are on (§7.12): its default node, each with a
 * clone for it and each where it has a worktree. `nameOf` gives a node's
 * one name, since `self` may stand for a named control node.
 */
export function projectNodes(
  project: NodeUser,
  global: Pick<GlobalConfig, "default_node"> | undefined,
  nameOf: (node: string) => string = (node) => node,
): string[] {
  const nodes = [
    project.default_node ?? global?.default_node ?? CONFIG_DEFAULTS.default_node,
    ...Object.keys(project.nodes ?? {}),
    ...(project.worktreeNodes ?? []),
  ];
  return [...new Set(nodes.map(nameOf))];
}

/** A project's nodes and its profiles without a sandbox: worked out once for many comparisons. */
export interface NodeUse {
  slug: string;
  nodes: readonly string[];
  unsandboxed: readonly CodeProfile[];
}

export function nodeUse(
  project: NodeUser,
  global: Pick<GlobalConfig, "agents" | "default_node"> | undefined,
  nameOf?: (node: string) => string,
): NodeUse {
  return {
    slug: project.slug,
    nodes: projectNodes(project, global, nameOf),
    unsandboxed: unsandboxedProfiles(project, global),
  };
}

/**
 * The unsandboxed profiles of other projects on the nodes of `project`, once
 * for each node, project and profile; none for the project's own, which make
 * it run unsandboxed itself.
 */
export function sharedNodes(project: NodeUse, projects: readonly NodeUse[]): SharedNode[] {
  return projects.flatMap((other) =>
    other.slug === project.slug || other.unsandboxed.length === 0
      ? []
      : project.nodes
          .filter((node) => other.nodes.includes(node))
          .flatMap((node) => other.unsandboxed.map((p) => ({ node, project: other.slug, ...p }))),
  );
}

/**
 * The same for the config as a whole, one warning for each node: which
 * projects run agents without a sandbox there, and which others that
 * concerns. `concerned` leaves out projects with nothing to lose by it.
 */
export function sharedNodeWarnings(
  projects: readonly NodeUse[],
  concerned: (project: NodeUse) => boolean = () => true,
): string[] {
  const nodes = [...new Set(projects.flatMap((p) => p.nodes))];
  return nodes.flatMap((node) => {
    const there = projects.filter((p) => p.nodes.includes(node));
    const without = there.filter((p) => p.unsandboxed.length > 0);
    const affected = there.filter(
      (p) => concerned(p) && without.some((other) => other.slug !== p.slug),
    );
    if (affected.length === 0) return [];
    const who = without.map((p) => `${p.slug}: ${profileRoles(p.unsandboxed)}`).join("; ");
    return [
      `node ${node} is shared by ${affected.map((p) => p.slug).join(", ")} with agents of other projects that run there without a sandbox and can undo what a sandbox holds (${who})`,
    ];
  });
}

/** "shares gpu-box with site: implementer (implementation) runs there without a sandbox". */
export function sharedNodeMark(shared: SharedNode): string {
  return `shares ${shared.node} with ${shared.project}: ${shared.profile} (${shared.role}) runs there without a sandbox`;
}
