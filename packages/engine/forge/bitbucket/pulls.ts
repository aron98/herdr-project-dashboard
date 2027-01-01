/**
 * Pull requests on Bitbucket Data Center (§8.5, §8.6), version 8 or newer:
 * the forge adapter's steps as REST calls made from a node ({@link Call}).
 * What Bitbucket does differently:
 *
 * - **Drafts** exist since 8.17; an older one opens an ordinary pull
 *   request, and there is nothing to mark ready.
 * - **Auto-merge** isn't used (it exists since 8.15 and only where the
 *   repository allows it): the engine merges once Bitbucket's own merge
 *   checks let it.
 * - **Reviews** are comments: one for the body, one for each finding in the
 *   diff. As they take several requests, each ends with a line that names it
 *   (`herdr-board: DASH-1 review 2`), and one that is there already, by the
 *   token's account, isn't posted again.
 * - **Decisions** are comments too: the token's user is the pull request's
 *   author, whom Bitbucket lets neither approve nor ask for changes.
 * - **Checks** are the build statuses of the head commit, required by the
 *   repository's required builds or its minimum of successful builds.
 * - **Updating a branch from its base** doesn't exist, and Bitbucket never
 *   calls a pull request `BEHIND`.
 *
 * Every answer is checked for what is read from it: one that lacks it (a
 * login page with status 200, say) is an error, not an empty answer.
 */
import type { MergeMethod } from "@herdr-board/core";
import {
  type AutoMergeOutcome,
  ForgeError,
  type ForgePulls,
  ForgeUnreachable,
  type PullCheck,
  type PullRequest,
  PullRequestDeleted,
  type PullReview,
} from "../types.ts";
import type { NodeAnswer, NodeCall } from "./node.ts";
import type { BitbucketRepo } from "./remote.ts";

/** Makes a request to the repository's Bitbucket; throws without a whole HTTP answer. */
export type Call = (request: Omit<NodeCall, "tokenFile">) => Promise<NodeAnswer>;

/** Bitbucket's limit for a comment and a description is 32768 characters. */
const MAX_TEXT = 32_000;
/** The most pages read of a list. */
const MAX_PAGES = 50;
const PAGE_LIMIT = 100;

/** `merge_method` (§12.2) as the id of a Bitbucket merge strategy. */
const STRATEGIES: Record<MergeMethod, string> = {
  squash: "squash",
  merge: "no-ff",
  rebase: "rebase-ff-only",
};
/**
 * The strategy `rebase` means, as Atlassian documents it: by its flag. Its id
 * is in none of the REST documents, so it is looked up ({@link BitbucketPulls.merge}).
 */
const REBASE_FLAG = "rebase + merge --ff-only";

/** The merge check for a minimum of successful builds in a repository's settings, and its older name. */
const MINIMUM_BUILDS = [
  "com.atlassian.bitbucket.server.bitbucket-build.requiredBuildsMergeCheck",
  "requiredSuccessfulBuilds",
];

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A pull request as Bitbucket has it now, with what its writes need. */
interface Known {
  pull: PullRequest;
  /** Writes name the version they change; Bitbucket refuses an outdated one. */
  version: number;
  raw: Json;
}

/** A line of the diff's new side, and how Bitbucket's anchors call it. */
type LineType = "ADDED" | "CONTEXT";

/** Bitbucket refused the version a write named: the pull request changed meanwhile. */
class OutOfDate extends ForgeError {}

export class BitbucketPulls implements ForgePulls {
  private readonly rest: string;
  private readonly path: string;
  /** The token's account, as Bitbucket's latest answer named it. */
  private account: string | undefined;
  /** The pull requests' addresses, as Bitbucket's latest answers gave them. */
  private readonly urls = new Map<number, string>();

  constructor(
    private readonly call: Call,
    private readonly repo: BitbucketRepo,
    private readonly now: () => Date,
  ) {
    this.rest = `${repo.url}/rest`;
    this.path = `projects/${encodeURIComponent(repo.project)}/repos/${encodeURIComponent(repo.slug)}`;
  }

