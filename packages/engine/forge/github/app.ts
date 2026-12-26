/**
 * The board's GitHub App (§8.6): its identity on GitHub. With the App's
 * private key the engine signs a JWT, looks up the App's installation for
 * each repository, and gets installation tokens:
 *
 * - for its own API calls, one per installation, which lasts an hour; a new
 *   one is minted five minutes before it ends;
 * - for a push, one limited to that repository with Contents (and
 *   Workflows) write, which is revoked as soon as the push ends
 *   (`push.ts`).
 *
 * The key never leaves the engine's process: nothing here writes it, or a
 * token, anywhere.
 */
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { ForgeError } from "../types.ts";
import type { RateLimits } from "./limits.ts";
import { type GitHubRepo, repoName } from "./remote.ts";

/** GitHub's REST API. */
export const GITHUB_API = "https://api.github.com";

/** A token is renewed this long before it ends (§8.6). */
export const TOKEN_RENEW_MS = 5 * 60_000;

/**
 * How long the push path keeps an installation it looked up (its id and
 * permissions): the person may change the App's permissions, or remove the
 * App and install it again (a new id), at any time. The check looks it up
 * afresh every time.
 */
export const INSTALLATION_TTL_MS = 60_000;

/** How long an API call may take. */
const REQUEST_TIMEOUT_MS = 30_000;

export type PermissionLevel = "read" | "write";

/** An installation's repository permissions, as GitHub names them (`contents: "write"`). */
export type Permissions = Record<string, string>;

/** What the App needs on a repository (§8.6), with the names GitHub's settings page uses. */
export const REQUIRED_PERMISSIONS: readonly Permission[] = [
  { name: "contents", label: "Contents", level: "write", why: "pushes and branch updates" },
  { name: "pull_requests", label: "Pull requests", level: "write", why: "the pull requests" },
  { name: "checks", label: "Checks", level: "write", why: "the required checks" },
  { name: "metadata", label: "Metadata", level: "read", why: "reading the repository" },
];

/** What the App may have besides (§8.6): without them, less works. */
export const OPTIONAL_PERMISSIONS: readonly Permission[] = [
  {
    name: "actions",
    label: "Actions",
    level: "read",
    why: "job logs in fix requests; without it, a failing check's output and link only",
  },
  {
    name: "workflows",
    label: "Workflows",
    level: "write",
    why: "pushing changes to .github/workflows; without it, such a push is refused",
  },
];

/** What the issue sync needs on a linked repository (§14.1). */
export const ISSUES_PERMISSION: Permission = {
  name: "issues",
  label: "Issues",
  level: "write",
  why: "the issue sync",
};

/** And on the organization, under `[sync] status = "project"` (§14.3). */
export const PROJECTS_PERMISSION: Permission = {
  name: "organization_projects",
  label: "Projects",
  level: "write",
  why: 'the issue sync\'s status = "project"',
};

export interface Permission {
  /** GitHub's name, as in an installation's `permissions`. */
  name: string;
  /** The name on the App's settings page. */
  label: string;
  level: PermissionLevel;
  why: string;
}

/** Whether `granted` covers `permission` (`write` covers `read`). */
export function grants(granted: Permissions, permission: Pick<Permission, "name" | "level">) {
  const has = granted[permission.name];
  return has === "write" || has === "admin" || (permission.level === "read" && has === "read");
}

/** `Contents (read and write)`, `Metadata (read)`: as the App's settings page offers them. */
export function describePermission(permission: Pick<Permission, "label" | "level">): string {
  return `${permission.label} (${permission.level === "write" ? "read and write" : "read"})`;
}

/** A page of a list (`requestPage`). */
export interface Page<T> {
  body: T;
  next: string | undefined;
  etag: string | undefined;
  /** When GitHub answered, by its own clock (the `Date` header). */
  date?: string | undefined;
}

/** An answer of GitHub's that isn't a success, or no answer. */
export class GitHubError extends ForgeError {
  constructor(
    message: string,
    /** The HTTP status; 0 without an answer. */
    status: number,
    /**
     * When GitHub's rate limit refused the call: the time to send nothing
     * until (its `Retry-After`, else the budget's reset, §8.5).
     */
    waitUntil?: Date,
  ) {
    super(message, status, waitUntil);
    this.name = "GitHubError";
  }
}

/**
 * A successful answer that doesn't say what was asked for: cut off, empty or
 * without its values. Status 0, as without an answer: nothing is known.
 */
