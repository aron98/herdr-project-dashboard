/**
 * A fake of GitHub's REST API for the board's GitHub App (§8.6), in process:
 * tests pass its `fetch` to the engine. Tests never call the real GitHub.
 *
 * It checks what GitHub checks: the App's JWT (RS256, signed with the App's
 * key, its `iss`, `iat` and `exp`), and installation tokens (not expired,
 * not revoked, covering the repository, with the permission a call needs).
 * It records every request (`requests`) and every token it issued
 * (`tokens`).
 */
import { createPublicKey, generateKeyPairSync, type KeyObject, verify } from "node:crypto";
import { FakeError, type FakeIssue, FakeIssues, type IssueSeed } from "./issues.ts";

export type { FakeIssue, FakeProject, IssueSeed } from "./issues.ts";

export type Permissions = Record<string, string>;

export interface FakeInstallation {
  id: number;
  account: string;
  permissions: Permissions;
  /** The repositories it covers, `owner/name`; all of the account's when left out. */
  repositories?: string[];
}

export interface FakeRepo {
  owner: string;
  name: string;
  default_branch: string;
  allow_auto_merge: boolean;
  /** Rules by branch (`GET /repos/…/rules/branches/:branch`), such as `{ type: "pull_request" }`. */
  rules: Record<string, { type: string }[]>;
  /** Branches with classic branch protection. */
  protectedBranches: string[];
  /**
   * The protection of some of those branches, as `GET …/branches/:branch/protection`
   * answers it (`required_pull_request_reviews`, `restrictions`, …). A
   * protected branch not in it answers 403, as to an App without
   * Administration (read).
   */
  protection: Record<string, Record<string, unknown>>;
  /**
   * Whether it is private; a public one's issues are public (§14.1).
   * `undefined` answers without the field.
   */
  private: boolean | undefined;
  /** Branches whose rules ask for pull requests that are up to date with them (GitHub's `BEHIND`). */
  strict: string[];
  /** Its owner's kind: a person (`User`) or an `Organization`. */
  ownerType: "User" | "Organization";
  /** Its organization's issue types, by name (§14.3); none for a person's. */
  issueTypes: string[];
  /** Its issues, by number from 1. */
  issues: FakeIssue[];
}

export interface IssuedToken {
  token: string;
  installation: number;
  /** The repositories it is limited to (names); every one of the installation's without. */
  repositories?: string[];
  permissions: Permissions;
  expiresAt: Date;
  revoked: boolean;
}

/** A review posted on a fake pull request. */
export interface FakeReview {
  /** `app` for the board's App, else the person's login. */
  user: string;
  event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
  body: string;
  commit_id: string;
  comments: { path: string; line: number; body: string }[];
}

/** A check at a fake pull request's head: a check run, or a commit status (`status: true`). */
export interface FakeCheck {
  name: string;
  /** Whether the base branch's rules require it. */
  required: boolean;
  /** A check run's conclusion (`SUCCESS`, `FAILURE`, `TIMED_OUT`, …), `null` while it runs; a status's state. */
  conclusion: string | null;
  url?: string;
  title?: string;
  summary?: string;
  text?: string;
  /** A GitHub Actions job: its id, whose log `GET …/actions/jobs/:id/logs` gives. */
  job?: number;
  /** A commit status rather than a check run. */
  status?: boolean;
}

/** A pull request the fake keeps. */
export interface FakePull {
  number: number;
  node_id: string;
  /** `app` when the board's App opened it. */
  author: string;
  title: string;
  body: string;
  head: string;
  base: string;
  draft: boolean;
  state: "open" | "closed";
  merged_at: string | null;
  closed_at: string | null;
  /** The head commit when no {@link FakeGitHubOptions.headOf} resolves it. */
  head_sha: string;
  auto_merge: { method: string } | null;
  /** The rollup of its checks: `SUCCESS`, `PENDING`, `FAILURE`, or `null` without any. */
  checks: string | null;
  /** Its checks one by one (see {@link FakeGitHub.setCheckRuns}); the rollup alone without. */
  check_runs: FakeCheck[];
  /** `MERGEABLE` or `CONFLICTING`. */
  mergeable: "MERGEABLE" | "CONFLICTING";
  /** Whether a rule asks for an approval before it merges (GitHub's `BLOCKED`). */
  needs_approval: boolean;
  reviews: FakeReview[];
  comments: { user: string; body: string }[];
  /** How it was merged, when it was. */
  merged_with?: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  /** `jwt`, `token:<token>` or `none`. */
  auth: string;
  body: unknown;
}

/** A fresh RSA key pair, as GitHub gives an App's private key (PKCS#1 PEM). */
export function appKeyPair(): { privateKey: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { privateKey, publicKey: createPublicKey(publicKey) };
}

export interface FakeGitHubOptions {
  appId: number;
  /** The App's public key, to check its JWTs. */
  publicKey: KeyObject;
  /** The fake's clock; the real one by default. */
  now?: () => Date;
  /** How long a token lasts; an hour, as on GitHub. */
  tokenMs?: number;
  /** A branch's head commit in a repository (`owner/name`), from a real repository in tests. */
  headOf?: (repo: string, branch: string) => string | undefined;
  /** The files a pull request changes, with their patches, as `GET …/pulls/:n/files` answers. */
  filesOf?: (repo: string, pull: FakePull) => { filename: string; patch?: string }[];
  /**
   * Whether `sha` is one of the pull request's commits; a review whose
   * `commit_id` isn't is refused (422), as GitHub does after a force-push.
   */
  inPull?: (repo: string, pull: FakePull, sha: string) => boolean;
  /** Whether a branch or commit contains another (both as git names them), for `BEHIND` and compare. */
  contains?: (repo: string, ref: string, commit: string) => boolean;
  /** A commit's parents, first parent first, for the poll. */
  parentsOf?: (repo: string, sha: string) => string[];
  /** Merges the pull request's base into its branch, as "update branch" does. */
  mergeBase?: (repo: string, pull: FakePull) => void;
}

