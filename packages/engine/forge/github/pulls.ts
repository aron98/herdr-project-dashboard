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
  auto_merge: boolean;
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN` (the poll's only). */
  mergeable?: string;
  /** GitHub's `mergeStateStatus`: `CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, … (the poll's only). */
  merge_state?: string;
  /** The rollup of the checks at its head (`SUCCESS`, `FAILURE`, `PENDING`, …), `null` without any. */
  checks?: string | null;
}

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
      autoMergeRequest { enabledAt }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  }
  rateLimit { limit remaining resetAt }
}`;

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
  autoMergeRequest?: { enabledAt?: string } | null;
  commits?: { nodes?: { commit?: { statusCheckRollup?: { state?: string } | null } }[] };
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
   * Reads the pull requests `ids` in one request (§8.5): their state, draft
   * or ready, merged, mergeability and merge state, auto-merge, head commit
   * and checks; and the budget left. An id GitHub no longer knows is left
   * out.
   */
  async poll(ids: readonly string[]): Promise<{ pulls: PullRequest[]; rateLimit?: RateLimit }> {
    const data = await this.app.graphql<{
      nodes?: (PolledNode | null)[];
      rateLimit?: { limit?: number; remaining?: number; resetAt?: string };
    }>(this.repo, POLL_QUERY, { ids: [...ids] });
    const pulls: PullRequest[] = [];
    for (const node of data.nodes ?? []) {
      if (!node?.id || node.number === undefined || node.state === undefined) continue;
      pulls.push({
        number: node.number,
        url: node.url ?? "",
        id: node.id,
        state: node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : "open",
        draft: node.isDraft === true,
        merged_at: node.mergedAt ?? null,
        closed_at: node.state === "CLOSED" ? (node.closedAt ?? null) : null,
        head: node.headRefOid ?? "",
        auto_merge: node.autoMergeRequest != null,
        ...(node.mergeable !== undefined ? { mergeable: node.mergeable } : {}),
        ...(node.mergeStateStatus !== undefined ? { merge_state: node.mergeStateStatus } : {}),
        checks: node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
      });
    }
    const limit = data.rateLimit;
    return {
      pulls,
      ...(limit?.limit !== undefined && limit.remaining !== undefined && limit.resetAt
        ? {
            rateLimit: {
              limit: limit.limit,
              remaining: limit.remaining,
              resetAt: new Date(limit.resetAt),
            },
          }
        : {}),
    };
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
