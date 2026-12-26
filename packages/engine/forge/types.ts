/**
 * The forge interface (§8.6): what the pull request lifecycle (§8.5) needs
 * of the place a project's repository is hosted at. GitHub (`github/`) is
 * called from the engine, Bitbucket Data Center (`bitbucket/`) on a node.
 *
 * An adapter never turns a lost or unclear answer into a definite one: it
 * throws a {@link ForgeError}, whose `status` is 400 to 499 only when the
 * forge itself refused the request. Every step can be asked for again after
 * an error, as the lost answer may have been a yes.
 */
import type { MergeMethod, PrForge, PrState } from "@herdr-board/core";
import type { ExecOptions, ExecResult } from "../runtime/types.ts";

/** An answer of a forge's that isn't a success, or no answer. */
export class ForgeError extends Error {
  constructor(
    message: string,
    /** The HTTP status; 0 without a (clear) answer. */
    readonly status: number,
    /** When the forge's rate limit refused the call: the time to send nothing until (§8.5). */
    readonly waitUntil?: Date,
  ) {
    super(message);
    this.name = "ForgeError";
  }
}

/** How the message of a {@link ForgeUnreachable} starts, and so an item that says a ticket waits. */
export const WAITS_FOR = "waits for ";

/**
 * The forge can't be reached now: the node its steps run on is away, or
 * doesn't get through to it (a VPN that is down). Steps and polls wait
 * rather than fail (§8.6). The request may still have arrived.
 */
export class ForgeUnreachable extends ForgeError {
  /** `what` the forge's steps wait for: `node laptop, which can't be reached`. */
  constructor(what: string) {
    super(`${WAITS_FOR}${what}`, 0);
    this.name = "ForgeUnreachable";
  }
}

/** The forge says that the pull request doesn't exist (any more): someone deleted it. */
export class PullRequestDeleted extends ForgeError {}