/** Check contexts in one page of a pull request's checks, as on GitHub. */
const CHECKS_PAGE = 100;

export class FakeGitHub {
  readonly url = "https://api.github.test";
  /** The App's slug; it acts on GitHub as `<slug>[bot]`. */
  readonly appSlug = "board-app";
  readonly installations: FakeInstallation[] = [];
  readonly repos = new Map<string, FakeRepo>();
  readonly tokens: IssuedToken[] = [];
  readonly requests: RecordedRequest[] = [];
  /** Pull requests by repository (`owner/name`, lower case). */
  readonly pulls = new Map<string, FakePull[]>();
  /** The person's tokens: token to login. */
  readonly people = new Map<string, string>();
  /** GitHub Actions jobs' logs, by job id (`GET …/actions/jobs/:id/logs`). */
  readonly jobLogs = new Map<number, string>();
  /** Pages of check contexts read, for tests of paging. */
  checkPages = 0;
  /** A branch's head commit when no {@link FakeGitHubOptions.headOf} resolves it. */
  readonly baseShas = new Map<string, string>();
  /**
   * What `mergeStateStatus` says of a draft that doesn't conflict: GitHub
   * reports `BLOCKED` for most, `CLEAN` for some, rarely `DRAFT`.
   */
  draftMergeState: "BLOCKED" | "CLEAN" | "DRAFT" = "BLOCKED";
  /** The GraphQL budget; each read of pull requests or their checks takes one. */
  readonly budget = { limit: 5000, remaining: 5000 };
  /**
   * Whether branch updates wait for {@link landUpdates}: GitHub accepts one
   * (202) and makes the merge in the background.
   */
  holdUpdates = false;
  private readonly heldUpdates: (() => void)[] = [];
  /** The checks new pull requests start with. */
  defaultChecks: string | null = null;
  private counter = 0;
  private readonly now: () => Date;
  /** Conditional requests answered `304 Not Modified`. */
  notModified = 0;
  /** Issues, issue types, sub-issues, blockers and organizations' projects (§14). */
  readonly issues: FakeIssues;

  constructor(private readonly options: FakeGitHubOptions) {
    this.now = options.now ?? (() => new Date());
    this.issues = new FakeIssues(this.now, () => `${this.appSlug}[bot]`);
  }

  /** Seeds an issue in a repository the fake knows. */
  issue(fullName: string, seed: IssueSeed): FakeIssue {
    return this.issues.seed(this.knownRepo(fullName), seed);
  }

  /** A repository the fake knows; throws for any other. */
  knownRepo(fullName: string): FakeRepo & { fullName: string } {
    const repo = this.repos.get(fullName.toLowerCase());
    if (!repo) throw new Error(`the fake doesn't know ${fullName}`);
    return Object.assign(repo, { fullName: `${repo.owner}/${repo.name}` });
  }

  /** Installs the App on an account, with these permissions. */
  install(installation: FakeInstallation): FakeInstallation {
    this.installations.push(installation);
    return installation;
  }

  /** Removes the App's installation `id`: its tokens stop working, as on GitHub. */
  uninstall(id: number): void {
    const at = this.installations.findIndex((i) => i.id === id);
    if (at >= 0) this.installations.splice(at, 1);
  }

  /** A repository the fake knows. */
  repo(fullName: string, settings: Partial<Omit<FakeRepo, "owner" | "name">> = {}): FakeRepo {
    const [owner, name] = fullName.split("/") as [string, string];
    const repo: FakeRepo = {
      owner,
      name,
      default_branch: "main",
      allow_auto_merge: true,
      rules: {},
      protectedBranches: [],
      protection: {},
      private: true,
      strict: [],
      ownerType: "User",
      issueTypes: [],
      issues: [],
      ...settings,
    };
    this.repos.set(fullName.toLowerCase(), repo);
    this.issues.repos.push(this.knownRepo(fullName));
    return repo;
  }

  /** A token of the person's (`[github] person_token_file`), acting as `login`. */
  personToken(token: string, login: string): void {
    this.people.set(token, login);
  }

  /** A repository's pull request by number. */
  pull(fullName: string, number: number): FakePull {
    const found = this.pulls.get(fullName.toLowerCase())?.find((p) => p.number === number);
    if (!found) throw new Error(`no pull request ${fullName}#${number}`);
    return found;
  }

  /** Sets a pull request's checks; passing ones merge it when auto-merge is on, as GitHub does. */
  setChecks(fullName: string, number: number, checks: string | null): void {
    const pull = this.pull(fullName, number);
    pull.checks = checks;
    this.autoMerge(fullName, pull);
  }