export function unreadable(what: string): GitHubError {
  return new GitHubError(`GitHub's answer doesn't say ${what}`, 0);
}

/** The App's installation on a repository's owner. */
export interface Installation {
  id: number;
  /** The account it is installed on. */
  account: string;
  permissions: Permissions;
}

/** An installation token. */
export interface InstallationToken {
  token: string;
  expiresAt: Date;
  permissions: Permissions;
}

export interface GitHubAppOptions {
  appId: number;
  /** The App's private key, PEM (PKCS#1 as GitHub gives it, or PKCS#8). */
  privateKey: string | KeyObject;
  /** GitHub's REST API; `https://api.github.com` by default. Tests point it at a fake. */
  apiUrl?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Where the budget its answers tell of is kept (§8.5, §14.6). */
  limits?: RateLimits;
}

/** Reads a PEM private key; throws with a plain message when it isn't one. */
export function readPrivateKey(pem: string): KeyObject {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa") throw new Error(`a ${key.asymmetricKeyType} key`);
    return key;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(`isn't the App's RSA private key in PEM form (${why})`);
  }
}

export class GitHubApp {
  readonly appId: number;
  private readonly key: KeyObject;
  private readonly apiUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;
  private readonly limits: RateLimits | undefined;
  /** Installations by `owner/name`, lower case, with when they were looked up. */
  private readonly installations = new Map<string, { at: number; found: Promise<Installation> }>();
  /** The engine's own tokens, by installation. */
  private readonly tokens = new Map<number, Promise<InstallationToken>>();

  constructor(options: GitHubAppOptions) {
    this.appId = options.appId;
    this.key =
      typeof options.privateKey === "string"
        ? readPrivateKey(options.privateKey)
        : options.privateKey;
    this.apiUrl = (options.apiUrl ?? GITHUB_API).replace(/\/+$/, "");
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.limits = options.limits;
  }

  /**
   * An answer to a call with the engine's own token for `repo`: what it says
   * of the budget is kept, also when it is a refusal.
   */
  private async counted<T>(
    repo: GitHubRepo,
    response: Response,
    read: () => Promise<T>,
  ): Promise<T> {
    this.limits?.note(repo.owner, response.headers);
    try {
      return await read();
    } catch (error) {
      if (error instanceof GitHubError && error.waitUntil !== undefined) {
        this.limits?.wait(repo.owner, error.waitUntil);
      }
      throw error;
    }
  }