  async defaultBranch(): Promise<string> {
    const answer = await this.api("GET", "/default-branch");
    const { displayId } = answer;
    if (typeof displayId !== "string" || displayId === "") throw this.unclear("the default branch");
    return displayId;
  }

  async findByHead(branch: string): Promise<PullRequest | undefined> {
    return this.newest(branch, "ALL");
  }

  private async newest(branch: string, state: "ALL" | "OPEN") {
    const at = encodeURIComponent(`refs/heads/${branch}`);
    const values = await this.list(
      `${this.api_}/pull-requests?direction=OUTGOING&order=NEWEST&state=${state}&at=${at}`,
    );
    for (const value of values) {
      const { pull, raw } = this.known(value);
      const from = isObject(raw.fromRef) ? raw.fromRef.id : undefined;
      if (from === `refs/heads/${branch}`) return pull;
    }
    return undefined;
  }

  async get(number: number): Promise<PullRequest> {
    return (await this.read(number)).pull;
  }

  async open(request: {
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }): Promise<PullRequest> {
    const repository = { slug: this.repo.slug, project: { key: this.repo.project } };
    const ref = (branch: string) => ({ id: `refs/heads/${branch}`, repository });
    try {
      const answer = await this.api("POST", "/pull-requests", {
        title: request.title,
        description: cut(request.body),
        fromRef: ref(request.head),
        toRef: ref(request.base),
        ...(request.draft ? { draft: true } : {}),
      });
      return this.known(answer).pull;
    } catch (error) {
      if (!(error instanceof ForgeError) || error.status !== 409) throw error;
      // One is open already: an earlier request arrived though its answer didn't.
      const open = await this.newest(request.head, "OPEN");
      if (open === undefined) throw error;
      return this.update(open.number, { title: request.title, body: request.body });
    }
  }

  async update(
    number: number,
    fields: { title?: string; body?: string; state?: "open" | "closed" },
  ): Promise<PullRequest> {
    let known = await this.read(number);
    if (fields.state === "open" && known.pull.state === "closed") {
      try {
        known = await this.write(known, (k) => ["POST", `/reopen?version=${k.version}`, {}]);
      } catch (error) {
        if (!(error instanceof ForgeError) || error.status !== 409) throw error;
        if (error instanceof OutOfDate) throw error;
        throw new ForgeError(error.message, 422);
      }
    }
    if (fields.title !== undefined || fields.body !== undefined) {
      known = await this.edit(known, {
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(fields.body !== undefined ? { description: cut(fields.body) } : {}),
      });
    }
    if (fields.state === "closed" && known.pull.state === "open") {
      known = await this.write(known, (k) => ["POST", `/decline?version=${k.version}`, {}]);
    }
    // Merged is no failure: the caller sees that it was too late.
    const { state } = known.pull;
    if (fields.state !== undefined && state !== fields.state && state !== "merged") {
      throw new ForgeError(
        `Bitbucket took the change of pull request #${number} to ${fields.state} but says it is ${state}`,
        0,
      );
    }
    return known.pull;
  }

  async comment(number: number, body: string, key: string): Promise<void> {
    if ((await this.posted(number)).has(key)) return;
    await this.post(number, body, key);
  }

  async markReady(id: string): Promise<void> {
    const known = await this.read(Number(id));
    if (!known.pull.draft) return;
    if ((await this.edit(known, { draft: false })).pull.draft) {
      throw new ForgeError(`Bitbucket took pull request #${id} as ready but says it is a draft`, 0);
    }
  }

  async diffLines(number: number): Promise<Map<string, Set<number>>> {
    const diff = await this.diff(number);
    return new Map([...diff].map(([path, lines]) => [path, new Set(lines.keys())]));
  }

