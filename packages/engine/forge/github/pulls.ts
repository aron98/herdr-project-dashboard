/**
 * Pull requests on GitHub (§8.5, §8.6): the forge adapter's steps, as API
 * calls from the engine with the board's App (its installation token), or
 * with the person's token for their decisions (`[github]
 * person_token_file`, Q7). REST where GitHub has it; GraphQL for what it
 * hasn't (marking ready, auto-merge) and for the poll, which reads every
 * followed pull request of a repository in one request.
 */
import type { MergeMethod, PrState } from "@herdr-board/core";
import { type GitHubApp, GitHubError } from "./app.ts";
import { type GitHubRepo, repoName } from "./remote.ts";

/** A pull request as the engine reads it. */
export interface PullRequest {
  number: number;
  url: string;
  /** GitHub's GraphQL node id. */
  id: string;
  state: PrState;
  draft: boolean;
  merged_at: string | null;
  closed_at: string | null;
  /** Its head commit. */
  head: string;
  /** The parents of its head commit, first parent first (the poll's only). */
  parents?: string[];
  auto_merge: boolean;
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN` (the poll's only). */
  mergeable?: string;
  /** GitHub's `mergeStateStatus`: `CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, … (the poll's only). */
  merge_state?: string;
  /** The rollup of the checks at its head (`SUCCESS`, `FAILURE`, `PENDING`, …), `null` without any. */
  checks?: string | null;
  /** Its base branch and that branch's head commit (the poll's only). */
  base?: string;
  base_sha?: string;
}

/** A check at a pull request's head (§8.5). */
export interface PullCheck {
  name: string;
  /** Whether the base branch's rules require it. */
  required: boolean;
  state: "pending" | "passing" | "failing";
  /** How it ended (`failure`, `timed_out`, `cancelled`, `success`, …), or its status while pending; lower case. */
  conclusion: string;
  url?: string;
  /** Its output: title, summary and text. */
  output?: string;
  /** The GitHub Actions job it is, for the job's log. */
  job?: number;
}

/** A check run's conclusions that count as failing (§8.5): a failure, a time-out or cancellation. */
const FAILING_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"]);
/** A commit status's states that count as failing. */
const FAILING_STATUSES = new Set(["FAILURE", "ERROR"]);
/** The longest output a fix request keeps of a check (its text can be long). */
const MAX_OUTPUT = 10_000;

/** A finding placed on a line of the pull request's diff. */
export interface ReviewComment {
  path: string;
  line: number;
  body: string;
}

/** What turning auto-merge on did. */
export type AutoMergeOutcome =
  /** It is on: GitHub merges once the checks and rules allow. */
  | "enabled"
  /** It could merge at once, so it was merged (GitHub turns auto-merge on only for one that waits). */
  | "merged"
  /** The repository doesn't allow auto-merge: the engine merges once it is mergeable (§8.5). */
  | "not_allowed";

/** How much of GitHub's GraphQL budget is left, from a poll's answer. */
export interface RateLimit {
  limit: number;
  remaining: number;
  resetAt: Date;
}

interface RestPull {
  number: number;
  html_url: string;
  node_id: string;
  state: "open" | "closed";
  draft?: boolean;
  merged_at?: string | null;
  closed_at?: string | null;
  head: { sha: string; ref: string };
  auto_merge?: unknown;
}

function fromRest(pull: RestPull): PullRequest {
  const merged = pull.merged_at != null;
  return {
    number: pull.number,
    url: pull.html_url,
    id: pull.node_id,
    state: merged ? "merged" : pull.state,
    draft: pull.draft === true,
    merged_at: pull.merged_at ?? null,
    closed_at: merged ? null : (pull.closed_at ?? null),
    head: pull.head.sha,
    auto_merge: pull.auto_merge != null,
  };
}

const POLL_QUERY = `query BoardPullRequests($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      number
      url
      state
      isDraft
      mergedAt
      closedAt
      mergeable
      mergeStateStatus
      headRefOid
      baseRefName
      baseRefOid
      autoMergeRequest { enabledAt }
      commits(last: 1) {
        nodes { commit { oid parents(first: 3) { nodes { oid } } statusCheckRollup { state } } }
      }
    }
  }
  rateLimit { limit remaining resetAt }
}`;

const CHECKS_QUERY = `query BoardPullRequestChecks($id: ID!, $after: String) {
  rateLimit { limit remaining resetAt }
  node(id: $id) {
    ... on PullRequest {
      headRefOid
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                    title
                    summary
                    text
                    databaseId
                    isRequired(pullRequestId: $id)
                    checkSuite { app { slug } }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    description
                    isRequired(pullRequestId: $id)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/** The most pages of check contexts read for one head (100 each). */
const MAX_CHECK_PAGES = 20;

/** `rateLimit` of a GraphQL answer. */
interface RateLimitNode {
  limit?: number;
  remaining?: number;
  resetAt?: string;
}

function rateLimitOf(node: RateLimitNode | undefined): RateLimit | undefined {
  if (node?.limit === undefined || node.remaining === undefined || !node.resetAt) return undefined;
  return { limit: node.limit, remaining: node.remaining, resetAt: new Date(node.resetAt) };
}

interface ChecksPage {
  rateLimit?: RateLimitNode;
  node?: {
    headRefOid?: string;
    commits?: {
      nodes?: {
        commit?: {
          oid?: string;
          statusCheckRollup?: {
            contexts?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              nodes?: (CheckContextNode | null)[];
            };
          } | null;
        };
      }[];
    };
  } | null;
}

interface CheckContextNode {
  __typename?: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  title?: string | null;
  summary?: string | null;
  text?: string | null;
  databaseId?: number | null;
  isRequired?: boolean;
  checkSuite?: { app?: { slug?: string } | null } | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
  description?: string | null;
}

/** A check run or commit status as the engine reads it. */
function checkOf(node: CheckContextNode): PullCheck | undefined {
  const required = node.isRequired === true;
  if (node.__typename === "StatusContext" || node.context !== undefined) {
    if (!node.context) return undefined;
    const state = (node.state ?? "PENDING").toUpperCase();
    return {
      name: node.context,
      required,
      state: FAILING_STATUSES.has(state) ? "failing" : state === "SUCCESS" ? "passing" : "pending",
      conclusion: state.toLowerCase(),
      ...(node.targetUrl ? { url: node.targetUrl } : {}),
      ...(node.description?.trim() ? { output: node.description.trim() } : {}),
    };
  }
  if (!node.name) return undefined;
  const conclusion = node.conclusion?.toUpperCase();
  const output = [node.title, node.summary, node.text]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part !== "")
    .join("\n\n");
  return {
    name: node.name,
    required,
    state:
      conclusion === undefined || conclusion === ""
        ? "pending"
        : FAILING_CONCLUSIONS.has(conclusion)
          ? "failing"
          : "passing",
    conclusion: (conclusion ?? node.status ?? "pending").toLowerCase(),
    ...(node.detailsUrl ? { url: node.detailsUrl } : {}),
    ...(output !== ""
      ? { output: output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}\n…` : output }
      : {}),
    ...(node.checkSuite?.app?.slug === "github-actions" && typeof node.databaseId === "number"
      ? { job: node.databaseId }
      : {}),
  };
}

