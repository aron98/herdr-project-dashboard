/** The forge a project's pull requests are on (§8.6), with the adapter that reaches it. */
import type { Project } from "@herdr-board/core";
import type { NodeRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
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
  const { store, github } = context;
  if (integrationOf(project, store.global).effective !== "pr") return undefined;
  const onGitHub = projectGitHubRepo(project);
  return onGitHub && github && new GitHubRepository(github, onGitHub);
}
