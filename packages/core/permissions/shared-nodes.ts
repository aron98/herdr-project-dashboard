/**
 * Projects that share a node with another project's unsandboxed agents
 * (§7.12): those run as the node user, so they can undo what the first
 * project's sandbox holds. Said, never refused.
 */
import { CONFIG_DEFAULTS, type GlobalConfig, type ProjectConfig } from "../model/config.ts";
import type { Workflow } from "../model/workflow.ts";
import { type CodeProfile, unsandboxedProfiles } from "./index.ts";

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

/**
 * The unsandboxed profiles of other projects on the nodes of `project`, once
 * for each node, project and profile; none for the project's own, which make
 * it run unsandboxed itself.
 */
export function sharedNodes(
  project: NodeUser,
  projects: readonly NodeUser[],
  global: Pick<GlobalConfig, "agents" | "default_node"> | undefined,
  nameOf?: (node: string) => string,
): SharedNode[] {
  const own = projectNodes(project, global, nameOf);
  return projects
    .filter((other) => other.slug !== project.slug)
    .flatMap((other) => {
      const profiles = unsandboxedProfiles(other, global);
      if (profiles.length === 0) return [];
      const theirs = new Set(projectNodes(other, global, nameOf));
      return own
        .filter((node) => theirs.has(node))
        .flatMap((node) => profiles.map((p) => ({ node, project: other.slug, ...p })));
    });
}

/** "shares gpu-box with site: implementer (implementation) runs there without a sandbox". */
export function sharedNodeMark(shared: SharedNode): string {
  return `shares ${shared.node} with ${shared.project}: ${shared.profile} (${shared.role}) runs there without a sandbox`;
}
