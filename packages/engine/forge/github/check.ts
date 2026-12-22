/**
 * Checking the board's GitHub App (§8.6, `board doctor`): that its key
 * reads and GitHub takes it, and that it is installed on each project's
 * GitHub repository with the permissions it needs. For a project that
 * pushes through it, also that the repository allows auto-merge and that
 * its base branch has a rule against direct pushes, as far as the App can
 * read the rules (§8.6, §15), and that `[github] person_token_file`, when
 * set, can be used. It changes nothing.
 */
import type { Project } from "@herdr-board/core";
import { integrateMode, pushesBase } from "../integration.ts";
import {
  describePermission,
  type GitHubApp,
  grants,
  ISSUES_PERMISSION,
  OPTIONAL_PERMISSIONS,
  PROJECTS_PERMISSION,
  REQUIRED_PERMISSIONS,
} from "./app.ts";
import type { GitHubAppService } from "./credentials.ts";
import { type GitHubRepo, projectGitHubRepo, repoName } from "./remote.ts";

export type ForgeCheckLevel = "ok" | "warning" | "problem";

/** One finding, as `board doctor` prints it. */
export interface ForgeCheck {
  level: ForgeCheckLevel;
  message: string;
  /** The projects it is about. */
  projects?: string[];
}

/** What `POST /v1/forges/check` answers (§13.3). */
export interface ForgesCheckResponse {
  checks: ForgeCheck[];
}

/** Where the setup guide is. */
export const GITHUB_APP_GUIDE = "docs/github-app.md";

/**
 * Whether a project pushes through the board's App: its `repo` is on
 * GitHub ({@link projectGitHubRepo}, which the push decides by too) and its
 * `[integrate] mode` is `pr`, or `merge` with `push_base` (§8.5).
 */
export function pushesThroughApp(project: Pick<Project, "repo" | "integrate">): boolean {
  return (
    projectGitHubRepo(project) !== undefined &&
    (integrateMode(project) === "pr" || pushesItsBase(project))
  );
}

/** Whether the board itself pushes to the project's base branch: `merge` with `push_base` (§8.5). */
function pushesItsBase(project: Pick<Project, "integrate">): boolean {
  return integrateMode(project) === "merge" && pushesBase(project);
}

/** The board's App and each project's GitHub repository, checked now. */
export async function checkGitHubApp(
  service: GitHubAppService,
  projects: readonly Project[],
): Promise<ForgeCheck[]> {
  const repos = new Map<string, { repo: GitHubRepo; projects: Project[] }>();
  for (const project of projects) {
    const repo = projectGitHubRepo(project);
    if (repo === undefined) continue;
    const key = repoName(repo).toLowerCase();
    const entry = repos.get(key) ?? { repo, projects: [] };
    entry.projects.push(project);
    repos.set(key, entry);
  }

  const state = await service.state();
  if (!state.configured) {
    const pushing = projects.filter(pushesThroughApp);
    // A `pr` project works as `none` then; a `push_base` one can't integrate.
    const withoutPr = pushing.filter((p) => !pushesItsBase(p)).map((p) => p.slug);
    const stuck = pushing.filter(pushesItsBase).map((p) => p.slug);
    const linked = projects.filter((p) => p.sync).map((p) => p.slug);
    return [
      ...(withoutPr.length > 0
        ? [
            {
              level: "warning" as const,
              message: `[github] isn't set, so ${withoutPr.join(", ")} close tickets without a pull request: set up the board's GitHub App (${GITHUB_APP_GUIDE})`,
              projects: withoutPr,
            },
          ]
        : []),
      ...(stuck.length > 0
        ? [
            {
              level: "problem" as const,
              message: `[github] isn't set, so the approved tickets of ${stuck.join(", ")} can't be pushed to the base branch (push_base): set up the board's GitHub App (${GITHUB_APP_GUIDE})`,
              projects: stuck,
            },
          ]
        : []),
      ...(linked.length > 0
        ? [
            {
              level: "problem" as const,
              message: `[github] isn't set, so the issue sync of ${linked.join(", ")} can't work: set up the board's GitHub App (${GITHUB_APP_GUIDE})`,
              projects: linked,
            },
          ]
        : []),
    ];
  }
  // Your own token's file: used from M6.11 (#188) on, a problem either way.
  const person = service.personTokenProblem();
  const personCheck: ForgeCheck[] =
    person === undefined ? [] : [{ level: "problem", message: person }];
  if (!state.ok) {
    const slugs = [...repos.values()].flatMap((r) => r.projects.map((p) => p.slug));
    return [
      { level: "problem", message: state.problem, ...(slugs.length ? { projects: slugs } : {}) },
      ...personCheck,
    ];
  }

  const checks: ForgeCheck[] = [];
  const { app } = state;
  try {
    const described = await app.describe();
    checks.push({
      level: "ok",
      message: `the board's GitHub App ${described.slug || described.name || app.appId} (ID ${app.appId}): its private key reads and GitHub takes it`,
    });
  } catch (error) {
    checks.push({ level: "problem", message: (error as Error).message });
    return [...checks, ...personCheck];
  }
  for (const { repo, projects: using } of repos.values()) {
    checks.push(...(await checkRepo(app, repo, using)));
  }
  for (const project of projects) {
    if (project.sync) checks.push(...(await checkSyncRepo(app, project)));
  }
  return [...checks, ...personCheck];
}