  /**
   * Sets a pull request's checks one by one; the rollup follows (a failing
   * one fails it, else a running one keeps it pending), and passing ones
   * merge it when auto-merge is on, as GitHub does.
   */
  setCheckRuns(fullName: string, number: number, checks: FakeCheck[]): void {
    const pull = this.pull(fullName, number);
    pull.check_runs = checks;
    const failing = (c: FakeCheck) =>
      c.conclusion !== null &&
      ["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ERROR"].includes(c.conclusion);
    pull.checks =
      checks.length === 0
        ? null
        : checks.some(failing)
          ? "FAILURE"
          : checks.some((c) => c.conclusion === null || c.conclusion === "PENDING")
            ? "PENDING"
            : "SUCCESS";
    this.autoMerge(fullName, pull);
  }

  /** Whether the pull request conflicts with its base, as GitHub computes it. */
  setMergeable(fullName: string, number: number, mergeable: FakePull["mergeable"]): void {
    const pull = this.pull(fullName, number);
    pull.mergeable = mergeable;
    this.autoMerge(fullName, pull);
  }

  /** Someone approves on GitHub, meeting a rule that asks for it. */
  approveByHand(fullName: string, number: number): void {
    const pull = this.pull(fullName, number);
    pull.needs_approval = false;
    this.autoMerge(fullName, pull);
  }

  /** Someone merges the pull request on GitHub. */
  mergeByHand(fullName: string, number: number): void {
    const pull = this.pull(fullName, number);
    pull.state = "closed";
    pull.merged_at = this.now().toISOString();
    pull.auto_merge = null;
    pull.merged_with = "hand";
  }

  /** Someone closes the pull request on GitHub without merging it. */
  closeByHand(fullName: string, number: number): void {
    const pull = this.pull(fullName, number);
    pull.state = "closed";
    pull.closed_at = this.now().toISOString();
    pull.auto_merge = null;
  }

  /** Makes the merges of the branch updates accepted while {@link holdUpdates} was set. */
  landUpdates(): void {
    for (const land of this.heldUpdates.splice(0)) land();
  }

  /** Whether its base's rules ask for an up-to-date branch, and it is behind. */
  private behind(fullName: string, pull: FakePull): boolean {
    const repo = this.repos.get(fullName.toLowerCase());
    return (
      repo?.strict.includes(pull.base) === true &&
      this.options.contains?.(fullName, pull.head, pull.base) === false
    );
  }

  private headSha(fullName: string, pull: FakePull): string {
    if (pull.merged_at !== null) return pull.head_sha;
    const head = this.options.headOf?.(fullName, pull.head);
    if (head !== undefined) pull.head_sha = head;
    return pull.head_sha;
  }

  /** Whether it can merge now: checks passed (or none), up to date, no conflict, no approval missing. */
  private clean(fullName: string, pull: FakePull): boolean {
    return (
      !this.behind(fullName, pull) &&
      pull.state === "open" &&
      !pull.draft &&
      pull.mergeable === "MERGEABLE" &&
      (pull.checks === null || pull.checks === "SUCCESS") &&
      !pull.needs_approval
    );
  }

  private autoMerge(fullName: string, pull: FakePull): void {
    if (pull.auto_merge === null || !this.clean(fullName, pull)) return;
    this.headSha(fullName, pull);
    pull.state = "closed";
    pull.merged_at = this.now().toISOString();
    pull.merged_with = pull.auto_merge.method;
    pull.auto_merge = null;
  }

  /** Takes one of the GraphQL budget; what `rateLimit` answers then. */
  private spend(): { limit: number; remaining: number; resetAt: string } {
    this.budget.remaining = Math.max(0, this.budget.remaining - 1);
    return {
      ...this.budget,
      resetAt: new Date(this.now().getTime() + 3_600_000).toISOString(),
    };
  }

  private mergeState(fullName: string, pull: FakePull): string {
    if (pull.mergeable === "CONFLICTING") return "DIRTY";
    if (pull.draft) return this.draftMergeState;
    if (pull.checks === "FAILURE") return "BLOCKED";
    if (pull.checks === "PENDING") return "BLOCKED";
    if (pull.needs_approval) return "BLOCKED";
    if (this.behind(fullName, pull)) return "BEHIND";
    return "CLEAN";
  }

  private restPull(fullName: string, pull: FakePull): Record<string, unknown> {
    return {
      number: pull.number,
      html_url: `https://github.com/${fullName}/pull/${pull.number}`,
      node_id: pull.node_id,
      state: pull.state,
      draft: pull.draft,
      title: pull.title,
      body: pull.body,
      merged_at: pull.merged_at,
      closed_at: pull.closed_at,
      head: { ref: pull.head, sha: this.headSha(fullName, pull) },
      base: { ref: pull.base },
      auto_merge: pull.auto_merge === null ? null : { merge_method: pull.auto_merge.method },
      user: { login: pull.author === "app" ? "board-app[bot]" : pull.author },
    };
  }

  /** The tokens issued that are still valid. */
  liveTokens(): IssuedToken[] {
    return this.tokens.filter((t) => !t.revoked && t.expiresAt > this.now());
  }

