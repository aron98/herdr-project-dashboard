/** A ticket's pull request for the views (§3.1, §13.3): what its record alone doesn't say. */
import { type PrContext, type Project, prStage } from "@herdr-board/core";
import { projectGitHubRepo } from "../forge/github/remote.ts";
import type { Store } from "../store/store.ts";

/** Where a ticket in `status` is, and whether Approve posts the person's own approval (§8.5). */
export function prContext(store: Store, project: Project, status: string): PrContext {
  return {
    stage: prStage(project.workflow, status),
    approves:
      store.global?.github?.person_token_file !== undefined &&
      projectGitHubRepo(project) !== undefined,
  };
}