  /**
   * An agent's review (with `comments`, even none) is of its commit: once the
   * branch has moved on it is refused (422), as its findings' lines are of
   * another diff. The findings come before the body, so a review cut short
   * goes on where it stopped. A finding whose place Bitbucket refuses is
   * posted without it. Its address is that of the comment with its body.
   * Without `comments` nothing depends on the head, so it isn't read.
   */
  async review(number: number, review: PullReview, key: string): Promise<string | undefined> {
    if (review.comments !== undefined) {
      const { head } = await this.get(number);
      if (head !== review.commit) {
        throw new ForgeError(`the pull request's head is ${head}, not ${review.commit}`, 422);
      }
    }
    const address = (id: number | undefined) =>
      id === undefined
        ? undefined
        : `${this.urls.get(number) ?? this.urlOf(number)}/overview?commentId=${id}`;
    const comments = review.comments ?? [];
    const posted = await this.posted(number);
    if (posted.has(key)) return address(posted.get(key));
    const diff = comments.length > 0 ? await this.diff(number) : undefined;
    for (const [index, comment] of comments.entries()) {
      const own = `${key}, finding ${index + 1}`;
      if (posted.has(own)) continue;
      const placeless = `\`${comment.path}:${comment.line}\`: ${comment.body}`;
      const lineType = diff?.get(comment.path)?.get(comment.line);
      if (lineType === undefined) {
        await this.post(number, placeless, own);
        continue;
      }
      const anchor = {
        diffType: "EFFECTIVE",
        fileType: "TO",
        path: comment.path,
        line: comment.line,
        lineType,
      };
      try {
        await this.post(number, comment.body, own, anchor);
      } catch (error) {
        if (!(error instanceof ForgeError) || (error.status !== 400 && error.status !== 409)) {
          throw error;
        }
        await this.post(number, placeless, own);
      }
    }
    return address(await this.post(number, review.body, key));
  }

  /** The engine merges once Bitbucket lets it ({@link poll} says when). */
  async enableAutoMerge(): Promise<AutoMergeOutcome> {
    return "not_allowed";
  }

  async disableAutoMerge(): Promise<void> {
    // The engine never turned one on.
  }

  /**
   * Merges at the version just read, whose head must be `head`. Bitbucket
   * takes no commit for a merge, only that version, so a commit pushed in the
   * moment between the two may go along.
   */
  async merge(pull: Pick<PullRequest, "number" | "head">, method: MergeMethod): Promise<void> {
    const known = await this.read(pull.number);
    // An earlier request arrived though its answer didn't, or someone merged it.
    if (known.pull.state === "merged") return;
    if (known.pull.state !== "open") {
      throw new ForgeError(`pull request #${pull.number} is declined on Bitbucket`, 409);
    }
    if (known.pull.head !== pull.head) {
      throw new ForgeError(
        `pull request #${pull.number} moved on to ${known.pull.head} before its merge`,
        409,
      );
    }
    const strategyId = method === "rebase" ? await this.rebaseStrategy() : STRATEGIES[method];
    const answer = await this.api(
      "POST",
      `/pull-requests/${pull.number}/merge?version=${known.version}`,
      { strategyId, version: known.version },
    );
    if (this.known(answer).pull.state !== "merged") {
      throw new ForgeError(
        `Bitbucket took the merge of pull request #${pull.number} but doesn't say it is merged`,
        0,
      );
    }
  }

  /** The id of the strategy that rebases and fast-forwards, of those the repository allows. */
  private async rebaseStrategy(): Promise<string> {
    const { mergeConfig } = await this.api("GET", "/settings/pull-requests");
    const strategies = isObject(mergeConfig) ? objects(mergeConfig.strategies) : [];
    // Without the list, Bitbucket itself says whether it takes the id.
    if (strategies.length === 0) return STRATEGIES.rebase;
    const allowed = strategies.filter((s) => s.enabled !== false);
    const found = allowed.find(
      (s) =>
        s.id === STRATEGIES.rebase || String(s.flag).trim().replace(/\s+/g, " ") === REBASE_FLAG,
    );
    if (typeof found?.id === "string") return found.id;
    throw new ForgeError(
      `the repository doesn't allow the merge strategy "Rebase, fast-forward" (${REBASE_FLAG}), which merge_method = "rebase" needs; it allows ${allowed.map((s) => s.id).join(", ") || "none"}`,
      409,
    );
  }

  async updateBranch(): Promise<void> {
    throw new ForgeError("Bitbucket has no update of a pull request's branch from its base", 0);
  }