  /**
   * The App's JWT (RS256): issued a minute in the past against clock drift,
   * valid nine minutes (GitHub takes at most ten).
   */
  jwt(): string {
    const at = Math.floor(this.now().getTime() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(JSON.stringify({ iat: at - 60, exp: at + 9 * 60, iss: this.appId }));
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), this.key);
    return `${header}.${payload}.${base64url(signature)}`;
  }

  /** The App itself (`GET /app`): whether GitHub takes its ID and key. */
  async describe(): Promise<{ name: string; slug: string }> {
    const body = await this.answer(await this.call("GET", "/app", this.jwt()), "reading the App");
    // The slug tells the board's own writes from other people's (§14.5).
    if (typeof body?.slug !== "string" || body.slug === "") throw unreadable("which App it is");
    return { name: String(body.name ?? ""), slug: body.slug };
  }

  /**
   * The App's installation that covers `repo`. The one looked up within the
   * last {@link INSTALLATION_TTL_MS} is reused, unless `fresh` asks GitHub
   * now (the check does: it must see a permission the person just gave).
   */
  installation(repo: GitHubRepo, options: { fresh?: boolean } = {}): Promise<Installation> {
    const key = repoName(repo).toLowerCase();
    const held = this.installations.get(key);
    const now = this.now().getTime();
    if (!options.fresh && held !== undefined && now - held.at < INSTALLATION_TTL_MS) {
      return held.found;
    }
    const entry = { at: now, found: this.lookUpInstallation(repo) };
    this.installations.set(key, entry);
    // A failure is asked again next time: the person may install the App meanwhile.
    entry.found.catch(() => this.forget(repo, entry.found));
    return entry.found;
  }

  /**
   * Drops the installation held for `repo` (when it is still `found`, if
   * given), and the engine's token for it: GitHub no longer took it.
   */
  private forget(repo: GitHubRepo, found?: Promise<Installation>): void {
    const key = repoName(repo).toLowerCase();
    const held = this.installations.get(key);
    if (held === undefined || (found !== undefined && held.found !== found)) return;
    this.installations.delete(key);
    held.found.then(
      (installation) => this.tokens.delete(installation.id),
      () => {},
    );
  }

  private async lookUpInstallation(repo: GitHubRepo): Promise<Installation> {
    const response = await this.call("GET", `/repos/${repoName(repo)}/installation`, this.jwt());
    if (response.status === 404) {
      throw new GitHubError(
        `the board's GitHub App isn't installed on ${repoName(repo)}: install it there (Install App in the App's settings, then choose the repository)`,
        404,
      );
    }
    const body = await this.answer(
      response,
      `looking up the App's installation on ${repoName(repo)}`,
    );
    if (typeof body?.id !== "number" || typeof body.permissions !== "object") {
      throw unreadable(`how the App is installed on ${repoName(repo)}`);
    }
    return {
      id: body.id,
      account: String((body.account as { login?: unknown } | undefined)?.login ?? repo.owner),
      permissions: (body.permissions ?? {}) as Permissions,
    };
  }

  /**
   * The engine's own token for `repo`'s installation, for its API calls:
   * the one it has, until five minutes before it ends.
   */
  async token(repo: GitHubRepo): Promise<string> {
    const installation = await this.installation(repo);
    const held = this.tokens.get(installation.id);
    if (held !== undefined) {
      const token = await held.catch(() => undefined);
      if (token && token.expiresAt.getTime() - TOKEN_RENEW_MS > this.now().getTime()) {
        return token.token;
      }
    }
    const minted = this.mint(installation, repo);
    this.tokens.set(installation.id, minted);
    minted.catch(() => {
      if (this.tokens.get(installation.id) === minted) this.tokens.delete(installation.id);
    });
    try {
      return (await minted).token;
    } catch (error) {
      if (stale(error)) this.forget(repo);
      throw error;
    }
  }

  /**
   * A token for one push to `repo` (§8.6): that repository only, Contents
   * write, and Workflows write when the installation has it. It isn't kept:
   * the caller revokes it when the push ends ({@link revoke}).
   */
  async pushToken(repo: GitHubRepo): Promise<InstallationToken> {
    try {
      return await this.mintPushToken(repo, await this.installation(repo));
    } catch (error) {
      if (!stale(error)) throw error;
      // The installation held may be out of date (removed and installed
      // again, permissions changed): ask GitHub again, once.
      this.forget(repo);
      return this.mintPushToken(repo, await this.installation(repo, { fresh: true }));
    }
  }

  private mintPushToken(repo: GitHubRepo, installation: Installation): Promise<InstallationToken> {
    const permissions: Permissions = { contents: "write" };
    if (grants(installation.permissions, { name: "workflows", level: "write" })) {
      permissions.workflows = "write";
    }
    return this.mint(installation, repo, { repositories: [repo.name], permissions });
  }

  /** Revokes a token (`DELETE /installation/token`); it would lapse within the hour anyway. */
  async revoke(token: string): Promise<void> {
    const response = await this.call("DELETE", "/installation/token", token, undefined, "token");
    if (response.status !== 204 && !response.ok) {
      await this.answer(response, "revoking a push token");
    }
  }

  private async mint(
    installation: Installation,
    repo: GitHubRepo,
    body?: { repositories: string[]; permissions: Permissions },
  ): Promise<InstallationToken> {
    const response = await this.call(
      "POST",
      `/app/installations/${installation.id}/access_tokens`,
      this.jwt(),
      body,
    );
    if (response.status === 422 && body) {
      const missing = Object.entries(body.permissions)
        .filter(
          ([name, level]) =>
            !grants(installation.permissions, { name, level: level as PermissionLevel }),
        )
        .map(([name, level]) =>
          describePermission({ label: labelOf(name), level: level as PermissionLevel }),
        );
      const what = missing.length > 0 ? missing.join(", ") : "the permissions a push needs";
      throw new GitHubError(
        `the board's GitHub App lacks ${what} on ${repoName(repo)}: give it in the App's settings (Permissions and events), then accept the new permissions on the installation`,
        422,
      );
    }
    const answer = await this.answer(response, `getting a token for ${repoName(repo)}`);
    if (typeof answer?.token !== "string") throw unreadable("the App's token");
    return {
      token: answer.token,
      expiresAt: new Date(String(answer.expires_at)),
      permissions: (answer.permissions ?? {}) as Permissions,
    };
  }

  /**
   * An API call on `repo` with the engine's own token (§8.6). Answers the
   * JSON body; a status other than 2xx throws a {@link GitHubError} with
   * GitHub's message, and so does a GET whose answer isn't JSON. A write's
   * status says that it was made.
   */
  async request<T = unknown>(
    repo: GitHubRepo,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const token = await this.token(repo);
    const response = await this.call(method, path, token, body, "token");
    return this.counted(
      repo,
      response,
      async () => (await this.answer(response, `${method} ${path}`, method === "GET")) as T,
    );
  }

  /**
   * A GET on `repo` with the engine's own token whose answer is text, not
   * JSON (a job's log, §8.5); GitHub's redirect to the file is followed.
   * A status other than 2xx throws a {@link GitHubError}.
   */
  async requestText(repo: GitHubRepo, path: string): Promise<string> {
    const token = await this.token(repo);
    const response = await this.call("GET", path, token, undefined, "token");
    if (response.ok) return response.text();
    await this.answer(response, `GET ${path}`);
    throw new GitHubError(`GitHub answered ${response.status} while GET ${path}`, response.status);
  }

  /**
   * An API call with another token: the person's (`[github]
   * person_token_file`, §8.5), for their decisions.
   */
  async requestAs<T = unknown>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await this.call(method, path, token, body, "token");
    return (await this.answer(response, `${method} ${path}`)) as T;
  }

  /**
   * A GraphQL call on `repo`'s installation (`POST /graphql`), with the
   * engine's own token or `token`. Answers `data`; errors throw a
   * {@link GitHubError} with GitHub's messages (404 for `NOT_FOUND`, 403 for
   * `FORBIDDEN`, otherwise 422; 0 for an answer without `data`). With
   * `missing`, what GitHub doesn't find is `null` in `data` instead of an error.
   */
  async graphql<T = Record<string, unknown>>(
    repo: GitHubRepo,
    query: string,
    variables: Record<string, unknown> = {},
    token?: string,
    options: { missing?: boolean } = {},
  ): Promise<T> {
    const response = await this.call(
      "POST",
      "/graphql",
      token ?? (await this.token(repo)),
      { query, variables },
      "token",
    );
    const read = () => this.graphqlAnswer<T>(response, options.missing === true);
    // The person's token has a budget of its own.
    return token === undefined ? this.counted(repo, response, read) : read();
  }

  private async graphqlAnswer<T>(response: Response, missing: boolean): Promise<T> {
    const body = (await this.answer(response, "POST /graphql", true)) as {
      data?: (T & { rateLimit?: { resetAt?: string } }) | null;
      errors?: { message?: string; type?: string }[];
    };
    const found = missing && body?.data != null;
    if (found && (body.errors ?? []).every((e) => e.type === "NOT_FOUND")) return body.data as T;
    if (body?.errors !== undefined && body.errors.length > 0) {
      const message = body.errors.map((e) => e.message ?? e.type ?? "error").join("; ");
      if (body.errors.some((e) => e.type === "RATE_LIMITED")) {
        // GitHub answers a spent GraphQL budget with 200 and this error: the
        // engine waits for the budget's reset as for REST's 403/429 (§8.5).
        throw new GitHubError(
          `GitHub's rate limit: ${message}`,
          429,
          graphqlWaitUntil(body.data?.rateLimit?.resetAt, response.headers, this.now()),
        );
      }
      const status = body.errors.some((e) => e.type === "NOT_FOUND")
        ? 404
        : body.errors.some((e) => e.type === "FORBIDDEN")
          ? 403
          : 422;
      throw new GitHubError(`GitHub answered: ${message}`, status);
    }
    if (body?.data == null) throw unreadable("anything (POST /graphql)");
    return body.data;
  }

  /**
   * {@link request}, also answering the next page's path from the `Link`
   * header, for GitHub's paged lists. With the `etag` of an earlier answer
   * it is a conditional request: `body` is `undefined` when nothing changed
   * since, which costs nothing from the budget (§14.6).
   */
  async requestPage<T = unknown>(repo: GitHubRepo, path: string): Promise<Page<T>>;
  async requestPage<T = unknown>(
    repo: GitHubRepo,
    path: string,
    etag: string | undefined,
  ): Promise<Page<T | undefined>>;
  async requestPage<T = unknown>(
    repo: GitHubRepo,
    path: string,
    etag?: string,
  ): Promise<Page<T | undefined>> {
    const token = await this.token(repo);
    const response = await this.call(
      "GET",
      path,
      token,
      undefined,
      "token",
      etag !== undefined ? { "if-none-match": etag } : {},
    );
    if (etag !== undefined && response.status === 304) {
      this.limits?.note(repo.owner, response.headers);
      return { body: undefined, next: undefined, etag };
    }
    const next = nextPage(response.headers.get("link"), this.apiUrl);
    const body = await this.counted(
      repo,
      response,
      async () => (await this.answer(response, `GET ${path}`, true)) as T,
    );
    return {
      body,
      next,
      etag: response.headers.get("etag") ?? undefined,
      date: response.headers.get("date") ?? undefined,
    };
  }

  private async call(
    method: string,
    path: string,
    credential: string,
    body?: unknown,
    scheme: "Bearer" | "token" = "Bearer",
    headers: Record<string, string> = {},
  ): Promise<Response> {
    try {
      return await this.fetcher(`${this.apiUrl}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `${scheme} ${credential}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "herdr-board",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new GitHubError(`GitHub doesn't answer (${why})`, 0);
    }
  }

  /**
   * The body of a successful answer; a plain error for any other, and, with
   * `read`, for one that isn't JSON: then nothing was learnt.
   */
  private async answer(
    response: Response,
    doing: string,
    read = false,
  ): Promise<Record<string, unknown>> {
    const text = await response.text().catch((error: unknown) => {
      const why = error instanceof Error ? error.message : String(error);
      throw new GitHubError(`GitHub's answer broke off while ${doing} (${why})`, 0);
    });
    let body: Record<string, unknown> = {};
    try {
      body = text === "" && !read ? {} : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      if (response.ok && read) {
        throw new GitHubError(`GitHub's answer can't be read while ${doing}`, 0);
      }
      // Not JSON: the status says enough.
    }
    if (response.ok) return body;
    const said = typeof body?.message === "string" ? body.message : text.slice(0, 200);
    if (response.status === 401) {
      throw new GitHubError(
        `GitHub refused the board's App while ${doing} (${said}): check [github] app_id and that private_key_file is that App's current key, and that this computer's clock is right`,
        401,
      );
    }
    if (
      (response.status === 403 || response.status === 429) &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.has("retry-after") ||
        // A secondary limit may come without either: wait a minute then.
        /secondary rate limit/i.test(said))
    ) {
      throw new GitHubError(
        `GitHub's rate limit while ${doing}: ${said}`,
        response.status,
        waitUntil(response.headers, this.now()),
      );
    }
    throw new GitHubError(
      `GitHub answered ${response.status} while ${doing}: ${said}`,
      response.status,
    );
  }
}

