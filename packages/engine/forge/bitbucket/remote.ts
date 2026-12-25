/** Repositories on a configured Bitbucket Data Center, as a project's `repo` names them (§8.6). */
import type { GlobalConfig } from "@herdr-board/core";

/** A repository on one of `[bitbucket.*]`. */
export interface BitbucketRepo {
  /** The base URL of its Bitbucket, without a trailing slash. */
  url: string;
  /** The token's file on the node that calls it. */
  tokenFile: string;
  /** The project's key (`~name` for a personal one) and the repository's slug. */
  project: string;
  slug: string;
}

const PROJECT = "~?[A-Za-z0-9][A-Za-z0-9_.-]*";
const SLUG = "[A-Za-z0-9][A-Za-z0-9_.-]*?";

/**
 * The repository a remote URL names, when it is on a Bitbucket of the
 * config: `https://host/context/scm/PROJ/repo.git`, or over SSH
 * `ssh://git@host:7999/PROJ/repo.git` and `git@host:PROJ/repo.git`.
 */
export function parseBitbucketRepo(
  remote: string,
  global: Pick<GlobalConfig, "bitbucket"> | undefined,
): BitbucketRepo | undefined {
  const text = remote.trim();
  for (const config of Object.values(global?.bitbucket ?? {})) {
    const base = new URL(config.url);
    const context = base.pathname.replace(/\/+$/, "");
    let path: string | undefined;
    if (/^https?:\/\//i.test(text)) {
      const url = URL.canParse(text) ? new URL(text) : undefined;
      if (url === undefined || url.host !== base.host) continue;
      if (!url.pathname.startsWith(`${context}/scm/`)) continue;
      path = url.pathname.slice(`${context}/scm/`.length);
    } else {
      const ssh =
        /^ssh:\/\/(?:[^@/]+@)?([^:/]+)(?::\d+)?\/(.+)$/i.exec(text) ??
        /^(?:[^@/:]+@)?([^:/]+):(?!\/\/)(.+)$/.exec(text);
      const host = (config.ssh_host ?? base.hostname).toLowerCase();
      if (ssh?.[1]?.toLowerCase() !== host) continue;
      path = (ssh[2] as string).replace(/^\/+/, "");
    }
    const named = new RegExp(`^(${PROJECT})/(${SLUG})(?:\\.git)?/?$`).exec(path);
    if (!named) continue;
    return {
      url: `${base.origin}${context}`,
      tokenFile: config.token_file,
      project: named[1] as string,
      slug: named[2] as string,
    };
  }
  return undefined;
}

/** `PROJ/repo`: Bitbucket ignores the case of both, so a clone address's `proj` is `PROJ`. */
export function bitbucketRepoName(repo: Pick<BitbucketRepo, "project" | "slug">): string {
  const project = repo.project.startsWith("~") ? repo.project : repo.project.toUpperCase();
  return `${project}/${repo.slug}`;
}

/** What tells the repository from every other: its Bitbucket's address and its name, lower case. */
export function bitbucketRepoKey(repo: BitbucketRepo): string {
  return `${repo.url}/${repo.project}/${repo.slug}`.toLowerCase();
}