/** A pull request as the engine reads it. */
export interface PullRequest {
  number: number;
  url: string;
  /** The forge's id for it (GitHub's GraphQL node id, Bitbucket's number). */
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
  /**
   * In GitHub's words (`mergeStateStatus`), which other adapters translate
   * to: `CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, … (the poll's only).
   */
  merge_state?: string;
  /** The rollup of the checks at its head (`SUCCESS`, `FAILURE`, `PENDING`, …), `null` without any. */
  checks?: string | null;
  /** Its base branch and that branch's head commit (the poll's only). */
  base?: string;
  base_sha?: string;
  /** What the forge says holds the merge, when it says so (Bitbucket's merge checks; the poll's only). */
  holds?: string[];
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

/** A finding placed on a line of the pull request's diff. */
export interface ReviewComment {
  path: string;
  line: number;
  body: string;
}

/** What turning auto-merge on did. */
export type AutoMergeOutcome =
  /** It is on: the forge merges once the checks and rules allow. */
  | "enabled"
  /** It could merge at once, so it was merged (GitHub turns auto-merge on only for one that waits). */
  | "merged"
  /** No auto-merge there: the engine merges once it is mergeable (§8.5). */
  | "not_allowed";

/** How much of the forge's request budget is left. */
export interface RateLimit {
  limit: number;
  remaining: number;
  resetAt: Date;
}

export interface PullReview {
  commit: string;
  body: string;
  event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
  /** The findings to place in the diff, of an agent review; left out for a decision. */
  comments?: ReviewComment[];
}

/** The pull requests of one repository. */
export interface ForgePulls {
  /** The repository's default branch. */
  defaultBranch(): Promise<string>;
  /** The newest pull request from `branch`, in any state; `undefined` without one. */
  findByHead(branch: string): Promise<PullRequest | undefined>;
  get(number: number): Promise<PullRequest>;
  /** Opens a pull request, a draft when `draft` and the forge has drafts. */
  open(request: {
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }): Promise<PullRequest>;
  /**
   * Writes the title and body, and closes or reopens it with `state`. One
   * the forge can't reopen is a {@link ForgeError} with status 422.
   */
  update(
    number: number,
    fields: { title?: string; body?: string; state?: "open" | "closed" },
  ): Promise<PullRequest>;
  /**
   * A comment on the conversation. `key` names what it says, once and for
   * all: a forge whose posting takes several requests puts it in the text,
   * and posts nothing that is there already.
   */
  comment(number: number, body: string, key: string, token?: string): Promise<void>;
  /** Marks a draft ready for review. */
  markReady(id: string): Promise<void>;
  /** The lines of the diff a review comment can go on, by file (its new version's). */
  diffLines(number: number): Promise<Map<string, Set<number>>>;
  /**
   * Posts a review at its commit; `key` as in {@link comment}. A commit or
   * place the forge refuses is a {@link ForgeError} with status 422. Resolves
   * with the review's address, also when it was there already, if the forge
   * says it.
   */
  review(
    number: number,
    review: PullReview,
    key: string,
    token?: string,
  ): Promise<string | undefined>;
  /** Turns auto-merge on, or merges now, or says that the forge has none. */
  enableAutoMerge(
    pull: Pick<PullRequest, "id" | "number" | "head">,
    method: MergeMethod,
  ): Promise<AutoMergeOutcome>;
  disableAutoMerge(id: string): Promise<void>;
  /** Merges now, at `head` (refused if the branch moved meanwhile). */
  merge(pull: Pick<PullRequest, "number" | "head">, method: MergeMethod): Promise<void>;
  /** Asks the forge to merge the base into a branch it calls `BEHIND`, if its head is still `head`. */
  updateBranch(number: number, head: string): Promise<void>;
  /** The branch's head commit and its parents, or `undefined` when the branch doesn't exist. */
  branchHead(branch: string): Promise<{ head: string; parents: string[] } | undefined>;
  /** Whether the branch `base` contains the commit `sha`. */
  contains(base: string, sha: string): Promise<boolean>;
  /** The checks at the head, the head they were read at, the requests it took and the budget left. */
  checks(id: string): Promise<{
    head: string;
    checks: PullCheck[];
    requests: number;
    rateLimit: RateLimit | undefined;
  }>;
  /** The end of a check's log, when the forge gives it. */
  jobLog(job: number): Promise<string | undefined>;
  /**
   * Reads the pull requests `ids`. One that couldn't be read is left out,
   * with `error` saying why; one the forge says was deleted is in `deleted`.
   */
  poll(ids: readonly string[]): Promise<{
    pulls: PullRequest[];
    deleted?: string[];
    rateLimit?: RateLimit;
    error?: unknown;
  }>;
}

/** Runs a command on the run's node (the node runtime's `exec`). */
export type NodeExec = (argv: string[], options: ExecOptions) => Promise<ExecResult>;

export interface BranchPush {
  /** The clone (or worktree) to push from, on the node. */
  clone: string;
  /** `<commit or branch>:refs/heads/<branch>`. */
  refspec: string;
  /**
   * `--force-with-lease` for the pushed ref: the commit the remote branch
   * must still be at, or `""` when it must not exist (§8.5). A plain push
   * (fast-forward only) without it.
   */
  lease?: { ref: string; expected: string };
}

export type PushOutcome =
  | { ok: true; stdout: string; stderr: string }
  | {
      ok: false;
      /** Why, for `pr_failed` or `integration_failed`. */
      reason: string;
      /** The remote refused it (a lease that no longer holds, a rule), rather than it not running. */
      refused: boolean;
      /** Refused because the remote branch isn't at the lease's commit. */
      stale?: boolean;
      /** The node that pushes can't be reached: the push waits (§8.6). */
      unreachable?: boolean;
    };

/** A project's repository on its forge. */
export interface ForgeRepo {
  readonly kind: PrForge;
  /** The forge's name, for messages: `GitHub`. */
  readonly label: string;
  /** The repository as the ticket's record names it: `owner/name`. */
  readonly name: string;
  /** What tells this repository from every other, on any forge. */
  readonly key: string;
  /** Until when the forge asked for nothing, as told to anything that shares its budget (§14.6). */
  waitUntil?(now: Date): Date | undefined;
  /** Its pull requests. With `fresh`, the credentials are looked at again rather than as of late. */
  pulls(options?: { fresh?: boolean }): Promise<ForgePulls>;
  /** Pushes from a clone on the node `exec` runs on. Never throws. */
  push(exec: NodeExec, push: BranchPush): Promise<PushOutcome>;
  /** Whether the clone's `origin` is this repository. */
  isOrigin(exec: NodeExec, clone: string): Promise<boolean>;
  /** The person's own token for their decisions, where the engine holds one (Q7). */
  personToken(): Promise<string | undefined>;
}