/**
 * Until when GitHub asks for nothing more: its `Retry-After` (seconds), else
 * the budget's reset (`x-ratelimit-reset`, epoch seconds), else a minute.
 */
function waitUntil(headers: Headers, now: Date): Date {
  const after = Number(headers.get("retry-after"));
  if (Number.isFinite(after) && after > 0) return new Date(now.getTime() + after * 1000);
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset * 1000 > now.getTime()) return new Date(reset * 1000);
  return new Date(now.getTime() + 60_000);
}

/**
 * Until when a GraphQL `RATE_LIMITED` error asks for nothing more: the
 * query's own `rateLimit { resetAt }` when it is later, else the answer's
 * headers (as {@link waitUntil}: the reset, else a minute).
 */
function graphqlWaitUntil(resetAt: string | undefined, headers: Headers, now: Date): Date {
  const reset = resetAt !== undefined ? Date.parse(resetAt) : Number.NaN;
  if (Number.isFinite(reset) && reset > now.getTime()) return new Date(reset);
  return waitUntil(headers, now);
}

/** A refusal that may come from an installation looked up earlier: gone (404) or changed (422). */
function stale(error: unknown): boolean {
  return error instanceof GitHubError && (error.status === 404 || error.status === 422);
}

function labelOf(name: string): string {
  return (
    [...REQUIRED_PERMISSIONS, ...OPTIONAL_PERMISSIONS].find((p) => p.name === name)?.label ?? name
  );
}

/** The path of a `Link` header's `rel="next"` page, under the API's URL. */
function nextPage(link: string | null, apiUrl: string): string | undefined {
  const match = /<([^>]+)>;\s*rel="next"/.exec(link ?? "");
  if (!match) return undefined;
  const url = match[1] as string;
  return url.startsWith(apiUrl)
    ? url.slice(apiUrl.length)
    : new URL(url).pathname + new URL(url).search;
}

function base64url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64url");
}
