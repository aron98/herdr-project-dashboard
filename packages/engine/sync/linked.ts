/**
 * What a project is linked to, and which issue a ticket is (§14.1, §14.3):
 * read off the project and the ticket alone, for the sync and the views.
 */
import {
  type ExternalRef,
  type Project,
  SYNC_DEFAULTS,
  type SyncConfig,
  type Ticket,
} from "@herdr-board/core";
import { projectGitHubRepo, repoName } from "../forge/github/remote.ts";

/** A `[sync]` with every value filled in, as the link uses it. */
export type FullSyncConfig = {
  [K in Exclude<keyof SyncConfig, "project">]-?: NonNullable<SyncConfig[K]>;
} & Pick<SyncConfig, "project">;

/** A project's `[sync]` with its defaults (§12.2). */
export function fullSync(project: Project): FullSyncConfig {
  const sync = project.sync ?? {};
  return withDefaults(sync, sync.repo ?? defaultRepo(project) ?? "", sync.people ?? []);
}

/** `[sync]` with every default filled in. */
export function withDefaults(sync: SyncConfig, repo: string, people: string[]): FullSyncConfig {
  return {
    forge: sync.forge ?? SYNC_DEFAULTS.forge,
    repo,
    direction: sync.direction ?? SYNC_DEFAULTS.direction,
    status: sync.status ?? SYNC_DEFAULTS.status,
    ...(sync.project !== undefined ? { project: sync.project } : {}),
    people,
    comments: sync.comments ?? SYNC_DEFAULTS.comments,
    export_closed: sync.export_closed ?? SYNC_DEFAULTS.export_closed,
  };
}

/** The project's `repo` when it is on github.com (§14.1). */
export function defaultRepo(project: Pick<Project, "repo">): string | undefined {
  const repo = projectGitHubRepo(project);
  return repo ? repoName(repo) : undefined;
}

/** The issue a ticket's `external` names in `repo`, if any. */
export function linkedNumber(ticket: Ticket, repo: string): number | undefined {
  const external = ticket.external as ExternalRef | null | undefined;
  if (external?.adapter !== "github" || !sameRepoName(external.repo, repo)) {
    return undefined;
  }
  return external.number;
}

export function sameRepoName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** An issue's page on GitHub. */
export function issueUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/issues/${number}`;
}
