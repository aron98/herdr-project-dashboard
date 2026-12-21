/**
 * How a project integrates in effect (§8.5): `[integrate] mode` as set, and
 * as it works now. A `pr` project works as `none` when its `repo` isn't on a
 * supported forge, or its forge has no credentials configured (no `[github]`
 * App), and says why. And what the guards need to know of a ticket's pull
 * request (`integrated`, `pr_merged`, `pr_closed`, §6.3).
 */
import {
  CONFIG_DEFAULTS,
  type GlobalConfig,
  type IntegrateMode,
  type IntegrationFacts,
  type MergeMethod,
  type Project,
  type PrRecord,
  type Ticket,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";
import { type GitHubRepo, projectGitHubRepo } from "./github/remote.ts";

/** `GET /v1/projects/:slug`'s `integration` (§8.5, §13.3). */
export interface Integration {
  mode: IntegrateMode;
  effective: IntegrateMode;
  /** Why `effective` isn't `mode`; `null` when they agree. */
  problem: string | null;
}

/** The project's `[integrate] mode` as set (§12.2), `pr` by default. */
export function integrateMode(project: Pick<Project, "integrate">): IntegrateMode {
  return project.integrate?.mode ?? CONFIG_DEFAULTS.integrate.mode;
}

/** The project's `[integrate] merge_method` (§8.5), `squash` by default. */
export function mergeMethod(project: Pick<Project, "integrate">): MergeMethod {
  return project.integrate?.merge_method ?? CONFIG_DEFAULTS.integrate.merge_method;
}

/** The host a remote URL names, for the message about an unsupported forge. */
function hostOf(repo: string): string {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^:/]+)[:/]/i.exec(repo.trim());
  return match?.[1] ?? repo;
}

/** How the project integrates now (§8.5). */
export function integrationOf(
  project: Pick<Project, "integrate" | "repo">,
  global: Pick<GlobalConfig, "github"> | undefined,
): Integration {
  const mode = integrateMode(project);
  if (mode !== "pr") return { mode, effective: mode, problem: null };
  if (projectGitHubRepo(project) === undefined) {
    return {
      mode,
      effective: "none",
      problem: `${hostOf(project.repo)} isn't a supported forge: tickets close without a pull request`,
    };
  }
  if (global?.github === undefined) {
    return {
      mode,
      effective: "none",
      problem:
        "pull requests need the board's GitHub App ([github], §12.1): tickets close without a pull request",
    };
  }
  return { mode, effective: "pr", problem: null };
}

/** The GitHub repository of a project whose tickets follow pull requests; `undefined` otherwise. */
export function prRepo(
  project: Pick<Project, "integrate" | "repo">,
  global: Pick<GlobalConfig, "github"> | undefined,
): GitHubRepo | undefined {
  return integrationOf(project, global).effective === "pr" ? projectGitHubRepo(project) : undefined;
}

/** Whether an implementation run of the ticket checked out its branch (§8.5 "What integrates"). */
export function hasBranchRun(store: Store, project: string, ticket: string): boolean {
  return store
    .runs()
    .some(
      (r) =>
        r.kind === "implement" && r.project === project && r.ticket === ticket && r.branch !== null,
    );
}

/** When the ticket's latest submission was accepted, if any. */
export function latestSubmission(store: Store, project: string, ticket: string) {
  return store
    .runs()
    .filter(
      (r) =>
        r.kind === "implement" &&
        r.project === project &&
        r.ticket === ticket &&
        r.submitted_at !== undefined &&
        r.head !== undefined,
    )
    .reduce<ReturnType<Store["runs"]>[number] | undefined>(
      (latest, r) =>
        latest === undefined || (r.submitted_at as string) >= (latest.submitted_at as string)
          ? r
          : latest,
      undefined,
    );
}

/**
 * Whether the record is of the ticket's current pull request: not one that
 * merged before a later submission, which opens a new one (§8.5 "A done
 * ticket reopened").
 */
export function currentRecord(store: Store, project: string, ticket: string): PrRecord | undefined {
  const record = store.prs?.get(project, ticket);
  if (record === undefined) return undefined;
  if (record.state !== "merged" || record.merged_at == null) return record;
  const latest = latestSubmission(store, project, ticket);
  if (
    latest !== undefined &&
    Date.parse(latest.submitted_at as string) > Date.parse(record.merged_at)
  ) {
    return undefined;
  }
  return record;
}

/** What the integration guards need to know about the ticket (§6.3). */
export function integrationFacts(
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "key">,
): IntegrationFacts | undefined {
  if (prRepo(project, store.global) === undefined) return undefined;
  if (!hasBranchRun(store, project.slug, ticket.key)) return undefined;
  const record = currentRecord(store, project.slug, ticket.key);
  return {
    pr: true,
    mergedAt: record?.state === "merged" ? (record.merged_at ?? null) : null,
    closedAt: record?.state === "closed" ? (record.closed_at ?? null) : null,
    enteredAt: store.enteredAt(project.slug, ticket.key) ?? null,
  };
}