  async branchHead(): Promise<undefined> {
    throw new ForgeError("Bitbucket has no branch updates to look up", 0);
  }

  async contains(): Promise<boolean> {
    throw new ForgeError("Bitbucket has no branch updates to look up", 0);
  }

  async jobLog(): Promise<undefined> {
    return undefined;
  }

  async checks(id: string): Promise<{
    head: string;
    checks: PullCheck[];
    requests: number;
    rateLimit: undefined;
  }> {
    const { pull } = await this.read(Number(id));
    const builds = await this.builds(pull.head);
    let requests = 2;
    let required = (_build: Json) => false;
    if (builds.length > 0) {
      required = await this.requiredBuilds(pull.base ?? "");
      requests += 2;
    }
    const checks = builds.map((build): PullCheck => {
      const state = buildState(build);
      const name = [build.name, build.key].find((n) => typeof n === "string" && n !== "");
      return {
        name: String(name ?? "build"),
        required: required(build),
        state,
        conclusion: String(build.state).toLowerCase(),
        ...(typeof build.url === "string" && build.url !== "" ? { url: build.url } : {}),
        ...(typeof build.description === "string" && build.description.trim() !== ""
          ? { output: build.description.trim() }
          : {}),
      };
    });
    return { head: pull.head, checks, requests, rateLimit: undefined };
  }

  /**
   * One pull request at a time: what can't be read of one is said in
   * `error`, and that one left out, so a request that fails neither moves
   * its ticket nor hides the others. Without the node, or under a rate
   * limit, the rest isn't asked for.
   */
  async poll(
    ids: readonly string[],
  ): Promise<{ pulls: PullRequest[]; deleted: string[]; error?: unknown }> {
    const pulls: PullRequest[] = [];
    const deleted: string[] = [];
    let failed: { error: unknown } | undefined;
    for (const id of ids) {
      try {
        pulls.push(await this.look(Number(id)));
      } catch (error) {
        if (error instanceof PullRequestDeleted) {
          deleted.push(id);
          continue;
        }
        failed ??= { error };
        if (error instanceof ForgeUnreachable) break;
        if (error instanceof ForgeError && error.waitUntil !== undefined) {
          failed = { error };
          break;
        }
      }
    }
    return { pulls, deleted, ...(failed ?? {}) };
  }

  /** A pull request with whether it can merge, and the rollup of its builds. */
  private async look(number: number): Promise<PullRequest> {
    const { pull } = await this.read(number);
    if (pull.state !== "open") return { ...pull, checks: null };
    const answer = await this.api("GET", `/pull-requests/${number}/merge`);
    const { conflicted, vetoes, outcome, canMerge } = answer;
    if (typeof conflicted !== "boolean" || !Array.isArray(vetoes)) {
      throw this.unclear(`whether pull request #${number} can merge`);
    }
    const holds = vetoes.map((veto) => {
      const said = isObject(veto) ? (veto.summaryMessage ?? veto.detailedMessage) : undefined;
      return typeof said === "string" && said !== "" ? said : "a merge check";
    });
    const can = conflicted
      ? { mergeable: "CONFLICTING", merge_state: "DIRTY" }
      : outcome === "UNKNOWN"
        ? { mergeable: "UNKNOWN", merge_state: "UNKNOWN" }
        : holds.length > 0 || canMerge === false
          ? { mergeable: "MERGEABLE", merge_state: "BLOCKED" }
          : { mergeable: "MERGEABLE", merge_state: pull.draft ? "DRAFT" : "CLEAN" };
    const states = (await this.builds(pull.head)).map(buildState);
    const checks =
      states.length === 0
        ? null
        : states.includes("failing")
          ? "FAILURE"
          : states.includes("pending")
            ? "PENDING"
            : "SUCCESS";
    return { ...pull, ...can, checks, ...(holds.length > 0 ? { holds } : {}) };
  }

  /** The build statuses of a commit, newest first. */
  private async builds(commit: string): Promise<Json[]> {
    const builds = await this.list(`${this.rest}/build-status/latest/commits/${commit}?`);
    for (const build of builds) {
      if (typeof build.state !== "string") throw this.unclear(`the builds of ${commit}`);
    }
    return builds;
  }

