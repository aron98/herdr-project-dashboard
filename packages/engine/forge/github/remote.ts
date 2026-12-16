/** GitHub repositories as a project's `repo` names them (§8.6, §12.2). */

/** A repository on github.com. */
export interface GitHubRepo {
  owner: string;
  name: string;
}

/**
 * The repository a remote URL names, when it is on github.com:
 * `git@github.com:owner/name.git`, `ssh://git@github.com/owner/name`,
 * `https://github.com/owner/name.git`; `undefined` otherwise.
 */
export function parseGitHubRepo(url: string): GitHubRepo | undefined {
  const match =
    /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?github\.com(?::\d+)?[:/]+([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(
      url.trim(),
    );
  if (!match) return undefined;
  const name = match[2] as string;
  if (name === "" || name === "." || name === "..") return undefined;
  return { owner: match[1] as string, name };
}

/**
 * The GitHub repository a project's `repo` names, if any: the one source
 * for whether the project uses the board's App, for its pushes (§8.5) as
 * for `board doctor`'s check (§8.6), whatever the clone's `origin` says.
 */
export function projectGitHubRepo(project: { repo: string }): GitHubRepo | undefined {
  return parseGitHubRepo(project.repo);
}

/** Whether two names are the same repository (GitHub ignores case). */
export function sameRepo(a: GitHubRepo, b: GitHubRepo): boolean {
  return repoName(a).toLowerCase() === repoName(b).toLowerCase();
}

/** `owner/name`. */
export function repoName(repo: GitHubRepo): string {
  return `${repo.owner}/${repo.name}`;
}

/** The repository's HTTPS address, which pushes with the App's token go to (§8.5). */
export function httpsUrl(repo: GitHubRepo): string {
  return `https://github.com/${repo.owner}/${repo.name}.git`;
}