/** A linked project's repository: the App's installation there with the sync's permissions. */
async function checkSyncRepo(app: GitHubApp, project: Project): Promise<ForgeCheck[]> {
  const sync = project.sync ?? {};
  const name =
    sync.repo ??
    (projectGitHubRepo(project) ? repoName(projectGitHubRepo(project) as GitHubRepo) : undefined);
  const at = (level: ForgeCheckLevel, message: string): ForgeCheck => ({
    level,
    message: `${name ?? "(no repository)"} (${project.slug}, issue sync): ${message}`,
    projects: [project.slug],
  });
  if (name === undefined) {
    return [at("problem", "[sync] names no repository and the project's repo isn't on github.com")];
  }
  const [owner, repo] = name.split("/") as [string, string];
  let installation: Awaited<ReturnType<GitHubApp["installation"]>>;
  try {
    installation = await app.installation({ owner, name: repo }, { fresh: true });
  } catch (error) {
    return [at("problem", (error as Error).message)];
  }
  const needs = [ISSUES_PERMISSION, ...(sync.status === "project" ? [PROJECTS_PERMISSION] : [])];
  const missing = needs.filter((p) => !grants(installation.permissions, p));
  if (missing.length > 0) {
    return [
      at(
        "problem",
        `the board's GitHub App lacks ${missing.map(describePermission).join(", ")}: give ${missing.length > 1 ? "them" : "it"} in the App's settings (Permissions and events), then accept the new permissions on the installation (${installation.account})`,
      ),
    ];
  }
  return [at("ok", "the board's GitHub App has what the issue sync needs")];
}