  /**
   * Whether the repository requires a build before a merge into `base`: its
   * minimum of successful builds, which a failed one holds up too, or a
   * required-builds condition for that branch. One for a branch pattern or
   * the branching model, which only Bitbucket can match, isn't counted: such
   * a pull request waits with what Bitbucket says holds it (`holds`).
   */
  private async requiredBuilds(base: string): Promise<(build: Json) => boolean> {
    const settings = await this.api("GET", "/settings/pull-requests");
    for (const name of MINIMUM_BUILDS) {
      const minimum = settings[name];
      const count = isObject(minimum) ? (minimum.enabled === false ? 0 : minimum.count) : minimum;
      if (Number(count) > 0) return () => true;
    }
    const conditions = await this.list(
      `${this.rest}/required-builds/latest/${this.path}/conditions?`,
    );
    const keys = new Set<unknown>();
    for (const condition of conditions) {
      if (!Array.isArray(condition.buildParentKeys)) throw this.unclear("the required builds");
      if (!matches(condition.refMatcher, base)) continue;
      for (const key of condition.buildParentKeys) keys.add(key);
    }
    return (build) => keys.has(build.parent) || keys.has(build.key);
  }

  /** The lines of the diff's new side, by file. */
  private async diff(number: number): Promise<Map<string, Map<number, LineType>>> {
    const answer = await this.api(
      "GET",
      `/pull-requests/${number}/diff?contextLines=3&whitespace=SHOW&withComments=false`,
    );
    if (!Array.isArray(answer.diffs)) throw this.unclear(`the diff of pull request #${number}`);
    const files = new Map<string, Map<number, LineType>>();
    // A truncated diff only means fewer places: those findings go in the body.
    for (const file of answer.diffs.filter(isObject)) {
      const path = isObject(file.destination) ? file.destination.toString : undefined;
      if (typeof path !== "string") continue;
      const lines = new Map<number, LineType>();
      for (const hunk of objects(file.hunks)) {
        for (const segment of objects(hunk.segments)) {
          const type = segment.type;
          if (type !== "ADDED" && type !== "CONTEXT") continue;
          for (const line of objects(segment.lines)) {
            if (typeof line.destination === "number") lines.set(line.destination, type);
          }
        }
      }
      files.set(path, lines);
    }
    return files;
  }

  /**
   * The comments the board has posted on the pull request, key to id: those
   * by the token's account. Anyone else's that ends with such a line (a copy
   * of the board's, say) isn't the board's.
   */
  private async posted(number: number): Promise<Map<string, number | undefined>> {
    const activities = await this.list(`${this.api_}/pull-requests/${number}/activities?`);
    const board = await this.boardAccount(number);
    const keys = new Map<string, number | undefined>();
    for (const activity of activities) {
      if (activity.action !== "COMMENTED" || !isObject(activity.comment)) continue;
      const by = userName(activity.comment.author) ?? userName(activity.user);
      if (by?.toLowerCase() !== board) continue;
      const last = String(activity.comment.text ?? "")
        .trimEnd()
        .split("\n")
        .at(-1);
      const key = /^herdr-board: (.+?)\r?$/.exec(last ?? "")?.[1];
      const { id } = activity.comment;
      if (key !== undefined) keys.set(key, typeof id === "number" ? id : undefined);
    }
    return keys;
  }

  /**
   * The token's account, in lower case: whom Bitbucket's answers say they are
   * for (`X-AUSERNAME`), or, where something drops that header, the pull
   * request's author, since the board opens its pull requests itself.
   */
  private async boardAccount(number: number): Promise<string> {
    const { author } = this.account === undefined ? (await this.read(number)).raw : {};
    const name = this.account ?? (isObject(author) ? userName(author.user) : undefined);
    if (name === undefined) throw this.unclear("which account the token is of");
    return name.toLowerCase();
  }

