/** The forge a project's pull requests are on (§8.6), with the adapter that reaches it. */
import type { Project } from "@herdr-board/core";
import type { NodeRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { callFromNode, forgeNode } from "./bitbucket/node.ts";
import { parseBitbucketRepo } from "./bitbucket/remote.ts";
import { BitbucketRepository } from "./bitbucket/repository.ts";
import type { GitHubAppService } from "./github/credentials.ts";
import { projectGitHubRepo } from "./github/remote.ts";
import { GitHubRepository } from "./github/repository.ts";
import { integrationOf } from "./integration.ts";
import type { ForgeRepo } from "./types.ts";

export interface ForgeContext {
  store: Store;
  /** Makes the calls to a forge the engine doesn't reach itself. */
  runtime: NodeRuntime;
  /** The board's GitHub App. */
  github?: GitHubAppService | undefined;
  now?: () => Date;
}

/** The forge of a project whose tickets follow pull requests; `undefined` for any other. */
export function forgeOf(context: ForgeContext, project: Project): ForgeRepo | undefined {
  const { store, runtime, github } = context;
  if (integrationOf(project, store.global).effective !== "pr") return undefined;
  const onGitHub = projectGitHubRepo(project);
  if (onGitHub !== undefined) return github && new GitHubRepository(github, onGitHub);
  const at = parseBitbucketRepo(project.repo, store.global);
  if (at === undefined) return undefined;
  return new BitbucketRepository({
    at,
    remote: project.repo,
    node: () => forgeNode(runtime, project, store.global),
    call: (node, call) => callFromNode(runtime, node, call),
    now: context.now ?? (() => new Date()),
  });
}