const MARK_READY = `mutation BoardMarkReady($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;

const ENABLE_AUTO_MERGE = `mutation BoardEnableAutoMerge($id: ID!, $method: PullRequestMergeMethod!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) {
    pullRequest { autoMergeRequest { enabledAt } }
  }
}`;

const DISABLE_AUTO_MERGE = `mutation BoardDisableAutoMerge($id: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { number } }
}`;

interface PolledNode {
  id?: string;
  number?: number;
  url?: string;
  state?: "OPEN" | "CLOSED" | "MERGED";
  isDraft?: boolean;
  mergedAt?: string | null;
  closedAt?: string | null;
  mergeable?: string;
  mergeStateStatus?: string;
  headRefOid?: string;
  baseRefName?: string;
  baseRefOid?: string;
  autoMergeRequest?: { enabledAt?: string } | null;
  commits?: {
    nodes?: {
      commit?: {
        oid?: string;
        parents?: { nodes?: ({ oid?: string } | null)[] };
        statusCheckRollup?: { state?: string } | null;
      };
    }[];
  };
}

/** The pull requests of one repository, through the board's App. */
export class GitHubPulls {
  private readonly base: string;

  constructor(
    private readonly app: GitHubApp,
    readonly repo: GitHubRepo,
  ) {
    this.base = `/repos/${repoName(repo)}`;
  }

  /** The newest pull request from `branch`, in any state; `undefined` without one. */
  async findByHead(branch: string): Promise<PullRequest | undefined> {
    const head = encodeURIComponent(`${this.repo.owner}:${branch}`);
    const found = await this.app.request<RestPull[]>(
      this.repo,
      "GET",
      `${this.base}/pulls?head=${head}&state=all&sort=created&direction=desc&per_page=10`,
    );
    const pull = found.find((p) => p.head.ref === branch);
    return pull === undefined ? undefined : fromRest(pull);
  }

  async get(number: number): Promise<PullRequest> {
    return fromRest(
      await this.app.request<RestPull>(this.repo, "GET", `${this.base}/pulls/${number}`),
    );
  }

  /** Opens a pull request, a draft when `draft` (§8.5). */
  async open(request: {
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }): Promise<PullRequest> {
    return fromRest(
      await this.app.request<RestPull>(this.repo, "POST", `${this.base}/pulls`, request),
    );
  }

  /** Writes the title and body, and reopens it with `state: "open"`. */
  async update(
    number: number,
    fields: { title?: string; body?: string; state?: "open" | "closed" },
  ): Promise<PullRequest> {
    return fromRest(
      await this.app.request<RestPull>(this.repo, "PATCH", `${this.base}/pulls/${number}`, fields),
    );
  }

  /** A comment on the pull request's conversation. */
  async comment(number: number, body: string, token?: string): Promise<void> {
    const path = `${this.base}/issues/${number}/comments`;
    if (token === undefined) await this.app.request(this.repo, "POST", path, { body });
    else await this.app.requestAs(token, "POST", path, { body });
  }

  /** Marks a draft ready for review. */
  async markReady(id: string): Promise<void> {
    await this.app.graphql(this.repo, MARK_READY, { id });
  }

  /**
   * The lines of the pull request's diff a review comment can go on: for
   * each file, the lines of its new version that the diff shows (added or
   * context).
   */
  async diffLines(number: number): Promise<Map<string, Set<number>>> {
    const lines = new Map<string, Set<number>>();
    for (let page = 1; page <= 30; page += 1) {
      const files = await this.app.request<{ filename: string; patch?: string }[]>(
        this.repo,
        "GET",
        `${this.base}/pulls/${number}/files?per_page=100&page=${page}`,
      );
      for (const file of files) lines.set(file.filename, patchLines(file.patch ?? ""));
      if (files.length < 100) break;
    }
    return lines;
  }

  /**
   * Posts a review at `commit` (§8.5): `COMMENT`, `APPROVE` or
   * `REQUEST_CHANGES`, with inline comments; as the person with `token`.
   */
  async review(
    number: number,
    review: {
      commit: string;
      body: string;
      event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
      comments?: ReviewComment[];
    },
    token?: string,
  ): Promise<void> {
    const body = {
      commit_id: review.commit,
      body: review.body,
      event: review.event,
      ...(review.comments && review.comments.length > 0
        ? { comments: review.comments.map((c) => ({ ...c, side: "RIGHT" })) }
        : {}),
    };
    const path = `${this.base}/pulls/${number}/reviews`;
    if (token === undefined) await this.app.request(this.repo, "POST", path, body);
    else await this.app.requestAs(token, "POST", path, body);
  }

  /**
   * Turns auto-merge on with `method` (§8.5). One that can merge at once is
   * merged at once, since GitHub turns auto-merge on only for one that still
   * waits; a repository that doesn't allow auto-merge answers `not_allowed`.
   */
  async enableAutoMerge(
    pull: Pick<PullRequest, "id" | "number" | "head">,
    method: MergeMethod,
  ): Promise<AutoMergeOutcome> {
    try {
      await this.app.graphql(this.repo, ENABLE_AUTO_MERGE, {
        id: pull.id,
        method: method.toUpperCase(),
      });
      return "enabled";
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 422) throw error;
      if (/clean status|unstable status/i.test(error.message)) {
        await this.merge(pull, method);
        return "merged";
      }
      if (/auto.?merge is not allowed|not allowed for this repository/i.test(error.message)) {
        return "not_allowed";
      }
      throw error;
    }
  }

  async disableAutoMerge(id: string): Promise<void> {
    try {
      await this.app.graphql(this.repo, DISABLE_AUTO_MERGE, { id });
    } catch (error) {
      // Already off: nothing to do.
      if (error instanceof GitHubError && /not enabled|no auto.?merge/i.test(error.message)) return;
      throw error;
    }
  }

  /** Merges now, at `head` (refused if the branch moved meanwhile). */
  async merge(pull: Pick<PullRequest, "number" | "head">, method: MergeMethod): Promise<void> {
    await this.app.request(this.repo, "PUT", `${this.base}/pulls/${pull.number}/merge`, {
      merge_method: method,
      sha: pull.head,
    });
  }

  /**
   * Asks GitHub to merge the base into the pull request's branch ("update
   * branch", §8.5), if its head is still `head`. GitHub does it in the
   * background: a later poll sees the new head.
   */
  async updateBranch(number: number, head: string): Promise<void> {
    await this.app.request(this.repo, "PUT", `${this.base}/pulls/${number}/update-branch`, {
      expected_head_sha: head,
    });
  }

  /** The branch's head commit and its parents, or `undefined` when the branch doesn't exist. */
  async branchHead(branch: string): Promise<{ head: string; parents: string[] } | undefined> {
    try {
      const { commit } = await this.app.request<{
        commit: { sha: string; parents?: { sha: string }[] };
      }>(this.repo, "GET", `${this.base}/branches/${encodeURIComponent(branch)}`);
      return { head: commit.sha, parents: (commit.parents ?? []).map((p) => p.sha) };
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** Whether the branch `base` contains the commit `sha`. */
  async contains(base: string, sha: string): Promise<boolean> {
    try {
      const { status } = await this.app.request<{ status?: string }>(
        this.repo,
        "GET",
        `${this.base}/compare/${encodeURIComponent(base)}...${sha}?per_page=1`,
      );
      return status === "identical" || status === "behind";
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return false;
      throw error;
    }
  }

  /**
   * The checks at the pull request's head (§8.5): each check run and
   * commit status, whether the base branch's rules require it, and how it
   * stands; with the head they were read at, the requests it took and the
   * budget left. A budget used up between pages is a rate-limit error, since
   * the rest can't be read before its reset.
   */
  async checks(id: string): Promise<{
    head: string;
    checks: PullCheck[];
    requests: number;
    rateLimit: RateLimit | undefined;
  }> {
    let requests = 0;
    let rateLimit: RateLimit | undefined;
    const checks: PullCheck[] = [];
    let head: string | undefined;
    let after: string | null = null;
    // Page by page: a head can have more contexts than one page holds.
    for (let page = 0; page < MAX_CHECK_PAGES; page += 1) {
      const data: ChecksPage = await this.app.graphql<ChecksPage>(this.repo, CHECKS_QUERY, {
        id,
        after,
      });
      requests += 1;
      rateLimit = rateLimitOf(data.rateLimit) ?? rateLimit;
      const commit = data.node?.commits?.nodes?.[0]?.commit;
      const at = commit?.oid ?? data.node?.headRefOid ?? "";
      // The head moved between pages: the caller sees the new one.
      if (head !== undefined && at !== head) return { head: at, checks, requests, rateLimit };
      head = at;
      const contexts = commit?.statusCheckRollup?.contexts;
      for (const node of contexts?.nodes ?? []) {
        const check = node ? checkOf(node) : undefined;
        if (check) checks.push(check);
      }
      const next = contexts?.pageInfo;
      if (!next?.hasNextPage || !next.endCursor) break;
      if (rateLimit !== undefined && rateLimit.remaining <= 0) {
        throw new GitHubError(
          "GitHub's budget is used up while reading a pull request's checks",
          403,
          rateLimit.resetAt,
        );
      }
      after = next.endCursor;
    }
    return { head: head ?? "", checks, requests, rateLimit };
  }

  /**
   * The last `lines` lines of a GitHub Actions job's log (§8.5); this needs
   * the App's `actions: read`. `undefined` when GitHub doesn't give it (no
   * such permission, or the log is gone).
   */
  async jobLog(job: number, lines = 200): Promise<string | undefined> {
    try {
      const text = await this.app.requestText(this.repo, `${this.base}/actions/jobs/${job}/logs`);
      const all = text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
      return all.slice(-lines).join("\n");
    } catch (error) {
      if (error instanceof GitHubError && error.waitUntil !== undefined) throw error;
      return undefined;
    }
  }

  /**
   * Reads the pull requests `ids` in one request (§8.5): their state, draft
   * or ready, merged, mergeability and merge state, auto-merge, head commit
   * and checks; and the budget left. An id GitHub no longer knows is left
   * out.
   */
  async poll(ids: readonly string[]): Promise<{ pulls: PullRequest[]; rateLimit?: RateLimit }> {
    const data = await this.app.graphql<{
      nodes?: (PolledNode | null)[];
      rateLimit?: RateLimitNode;
    }>(this.repo, POLL_QUERY, { ids: [...ids] });
    const pulls: PullRequest[] = [];
    for (const node of data.nodes ?? []) {
      if (!node?.id || node.number === undefined || node.state === undefined) continue;
      const commit = node.commits?.nodes?.[0]?.commit;
      pulls.push({
        number: node.number,
        url: node.url ?? "",
        id: node.id,
        state: node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : "open",
        draft: node.isDraft === true,
        merged_at: node.mergedAt ?? null,
        closed_at: node.state === "CLOSED" ? (node.closedAt ?? null) : null,
        head: node.headRefOid ?? "",
        ...(commit?.parents?.nodes !== undefined && commit.oid === node.headRefOid
          ? { parents: commit.parents.nodes.flatMap((p) => (p?.oid ? [p.oid] : [])) }
          : {}),
        auto_merge: node.autoMergeRequest != null,
        ...(node.mergeable !== undefined ? { mergeable: node.mergeable } : {}),
        ...(node.mergeStateStatus !== undefined ? { merge_state: node.mergeStateStatus } : {}),
        checks: commit?.statusCheckRollup?.state ?? null,
        ...(node.baseRefName ? { base: node.baseRefName } : {}),
        ...(node.baseRefOid ? { base_sha: node.baseRefOid } : {}),
      });
    }
    const rateLimit = rateLimitOf(data.rateLimit);
    return { pulls, ...(rateLimit !== undefined ? { rateLimit } : {}) };
  }
}

/**
 * The lines of a file's new version that a unified diff's hunks show
 * (added or context): where GitHub takes a review comment on the `RIGHT`
 * side.
 */
export function patchLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let line = 0;
  let inHunk = false;
  for (const text of patch.replace(/\n$/, "").split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (text.startsWith("-")) continue;
    if (text.startsWith("\\")) continue;
    if (text.startsWith("+") || text.startsWith(" ") || text === "") {
      lines.add(line);
      line += 1;
    }
  }
  return lines;
}