  private async post(number: number, body: string, key: string, anchor?: Json): Promise<number> {
    const line = `\n\nherdr-board: ${key}`;
    const text = `${cut(body, MAX_TEXT - line.length)}${line}`;
    const answer = await this.api("POST", `/pull-requests/${number}/comments`, {
      text,
      ...(anchor !== undefined ? { anchor } : {}),
    });
    if (typeof answer.id !== "number") throw this.unclear("a comment it was sent");
    return answer.id;
  }

  private async read(number: number): Promise<Known> {
    return this.known(await this.api("GET", `/pull-requests/${number}`));
  }

  /** Changes fields of the pull request; the others go along, as Bitbucket takes a missing reviewer for removed. */
  private edit(known: Known, fields: Json): Promise<Known> {
    return this.write(known, ({ raw, version }) => [
      "PUT",
      "",
      {
        id: raw.id,
        version,
        title: raw.title,
        description: raw.description ?? "",
        reviewers: objects(raw.reviewers).flatMap((r) =>
          isObject(r.user) && typeof r.user.name === "string"
            ? [{ user: { name: r.user.name } }]
            : [],
        ),
        ...(typeof raw.draft === "boolean" ? { draft: raw.draft } : {}),
        ...fields,
      },
    ]);
  }

  /** A write at the version read; one that is out of date is made once more, at the present one. */
  private async write(
    known: Known,
    request: (known: Known) => ["POST" | "PUT", string, Json],
  ): Promise<Known> {
    const { number } = known.pull;
    const send = async (at: Known) => {
      const [method, path, body] = request(at);
      return this.known(await this.api(method, `/pull-requests/${number}${path}`, body));
    };
    try {
      return await send(known);
    } catch (error) {
      if (!(error instanceof OutOfDate)) throw error;
      const present = await this.read(number);
      if (present.pull.state !== known.pull.state) throw error;
      return send(present);
    }
  }

  /** A pull request of an answer; throws when it isn't one. */
  private known(raw: Json): Known {
    const { id, version, state } = raw;
    const from = isObject(raw.fromRef) ? raw.fromRef : {};
    const to = isObject(raw.toRef) ? raw.toRef : {};
    const states = { OPEN: "open", MERGED: "merged", DECLINED: "closed" } as const;
    const known = typeof state === "string" ? states[state as keyof typeof states] : undefined;
    if (
      typeof id !== "number" ||
      typeof version !== "number" ||
      known === undefined ||
      typeof from.latestCommit !== "string" ||
      from.latestCommit === ""
    ) {
      throw this.unclear("a pull request");
    }
    const ended = typeof raw.closedDate === "number" ? new Date(raw.closedDate) : undefined;
    const at = ended !== undefined && !Number.isNaN(ended.getTime()) ? ended.toISOString() : null;
    const self = isObject(raw.links) ? objects(raw.links.self)[0]?.href : undefined;
    const url = typeof self === "string" && /^https?:\/\//.test(self) ? self : this.urlOf(id);
    this.urls.set(id, url);
    const base = typeof to.id === "string" ? to.id.replace(/^refs\/heads\//, "") : undefined;
    return {
      version,
      raw,
      pull: {
        number: id,
        id: String(id),
        url,
        state: known,
        draft: raw.draft === true,
        merged_at: known === "merged" ? at : null,
        closed_at: known === "closed" ? at : null,
        head: from.latestCommit,
        auto_merge: false,
        ...(base !== undefined ? { base } : {}),
        ...(typeof to.latestCommit === "string" && to.latestCommit !== ""
          ? { base_sha: to.latestCommit }
          : {}),
      },
    };
  }

  /** A pull request's address where no answer gave one. */
  private urlOf(number: number): string {
    return `${this.repo.url}/${this.path}/pull-requests/${number}`;
  }

  private get api_(): string {
    return `${this.rest}/api/latest/${this.path}`;
  }

  private api(method: "GET" | "POST" | "PUT", path: string, body?: Json): Promise<Json> {
    return this.request(method, `${this.api_}${path}`, body);
  }

  /** Every value of a paged list; `url` ends with its query, or `?`. Throws rather than leave some out. */
  private async list(url: string): Promise<Json[]> {
    const values: Json[] = [];
    let start = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const glue = url.endsWith("?") ? "" : "&";
      const answer = await this.request("GET", `${url}${glue}limit=${PAGE_LIMIT}&start=${start}`);
      if (!Array.isArray(answer.values) || !answer.values.every(isObject)) {
        throw this.unclear("a list");
      }
      values.push(...answer.values);
      if (answer.isLastPage === true) return values;
      if (typeof answer.nextPageStart !== "number" || answer.nextPageStart <= start) {
        throw this.unclear("where a list goes on");
      }
      start = answer.nextPageStart;
    }
    throw new ForgeError(`Bitbucket's list at ${url} is longer than the board reads`, 0);
  }