  /** Answers a request as GitHub's API would. */
  readonly fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.origin !== this.url) return reply(502, { message: `not the fake GitHub: ${url}` });
    const text = await request.text();
    const body = text === "" ? undefined : JSON.parse(text);
    const header = request.headers.get("authorization") ?? "";
    const auth = this.authOf(header);
    this.requests.push({ method: request.method, path: url.pathname, auth: auth.label, body });
    const answer = this.route(
      request.method,
      decodeURI(url.pathname),
      auth,
      body,
      url.searchParams,
    );
    answer.headers.set("date", this.now().toUTCString());
    if (request.method !== "GET" || !answer.ok) return answer;
    // Conditional requests: a list or an object that didn't change is a 304.
    const content = await answer.text();
    const etag = `"${Bun.hash(content).toString(16)}"`;
    const headers = new Headers(answer.headers);
    headers.set("etag", etag);
    if (request.headers.get("if-none-match") === etag) {
      this.notModified += 1;
      return new Response(null, { status: 304, headers });
    }
    return new Response(content, { status: answer.status, headers });
  }) as typeof fetch;

  private authOf(header: string): {
    label: string;
    jwt?: boolean;
    token?: IssuedToken;
    person?: string;
  } {
    const [scheme, credential = ""] = header.split(" ", 2);
    const person = this.people.get(credential);
    if (person !== undefined) return { label: `person:${person}`, person };
    if (scheme === "Bearer" && credential.split(".").length === 3) {
      return this.validJwt(credential) ? { label: "jwt", jwt: true } : { label: "bad-jwt" };
    }
    if (scheme === "token" || scheme === "Bearer") {
      const token = this.tokens.find((t) => t.token === credential);
      if (token && !token.revoked && token.expiresAt > this.now()) {
        return { label: `token:${credential}`, token };
      }
      return { label: "bad-token" };
    }
    return { label: "none" };
  }

  private validJwt(jwt: string): boolean {
    const [header, payload, signature] = jwt.split(".") as [string, string, string];
    const ok = verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      this.options.publicKey,
      Buffer.from(signature, "base64url"),
    );
    if (!ok) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
      iat: number;
      exp: number;
      iss: number | string;
    };
    const at = this.now().getTime() / 1000;
    return (
      String(claims.iss) === String(this.options.appId) &&
      claims.iat <= at + 60 &&
      claims.exp > at &&
      claims.exp - claims.iat <= 600
    );
  }

  private installationOn(fullName: string): FakeInstallation | undefined {
    const [owner] = fullName.split("/");
    return this.installations.find(
      (i) =>
        i.account.toLowerCase() === owner?.toLowerCase() &&
        (i.repositories === undefined ||
          i.repositories.some((r) => r.toLowerCase() === fullName.toLowerCase())),
    );
  }

  private route(
    method: string,
    path: string,
    auth: { jwt?: boolean; token?: IssuedToken; person?: string },
    body: unknown,
    query: URLSearchParams = new URLSearchParams(),
  ): Response {
    if (method === "POST" && path === "/graphql") return this.graphql(auth, body);
    const pulls = /^\/repos\/([^/]+)\/([^/]+)\/(pulls|issues)(\/.*)?$/.exec(path);
    if (pulls && (pulls[3] === "pulls" || /^\/\d+\/comments$/.test(pulls[4] ?? "")))
      return this.pullRoute(
        method,
        `${pulls[1]}/${pulls[2]}`,
        pulls[3] as string,
        pulls[4] ?? "",
        auth,
        body,
        query,
      );
    const needJwt = () =>
      auth.jwt ? undefined : reply(401, { message: "A JSON web token could not be decoded" });

    if (method === "GET" && path === "/app") {
      return (
        needJwt() ?? reply(200, { id: this.options.appId, slug: this.appSlug, name: "Board App" })
      );
    }
    let match = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
    if (method === "GET" && match) {
      const refused = needJwt();
      if (refused) return refused;
      const installation = this.installationOn(`${match[1]}/${match[2]}`);
      if (!installation) return reply(404, { message: "Not Found" });
      return reply(200, {
        id: installation.id,
        account: { login: installation.account },
        permissions: installation.permissions,
      });
    }
    match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (method === "POST" && match) {
      const refused = needJwt();
      if (refused) return refused;
      const installation = this.installations.find((i) => i.id === Number(match?.[1]));
      if (!installation) return reply(404, { message: "Not Found" });
      const asked = (body ?? {}) as { repositories?: string[]; permissions?: Permissions };
      const permissions = asked.permissions ?? installation.permissions;
      for (const [name, level] of Object.entries(permissions)) {
        const has = installation.permissions[name];
        if (!(has === "write" || (level === "read" && has === "read"))) {
          return reply(422, {
            message: "The permissions requested are not granted to this installation.",
          });
        }
      }
      const token: IssuedToken = {
        token: `ghs_fake${++this.counter}`,
        installation: installation.id,
        ...(asked.repositories ? { repositories: asked.repositories } : {}),
        permissions,
        expiresAt: new Date(this.now().getTime() + (this.options.tokenMs ?? 3_600_000)),
        revoked: false,
      };
      this.tokens.push(token);
      return reply(201, {
        token: token.token,
        expires_at: token.expiresAt.toISOString(),
        permissions,
        ...(asked.repositories
          ? { repositories: asked.repositories.map((name) => ({ name })) }
          : {}),
      });
    }
    if (method === "DELETE" && path === "/installation/token") {
      if (!auth.token) return reply(401, { message: "Bad credentials" });
      auth.token.revoked = true;
      return new Response(null, { status: 204 });
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/actions\/jobs\/(\d+)\/logs$/.exec(path);
    if (method === "GET" && match) {
      const refused = this.tokenRefusal(auth.token, `${match[1]}/${match[2]}`, "actions", "read");
      if (refused) return refused;
      const log = this.jobLogs.get(Number(match[3]));
      if (log === undefined) return reply(404, { message: "Not Found" });
      return new Response(log, { status: 200, headers: { "content-type": "text/plain" } });
    }
    match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
    if (match) {
      const fullName = `${match[1]}/${match[2]}`;
      const refused = this.tokenRefusal(auth.token, fullName, "metadata", "read");
      if (refused) return refused;
      const repo = this.repos.get(fullName.toLowerCase());
      if (!repo) return reply(404, { message: "Not Found" });
      const rest = match[3] ?? "";
      if (method === "GET" && rest === "") {
        return reply(200, {
          full_name: fullName,
          default_branch: repo.default_branch,
          allow_auto_merge: repo.allow_auto_merge,
          ...(repo.private !== undefined
            ? { private: repo.private, visibility: repo.private ? "private" : "public" }
            : {}),
          owner: { login: repo.owner, type: repo.ownerType },
        });
      }
      if (rest.startsWith("/issues")) {
        return this.issueRoute(method, rest, auth.token, fullName, query, body);
      }
      const compare = /^\/compare\/(.+)\.\.\.([0-9a-f]+)$/.exec(rest);
      if (method === "GET" && compare) {
        const [base, sha] = [compare[1] as string, compare[2] as string];
        const denied = this.tokenRefusal(auth.token, fullName, "contents", "read");
        if (denied) return denied;
        const inBase = this.options.contains?.(fullName, base, sha) === true;
        return reply(200, { status: inBase ? "behind" : "diverged" });
      }
      const protection = /^\/branches\/(.+)\/protection$/.exec(rest);
      if (method === "GET" && protection) {
        const name = protection[1] as string;
        const found = repo.protection[name];
        if (found) return reply(200, found);
        if (repo.protectedBranches.includes(name)) {
          return reply(403, { message: "Resource not accessible by integration" });
        }
        return reply(404, { message: "Branch not protected" });
      }
      const branch = /^\/(rules\/branches|branches)\/(.+)$/.exec(rest);
      if (method === "GET" && branch) {
        const name = branch[2] as string;
        if (branch[1] === "rules/branches") return reply(200, repo.rules[name] ?? []);
        const sha = this.options.headOf?.(fullName, decodeURIComponent(name));
        if (this.options.headOf && sha === undefined) {
          return reply(404, { message: "Branch not found" });
        }
        const parents = sha === undefined ? [] : (this.options.parentsOf?.(fullName, sha) ?? []);
        return reply(200, {
          name,
          protected: repo.protectedBranches.includes(name),
          ...(sha !== undefined
            ? { commit: { sha, parents: parents.map((p) => ({ sha: p })) } }
            : {}),
        });
      }
    }
    return reply(404, { message: "Not Found" });
  }

  /** `/repos/:owner/:repo/pulls…` and `/issues/:n/comments`. */
  private pullRoute(
    method: string,
    pathName: string,
    kind: string,
    rest: string,
    auth: { token?: IssuedToken; person?: string },
    body: unknown,
    query: URLSearchParams,
  ): Response {
    const fullName = pathName;
    const known = this.repos.get(fullName.toLowerCase());
    const onIssue = kind === "issues" ? /^\/(\d+)\/comments$/.exec(rest) : null;
    if (onIssue && known?.issues.some((i) => i.number === Number(onIssue[1]))) {
      return this.issueRoute(method, `/issues${rest}`, auth.token, fullName, query, body);
    }
    const write = method !== "GET";
    if (auth.person === undefined) {
      const refused = this.tokenRefusal(
        auth.token,
        fullName,
        "pull_requests",
        write ? "write" : "read",
      );
      if (refused) return refused;
    }
    const repo = this.repos.get(fullName.toLowerCase());
    if (!repo) return reply(404, { message: "Not Found" });
    const list = this.pulls.get(fullName.toLowerCase()) ?? [];
    this.pulls.set(fullName.toLowerCase(), list);
    const user = auth.person ?? "app";
    const input = (body ?? {}) as Record<string, unknown>;

    if (kind === "issues") {
      const match = /^\/(\d+)\/comments$/.exec(rest);
      const pull = match ? list.find((p) => p.number === Number(match[1])) : undefined;
      if (method !== "POST" || !pull) return reply(404, { message: "Not Found" });
      pull.comments.push({ user, body: String(input.body ?? "") });
      return reply(201, { id: pull.comments.length });
    }
    if (rest === "" && method === "POST") {
      const head = String(input.head ?? "");
      if (list.some((p) => p.head === head && p.state === "open")) {
        return reply(422, {
          message: `A pull request already exists for ${fullName.split("/")[0]}:${head}.`,
        });
      }
      const sha = this.options.headOf?.(fullName, head);
      if (this.options.headOf && sha === undefined) {
        return reply(422, { message: "Validation Failed: head is invalid" });
      }
      const pull: FakePull = {
        number: list.length + 1,
        node_id: `PR_${fullName}_${list.length + 1}`,
        author: user,
        title: String(input.title ?? ""),
        body: String(input.body ?? ""),
        head,
        base: String(input.base ?? repo.default_branch),
        draft: input.draft === true,
        state: "open",
        merged_at: null,
        closed_at: null,
        head_sha: sha ?? "0".repeat(40),
        auto_merge: null,
        checks: this.defaultChecks,
        check_runs: [],
        mergeable: "MERGEABLE",
        needs_approval: false,
        reviews: [],
        comments: [],
      };
      list.push(pull);
      return reply(201, this.restPull(fullName, pull));
    }
    if (rest === "" && method === "GET") {
      return reply(200, list.map((p) => this.restPull(fullName, p)).reverse());
    }
    const match = /^\/(\d+)(\/[a-z-]+)?$/.exec(rest);
    const pull = match ? list.find((p) => p.number === Number(match[1])) : undefined;
    if (!match || !pull) return reply(404, { message: "Not Found" });
    const sub = match[2] ?? "";
    if (sub === "" && method === "GET") return reply(200, this.restPull(fullName, pull));
    if (sub === "" && method === "PATCH") {
      if (typeof input.title === "string") pull.title = input.title;
      if (typeof input.body === "string") pull.body = input.body;
      if (input.state === "open" && pull.state === "closed") {
        if (pull.merged_at !== null)
          return reply(422, { message: "Cannot reopen a merged pull request" });
        pull.state = "open";
        pull.closed_at = null;
      } else if (input.state === "closed" && pull.state === "open") {
        pull.state = "closed";
        pull.closed_at = this.now().toISOString();
        pull.auto_merge = null;
      }
      return reply(200, this.restPull(fullName, pull));
    }
    if (sub === "/files" && method === "GET") {
      return reply(200, this.options.filesOf?.(fullName, pull) ?? []);
    }
    if (sub === "/reviews" && method === "POST") {
      const event = String(input.event ?? "COMMENT") as FakeReview["event"];
      if (event !== "COMMENT" && user === pull.author) {
        return reply(422, {
          message: `Unprocessable Entity: Can not ${event === "APPROVE" ? "approve" : "request changes on"} your own pull request`,
        });
      }
      const commit = typeof input.commit_id === "string" ? input.commit_id : "";
      if (commit !== "" && this.options.inPull?.(fullName, pull, commit) === false) {
        return reply(422, {
          message: "Unprocessable Entity: commit_id is not part of the pull request",
        });
      }
      const comments = (input.comments ?? []) as { path: string; line: number; body: string }[];
      const files = this.options.filesOf?.(fullName, pull);
      if (files !== undefined) {
        for (const comment of comments) {
          const file = files.find((f) => f.filename === comment.path);
          if (!file || !fakePatchLines(file.patch ?? "").has(comment.line)) {
            return reply(422, { message: "Unprocessable Entity: Line could not be resolved" });
          }
        }
      }
      pull.reviews.push({
        user,
        event,
        body: String(input.body ?? ""),
        commit_id: String(input.commit_id ?? ""),
        comments: comments.map((c) => ({ path: c.path, line: c.line, body: c.body })),
      });
      if (event === "APPROVE") {
        pull.needs_approval = false;
        this.autoMerge(fullName, pull);
      }
      return reply(200, {
        id: pull.reviews.length,
        html_url: `https://github.com/${fullName}/pull/${pull.number}#pullrequestreview-${pull.reviews.length}`,
      });
    }
    if (sub === "/update-branch" && method === "PUT") {
      const refused = this.tokenRefusal(auth.token, fullName, "contents", "write");
      if (refused) return refused;
      const head = this.headSha(fullName, pull);
      if (input.expected_head_sha !== undefined && input.expected_head_sha !== head) {
        return reply(422, { message: "expected head sha didn’t match current head ref." });
      }
      if (pull.mergeable === "CONFLICTING") {
        return reply(422, { message: "merge conflict between base and head" });
      }
      const land = () => {
        // The branch moved or was deleted meanwhile: GitHub drops the update.
        if (this.options.headOf && !this.options.headOf(fullName, pull.head)) return;
        if (this.headSha(fullName, pull) !== head) return;
        this.options.mergeBase?.(fullName, pull);
        // The checks run again at the new head.
        pull.check_runs = [];
        pull.checks = this.defaultChecks;
      };
      if (this.holdUpdates) this.heldUpdates.push(land);
      else land();
      return reply(202, { message: "Updating pull request branch." });
    }
    if (sub === "/merge" && method === "PUT") {
      if (pull.state !== "open") return reply(405, { message: "Pull Request is not mergeable" });
      if (typeof input.sha === "string" && input.sha !== this.headSha(fullName, pull)) {
        return reply(409, { message: "Head branch was modified. Review and try the merge again." });
      }
      if (!this.clean(fullName, pull))
        return reply(405, { message: "Pull Request is not mergeable" });
      pull.state = "closed";
      pull.merged_at = this.now().toISOString();
      pull.merged_with = String(input.merge_method ?? "merge");
      return reply(200, { merged: true, sha: pull.head_sha });
    }
    return reply(404, { message: "Not Found" });
  }

  private issueRoute(
    method: string,
    rest: string,
    token: IssuedToken | undefined,
    fullName: string,
    query: URLSearchParams,
    body: unknown,
  ): Response {
    const level = method === "GET" ? "read" : "write";
    const refused = this.tokenRefusal(token, fullName, "issues", level);
    if (refused) return refused;
    const issueRepo = this.knownRepo(fullName);
    const input = (body ?? {}) as Record<string, unknown>;
    try {
      if (rest === "/issues" && method === "GET") {
        const { body: list, link } = this.issues.list(issueRepo, query);
        return reply(200, list, link ? { link } : {});
      }
      if (rest === "/issues" && method === "POST") {
        return reply(201, this.issues.create(issueRepo, input));
      }
      if (rest === "/issues/comments" && method === "GET") {
        const { body: list, link } = this.issues.listComments(issueRepo, query);
        return reply(200, list, link ? { link } : {});
      }
      const app = `${this.appSlug}[bot]`;
      const comment = /^\/issues\/comments\/(\d+)$/.exec(rest);
      if (comment && method === "GET") {
        const found = this.issues.commentOf(issueRepo, Number(comment[1]));
        return reply(200, this.issues.restComment(issueRepo, found));
      }
      if (comment && method === "PATCH") {
        const edited = this.issues.editComment(
          issueRepo,
          Number(comment[1]),
          app,
          String(input.body ?? ""),
        );
        return reply(200, this.issues.restComment(issueRepo, edited));
      }
      const comments = /^\/issues\/(\d+)\/comments$/.exec(rest);
      if (comments && method === "GET") {
        const { body: list, link } = this.issues.listComments(
          issueRepo,
          query,
          Number(comments[1]),
        );
        return reply(200, list, link ? { link } : {});
      }
      if (comments && method === "POST") {
        const made = this.issues.comment(
          issueRepo,
          Number(comments[1]),
          app,
          String(input.body ?? ""),
        );
        return reply(201, this.issues.restComment(issueRepo, made));
      }
      const unblock = /^\/issues\/(\d+)\/dependencies\/blocked_by\/(\d+)$/.exec(rest);
      if (unblock && method === "DELETE") {
        return reply(
          200,
          this.issues.removeBlockedBy(issueRepo, Number(unblock[1]), Number(unblock[2])),
        );
      }
      const orphan = /^\/issues\/(\d+)\/sub_issue$/.exec(rest);
      if (orphan && method === "DELETE") {
        return reply(200, this.issues.removeSubIssue(issueRepo, Number(orphan[1]), input));
      }
      const label = /^\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(rest);
      if (label && !label[2] && method === "POST") {
        return reply(200, this.issues.addLabels(issueRepo, Number(label[1]), input));
      }
      if (label?.[2] && method === "DELETE") {
        const name = decodeURIComponent(label[2]);
        return reply(200, this.issues.removeLabel(issueRepo, Number(label[1]), name));
      }
      const one = /^\/issues\/(\d+)(\/sub_issues|\/dependencies\/blocked_by)?$/.exec(rest);
      if (one) {
        const number = Number(one[1]);
        if (!one[2] && method === "GET") {
          return reply(200, this.issues.read(issueRepo, number));
        }
        if (!one[2] && method === "PATCH") {
          return reply(200, this.issues.update(issueRepo, number, input));
        }
        if (one[2] === "/sub_issues" && method === "POST") {
          return reply(201, this.issues.addSubIssue(issueRepo, number, input));
        }
        if (one[2] === "/dependencies/blocked_by" && method === "POST") {
          return reply(201, this.issues.addBlockedBy(issueRepo, number, input));
        }
      }
    } catch (error) {
      if (error instanceof FakeError) return reply(error.status, { message: error.message });
      throw error;
    }
    return reply(404, { message: "Not Found" });
  }

  /** The GraphQL operations the engine sends, by name. */
  private graphql(auth: { token?: IssuedToken; person?: string }, body: unknown): Response {
    if (!auth.token && auth.person === undefined) return reply(401, { message: "Bad credentials" });
    const { query = "", variables = {} } = (body ?? {}) as {
      query?: string;
      variables?: Record<string, unknown>;
    };
    const operation = /^(?:query|mutation)\s+(\w+)/.exec(query.trim())?.[1];
    const byId = (id: unknown) => {
      for (const [fullName, list] of this.pulls) {
        const pull = list.find((p) => p.node_id === id);
        if (pull) return { fullName, pull, repo: this.repos.get(fullName) as FakeRepo };
      }
      return undefined;
    };
    const error = (message: string, type = "UNPROCESSABLE") =>
      reply(200, { data: null, errors: [{ type, message }] });
    switch (operation) {
      case "BoardPullRequests": {
        const ids = (variables.ids ?? []) as string[];
        const nodes = ids.map((id) => {
          const found = byId(id);
          if (!found) return null;
          const { fullName, pull } = found;
          return {
            id: pull.node_id,
            number: pull.number,
            url: `https://github.com/${found.repo.owner}/${found.repo.name}/pull/${pull.number}`,
            state: pull.merged_at !== null ? "MERGED" : pull.state === "closed" ? "CLOSED" : "OPEN",
            isDraft: pull.draft,
            mergedAt: pull.merged_at,
            closedAt: pull.merged_at ?? pull.closed_at,
            mergeable: pull.mergeable,
            mergeStateStatus: this.mergeState(fullName, pull),
            headRefOid: this.headSha(fullName, pull),
            baseRefName: pull.base,
            baseRefOid:
              this.options.headOf?.(fullName, pull.base) ??
              this.baseShas.get(`${fullName.toLowerCase()}:${pull.base}`) ??
              "b".repeat(40),
            autoMergeRequest:
              pull.auto_merge === null ? null : { enabledAt: "2026-01-01T00:00:00Z" },
            commits: {
              nodes: [
                {
                  commit: {
                    oid: this.headSha(fullName, pull),
                    parents: {
                      nodes: (
                        this.options.parentsOf?.(fullName, this.headSha(fullName, pull)) ?? []
                      ).map((oid) => ({ oid })),
                    },
                    statusCheckRollup: pull.checks === null ? null : { state: pull.checks },
                  },
                },
              ],
            },
          };
        });
        return reply(200, {
          data: {
            nodes,
            rateLimit: this.spend(),
          },
        });
      }
      case "BoardPullRequestChecks": {
        const found = byId(variables.id);
        if (!found) return reply(200, { data: { node: null } });
        const { fullName, pull } = found;
        const head = this.headSha(fullName, pull);
        const nodes = pull.check_runs.map((c) =>
          c.status
            ? {
                __typename: "StatusContext",
                context: c.name,
                state: c.conclusion ?? "PENDING",
                targetUrl: c.url ?? null,
                description: c.summary ?? null,
                isRequired: c.required,
              }
            : {
                __typename: "CheckRun",
                name: c.name,
                status: c.conclusion === null ? "IN_PROGRESS" : "COMPLETED",
                conclusion: c.conclusion,
                detailsUrl: c.url ?? null,
                title: c.title ?? null,
                summary: c.summary ?? null,
                text: c.text ?? null,
                databaseId: c.job ?? 1000 + pull.check_runs.indexOf(c),
                isRequired: c.required,
                checkSuite: { app: { slug: c.job !== undefined ? "github-actions" : "ci-app" } },
              },
        );
        // Pages of 100, as GitHub gives them; the cursor is the next offset.
        const start = typeof variables.after === "string" ? Number(variables.after) : 0;
        this.checkPages += 1;
        return reply(200, {
          data: {
            rateLimit: this.spend(),
            node: {
              headRefOid: head,
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: head,
                      statusCheckRollup:
                        pull.checks === null
                          ? null
                          : {
                              contexts: {
                                pageInfo: {
                                  hasNextPage: start + CHECKS_PAGE < nodes.length,
                                  endCursor: String(start + CHECKS_PAGE),
                                },
                                nodes: nodes.slice(start, start + CHECKS_PAGE),
                              },
                            },
                    },
                  },
                ],
              },
            },
          },
        });
      }
      case "BoardMarkReady": {
        const found = byId(variables.id);
        if (!found) return error("Could not resolve to a node", "NOT_FOUND");
        found.pull.draft = false;
        return reply(200, {
          data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
        });
      }
      case "BoardEnableAutoMerge": {
        const found = byId(variables.id);
        if (!found) return error("Could not resolve to a node", "NOT_FOUND");
        const { pull, repo, fullName } = found;
        if (!repo.allow_auto_merge) {
          return error("Pull request Auto merge is not allowed for this repository");
        }
        if (pull.state !== "open") return error("Pull request is closed");
        if (this.clean(fullName, pull))
          return error("Pull request Pull request is in clean status");
        pull.auto_merge = { method: String(variables.method ?? "MERGE").toLowerCase() };
        this.autoMerge(fullName, pull);
        return reply(200, {
          data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: {} } } },
        });
      }
      case "BoardDisableAutoMerge": {
        const found = byId(variables.id);
        if (!found) return error("Could not resolve to a node", "NOT_FOUND");
        found.pull.auto_merge = null;
        return reply(200, {
          data: { disablePullRequestAutoMerge: { pullRequest: { number: found.pull.number } } },
        });
      }
      default:
        return this.issueGraphql(auth.token, body);
    }
  }

  /** `POST /graphql`: the adapter's operations; errors answer 200 with `errors`, as GitHub's do. */
  private issueGraphql(token: IssuedToken | undefined, body: unknown): Response {
    if (!token) return reply(401, { message: "Bad credentials" });
    try {
      const data = this.issues.graphql(
        (body ?? {}) as { query?: string; variables?: Record<string, unknown> },
        (owner, name) => {
          const fullName = `${owner}/${name}`;
          const refused = this.tokenRefusal(token, fullName, "issues", "read");
          if (refused || !this.repos.has(fullName.toLowerCase())) {
            throw new FakeError(
              200,
              `Could not resolve to a Repository with the name '${fullName}'.`,
            );
          }
          return this.knownRepo(fullName);
        },
        (org, write) => {
          const installation = this.installations.find((i) => i.id === token.installation);
          const has = token.permissions.organization_projects;
          if (
            installation?.account.toLowerCase() !== org.toLowerCase() ||
            !(has === "write" || (!write && has === "read"))
          ) {
            throw new FakeError(200, "Resource not accessible by integration");
          }
        },
      );
      return reply(200, { data });
    } catch (error) {
      if (error instanceof FakeError) {
        return reply(200, { data: null, errors: [{ message: error.message }] });
      }
      throw error;
    }
  }

  /** Why a token can't make a call on `fullName` needing `name: level`; `undefined` when it can. */
  private tokenRefusal(
    token: IssuedToken | undefined,
    fullName: string,
    name: string,
    level: "read" | "write",
  ): Response | undefined {
    if (!token) return reply(401, { message: "Bad credentials" });
    const installation = this.installations.find((i) => i.id === token.installation);
    if (!installation || installation !== this.installationOn(fullName)) {
      return reply(404, { message: "Not Found" });
    }
    const [, repoName] = fullName.split("/");
    if (
      token.repositories &&
      !token.repositories.some((r) => r.toLowerCase() === repoName?.toLowerCase())
    ) {
      return reply(404, { message: "Not Found" });
    }
    const has = token.permissions[name] ?? (name === "metadata" ? "read" : undefined);
    if (!(has === "write" || (level === "read" && has === "read"))) {
      return reply(403, { message: "Resource not accessible by integration" });
    }
    return undefined;
  }
}

/** The new version's lines a patch shows, where a review comment can go. */
function fakePatchLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let line = 0;
  for (const text of patch.replace(/\n$/, "").split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (text.startsWith("-") || text.startsWith("\\")) continue;
    lines.add(line);
    line += 1;
  }
  return lines;
}

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