async function checkRepo(
  app: GitHubApp,
  repo: GitHubRepo,
  projects: readonly Project[],
): Promise<ForgeCheck[]> {
  const slugs = projects.map((p) => p.slug);
  const named = `${repoName(repo)} (${slugs.join(", ")})`;
  const pushing = projects.filter(pushesThroughApp);
  // A project that doesn't push through the App doesn't need it yet.
  const needed = pushing.length > 0 ? "problem" : "warning";
  const checks: ForgeCheck[] = [];
  const add = (level: ForgeCheckLevel, message: string) =>
    checks.push({ level, message: `${named}: ${message}`, projects: slugs });

  let installation: Awaited<ReturnType<GitHubApp["installation"]>>;
  try {
    installation = await app.installation(repo, { fresh: true });
  } catch (error) {
    add(needed, (error as Error).message);
    return checks;
  }
  const missing = REQUIRED_PERMISSIONS.filter((p) => !grants(installation.permissions, p));
  if (missing.length > 0) {
    add(
      needed,
      `the board's GitHub App lacks ${missing.map(describePermission).join(", ")}: give ${missing.length > 1 ? "them" : "it"} in the App's settings (Permissions and events), then accept the new permissions on the installation (${installation.account})`,
    );
  }
  for (const permission of OPTIONAL_PERMISSIONS) {
    if (!grants(installation.permissions, permission)) {
      add("warning", `the App has no ${describePermission(permission)}: ${permission.why}`);
    }
  }
  if (missing.length > 0) return checks;

  let settings: { default_branch?: string; allow_auto_merge?: boolean };
  try {
    settings = await app.request(repo, "GET", `/repos/${repoName(repo)}`);
  } catch (error) {
    add(needed, `the App can't read the repository: ${(error as Error).message}`);
    return checks;
  }
  if (pushing.length > 0) {
    // Only pull requests are auto-merged.
    if (settings.allow_auto_merge === false && !pushing.every(pushesItsBase)) {
      add(
        "warning",
        "the repository doesn't allow auto-merge, so the engine merges once checks pass: allow it in the repository's settings (General, Pull Requests)",
      );
    }
    const baseOf = (p: Project) => p.base_branch ?? settings.default_branch;
    const bases = new Set(pushing.map(baseOf).filter((b) => b !== undefined));
    for (const base of bases) {
      const guarded = await baseIsGuarded(app, repo, base);
      if (guarded === false) {
        // A rule would refuse the board's own pushes, or let the App, and so its token, past.
        const remedy = pushing.some((p) => baseOf(p) === base && pushesItsBase(p))
          ? 'the board pushes there itself (push_base), so use sandbox = "omac", or mode = "pr" with a rule that requires a pull request'
          : "add a ruleset or branch protection that requires a pull request";
        add(
          "warning",
          `its base branch ${base} has no rule against direct pushes: an agent without a sandbox could push there with a push's token (§8.6); ${remedy}`,
        );
      }
    }
  }
  if (checks.every((c) => c.level !== "problem")) {
    checks.unshift({
      level: "ok",
      message: `${named}: the board's GitHub App is installed with the permissions it needs`,
      projects: slugs,
    });
  }
  return checks;
}

/**
 * Whether a rule keeps direct pushes off `branch`: a ruleset that requires a
 * pull request or restricts updates, or branch protection that requires
 * reviews, restricts who can push or locks the branch. Protection that only
 * blocks force pushes or deletion, or only requires checks, doesn't count.
 * `undefined` when the App can't tell: reading a branch's protection needs
 * Administration (read), which the App doesn't ask for.
 */
async function baseIsGuarded(
  app: GitHubApp,
  repo: GitHubRepo,
  branch: string,
): Promise<boolean | undefined> {
  const path = `/repos/${repoName(repo)}`;
  const ref = encodeURIComponent(branch);
  try {
    const rules = await app.request<{ type?: string }[]>(
      repo,
      "GET",
      `${path}/rules/branches/${ref}`,
    );
    if (rules.some((r) => r.type === "pull_request" || r.type === "update")) return true;
    const found = await app.request<{ protected?: boolean }>(
      repo,
      "GET",
      `${path}/branches/${ref}`,
    );
    if (found.protected !== true) return false;
  } catch {
    return undefined;
  }
  try {
    const protection = await app.request<BranchProtection>(
      repo,
      "GET",
      `${path}/branches/${ref}/protection`,
    );
    return (
      protection.required_pull_request_reviews != null ||
      protection.restrictions != null ||
      protection.lock_branch?.enabled === true
    );
  } catch {
    return undefined;
  }
}

/** The parts of `GET …/branches/:branch/protection` that keep direct pushes off. */
interface BranchProtection {
  required_pull_request_reviews?: object | null;
  restrictions?: object | null;
  lock_branch?: { enabled?: boolean };
}