  /** A request and its JSON object; an HTTP status other than 2xx throws with Bitbucket's message. */
  private async request(method: "GET" | "POST" | "PUT", url: string, body?: Json): Promise<Json> {
    const { status, headers, text } = await this.call({
      method,
      url,
      ...(body !== undefined ? { body } : {}),
    });
    this.account = accountOf(headers) ?? this.account;
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      // Not Bitbucket's REST API: a proxy's or a login page.
    }
    const doing = `${method} ${url.slice(this.repo.url.length)}`;
    if (status >= 200 && status < 300) {
      if (!isObject(answer)) throw this.unclear(doing);
      return answer;
    }
    const errors = isObject(answer) ? objects(answer.errors) : [];
    const said = errors
      .map((e) => (typeof e.message === "string" ? e.message : ""))
      .filter((m) => m !== "")
      .join("; ")
      .slice(0, 1000);
    if (status === 429) {
      throw new ForgeError(
        `Bitbucket's rate limit while ${doing}`,
        status,
        this.waitUntil(headers.get("retry-after")),
      );
    }
    if (status === 401) {
      throw new ForgeError(
        `Bitbucket refused ${doing} (${said || "401"}): check that ${this.repo.tokenFile} on the node holds a valid HTTP access token with write permission for the repository`,
        status,
      );
    }
    // A refusal in Bitbucket's own words, or a page of something in between?
    if (errors.length === 0) {
      throw new ForgeError(`${doing} was answered ${status}, but not by Bitbucket's REST API`, 0);
    }
    const message = `Bitbucket answered ${status} to ${doing}: ${said || "no reason given"}`;
    if (errors.some((e) => /OutOfDate/.test(String(e.exceptionName)))) {
      throw new OutOfDate(message, status);
    }
    if (status === 404 && errors.some((e) => /NoSuchPullRequest/.test(String(e.exceptionName)))) {
      throw new PullRequestDeleted(message, status);
    }
    throw new ForgeError(message, status);
  }

  private waitUntil(after: string | null): Date {
    const seconds = Number(after);
    return new Date(
      this.now().getTime() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000,
    );
  }

  private unclear(what: string): ForgeError {
    return new ForgeError(`Bitbucket's answer about ${what} isn't one the board can read`, 0);
  }
}

function objects(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/** A user's login name. */
function userName(user: unknown): string | undefined {
  return isObject(user) && typeof user.name === "string" && user.name !== ""
    ? user.name
    : undefined;
}

/** The login name an answer says it is for; it comes percent-encoded. */
function accountOf(headers: Headers): string | undefined {
  const name = headers.get("x-ausername");
  if (name === null || name === "") return undefined;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function cut(text: string, max = MAX_TEXT): string {
  return text.length <= max ? text : `${text.slice(0, max - 2)}\n…`;
}

/** A build's state; one Bitbucket doesn't know (`UNKNOWN`) hasn't ended. */
function buildState(build: Json): PullCheck["state"] {
  switch (build.state) {
    case "SUCCESSFUL":
      return "passing";
    case "FAILED":
    case "CANCELLED":
      return "failing";
    default:
      return "pending";
  }
}

/** Whether a required-builds condition's matcher surely takes the branch `base`. */
function matches(matcher: unknown, base: string): boolean {
  if (!isObject(matcher) || !isObject(matcher.type)) return false;
  if (matcher.type.id === "ANY_REF") return true;
  return matcher.type.id === "BRANCH" && matcher.id === `refs/heads/${base}`;
}
