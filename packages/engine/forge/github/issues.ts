/**
 * The issue adapter for GitHub (§14.8): a linked repository's issues through
 * the board's App, with its installation token (Issues permission). REST
 * for the issues themselves; GraphQL for what REST doesn't give in one
 * request: issue types, who set each label and type, the body's edits,
 * sub-issues, blockers and project fields (§14.5, §14.6).
 */
import type { IssueProvenance, IssueSnapshot } from "@herdr-board/core";
import { type GitHubApp, GitHubError, type Page, unreadable } from "./app.ts";
import type { WritePacer } from "./limits.ts";
import { type GitHubRepo, repoName } from "./remote.ts";

/** Issues read in one GraphQL request (§14.6). */
export const DETAILS_PER_REQUEST = 50;

/** An issue as the REST API gives it. */
export interface RestIssue {
  id: number;
  node_id: string;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason: string | null;
  labels: ({ name?: string } | string)[];
  type?: { name?: string } | null;
  user: { login: string } | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
  /** When GitHub answered with it, by its own clock; only for an issue read by itself. */
  read_at?: string | undefined;
}

/** An issue's comment as the REST API gives it. */
export interface RestComment {
  id: number;
  node_id: string;
  body: string | null;
  user: { login: string } | null;
  /** The issue's API address, whose last part is its number. */
  issue_url: string;
  created_at: string;
  updated_at: string;
}

/** A list read since a cursor; `items` is `undefined` when nothing changed (§14.6). */
export interface Changes<T> {
  items: T[] | undefined;
  /** For the next conditional request, when the list was one page. */
  etag: string | undefined;
}

/** An issue by number in a repository. */
export interface IssueRef {
  repo: string;
  number: number;
}

/** What GraphQL tells about an issue (§14.5). */
export interface IssueDetails extends IssueProvenance {
  number: number;
  nodeId: string;
  author: string | null;
  /** The body's last editor; `undefined` when it was never edited, `null` for a deleted account. */
  lastEditor: string | null | undefined;
  parent: IssueRef | null;
  subIssues: IssueRef[];
  blockedBy: IssueRef[];
  /** Each project item's `Status` option, by project node id. */
  projectStatus: Record<string, string | null>;
  /** The issue itself as these say it, to tell a change made since it was read ({@link agrees}). */
  updatedAt: string | null;
  content: IssueContent;
  /** Who made each change the timeline tells of (§14.5). */
  history: IssueHistory;
}

/** An actor's login; `null` when GitHub doesn't say. */
export type Login = string | null;

/** What the sync writes of an issue itself. */
export type IssueContent = Pick<
  RestIssue,
  "title" | "body" | "state" | "state_reason" | "labels"
> & {
  type?: RestIssue["type"];
};

/** One change GitHub's timeline tells of: who made it, when, and the value it set. */
export interface IssueEvent<T = string | null> {
  id: string;
  actor: Login;
  at: string;
  value: T;
}

/** An issue's changes by who made them (§14.5): the latest of each kind. */
export interface IssueHistory {
  /** The last rename. */
  title: Login;
  /** Who took each label off last. */
  unlabeled: Readonly<Record<string, Login>>;
  /** Who took its issue type off, or set it, last. */
  issueType: Login;
  /** The last time it was closed or reopened. */
  state: { actor: Login; byPullRequest: boolean } | null;
  /** Who made each issue its parent, or stopped it being that, last; by number. */
  parentAdded: Readonly<Record<number, Login>>;
  parentRemoved: Readonly<Record<number, Login>>;
  blockerAdded: Readonly<Record<number, Login>>;
  blockerRemoved: Readonly<Record<number, Login>>;
  /** Each rename with the new title, each closing, reopening and change of type; oldest first. */
  renames: IssueEvent<string>[];
  /** `open`, `closed:completed` or `closed:not_planned`. */
  states: IssueEvent<string>[];
  types: IssueEvent[];
  /** Every event read of the timeline, oldest first. */
  events: { id: string; at: string }[];
  /** The body's edits read, oldest first. */
  edits: { id: string; editor: Login; at: string }[];
  /**
   * Since when {@link edits} are all of them: `""` for always, `null` when
   * that can't be told (more edits than were read).
   */
  editsSince: string | null;
  /** Changes of its projects' `Status` field, oldest first, by project node id. */
  statusField: Readonly<Record<string, IssueEvent[]>>;
  /** The project field's value: who wrote it and when, by project node id. */
  fieldValue: Readonly<Record<string, { writer: Login; at: string }>>;
}

/** The repository as linking needs it (§14.1). */
export interface IssueRepoInfo {
  private: boolean;
  owner: string;
  ownerType: "User" | "Organization";
  /** Its organization's issue types by name; empty for a person's repository. */
  issueTypes: string[];
  /** `owner/name` as GitHub has it now: an issue elsewhere was transferred. */
  fullName: string;
  /** Whether it has issues at all: without them each one reads as gone. */
  hasIssues: boolean;
}

/** A project's single-select field and its options. */
export interface ProjectField {
  id: string;
  name: string;
  options: { id: string; name: string }[];
}

/** An organization's project and the field that shows the tickets' states (§14.3). */
export interface OrgProject {
  id: string;
  /** Every single-select field. */
  fields: ProjectField[];
  /** The one the sync uses, once chosen. */
  field: ProjectField | undefined;
}

/**
 * The field whose options are the states' names (§14.3): `Status` when it
 * has an option for each, else the first single-select field that does.
 * `undefined` when none does.
 */
export function stateField(fields: readonly ProjectField[], states: readonly string[]) {
  const covers = (f: ProjectField) => {
    const options = new Set(f.options.map((o) => o.name.toLowerCase()));
    return states.every((s) => options.has(s.toLowerCase()));
  };
  const status = fields.find((f) => f.name.toLowerCase() === "status");
  if (status && covers(status)) return status;
  return fields.find(covers);
}

/**
 * What an issue is changed with. Its labels aren't among it: sent as a list
 * they would take off one someone added meanwhile, so they are added and
 * removed one by one ({@link GitHubIssues.addLabels}).
 */
export interface IssueWrite {
  title?: string;
  body?: string;
  /** The issue type's name; `null` clears it. */
  type?: string | null;
  state?: "open" | "closed";
  state_reason?: "completed" | "not_planned" | null;
}

export interface GitHubIssuesOptions {
  /** Spaces the writes (§14.6); without it they go at once. */
  pacer?: WritePacer;
  /** Called while a write waits its turn: throws to call it off. */
  cancelled?: () => void;
}

/**
 * An issue isn't as it was read, so the write worked out from that read
 * wasn't sent: it is worked out again (§14.5). `cause` is GitHub's refusal,
 * when that is how it was found out.
 */
export class IssueChanged extends Error {
  constructor(number: number, cause?: GitHubError) {
    super(`issue #${number} is being changed on GitHub${cause ? ` (${cause.message})` : ""}`);
    this.name = "IssueChanged";
    this.cause = cause;
  }
}

/** Runs right before a write is sent, after it waited its turn: throws to hold it back. */
export type BeforeWrite = () => void | Promise<void>;

export class GitHubIssues {
  readonly name: string;

  constructor(
    private readonly app: GitHubApp,
    readonly repo: GitHubRepo,
    private readonly options: GitHubIssuesOptions = {},
  ) {
    this.name = repoName(repo);
  }

  /** The same repository with other options. */
  with(options: GitHubIssuesOptions): GitHubIssues {
    return new GitHubIssues(this.app, this.repo, { ...this.options, ...options });
  }

  /**
   * A write, in its turn; `create` for one that makes an issue or a comment.
   * `body` is called once it is its turn, since what is to be written may have
   * changed while it waited; it or `before` may throw to hold the write back.
   */
  private async write<T>(
    method: string,
    path: string,
    body: () => unknown,
    { create = false, before }: { create?: boolean; before?: BeforeWrite | undefined } = {},
  ): Promise<T> {
    await this.options.pacer?.turn(create, this.options.cancelled);
    await before?.();
    return this.app.request<T>(this.repo, method, path, await body());
  }

  private path(rest = ""): string {
    return `/repos/${this.name}${rest}`;
  }

  async info(): Promise<IssueRepoInfo> {
    const repo = await this.app.request<{
      private?: boolean;
      full_name?: string;
      has_issues?: boolean;
      owner?: { login?: string; type?: string };
    }>(this.repo, "GET", this.path());
    // Taken as they are until the next look: a guess would be written to the issues.
    if (typeof repo?.full_name !== "string" || typeof repo.owner?.type !== "string") {
      throw unreadable(`what ${this.name} is`);
    }
    const ownerType = repo.owner.type === "Organization" ? "Organization" : "User";
    let issueTypes: string[] = [];
    if (ownerType === "Organization") {
      issueTypes = await this.issueTypes();
      // Without types, `type:` labels take their place on every issue: ask twice.
      if (issueTypes.length === 0) issueTypes = await this.issueTypes();
    }
    return {
      // Only a repository GitHub says is private counts as one: the public one's
      // confirmation (§14.1) never fails open.
      private: repo.private === true,
      owner: repo.owner.login ?? this.repo.owner,
      ownerType,
      issueTypes,
      fullName: repo.full_name,
      hasIssues: repo.has_issues !== false,
    };
  }

  /** The issue types of an organization's repository, none if it has none. */
  private async issueTypes(): Promise<string[]> {
    const data = await this.app.graphql<{
      repository: { issueTypes?: { nodes: { name: string }[] } | null } | null;
    }>(
      this.repo,
      `query BoardIssueTypes($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { issueTypes(first: 50) { nodes { name } } }
}`,
      { owner: this.repo.owner, name: this.repo.name },
    );
    // `null` for an organization without any.
    const types = data.repository?.issueTypes;
    if (types === undefined || (types !== null && !Array.isArray(types.nodes))) {
      throw unreadable(`${this.name}'s issue types`);
    }
    return (types?.nodes ?? []).map((n) => n.name);
  }

  /**
   * All the repository's issues, not pull requests, open and closed, in
   * number order (§14.6). What isn't in it is taken as not there (an issue is
   * made again, §14.6), so GitHub's other API is asked for the newest ones: a
   * list that lacks one of them isn't whole, and throws.
   */
  async list(): Promise<RestIssue[]> {
    return this.whole(
      "issues",
      async () => {
        const path = this.path("/issues?state=all&sort=created&direction=asc&per_page=100");
        const { items } = await this.pages<RestIssue>(path);
        return (items ?? [])
          .filter((i) => i.pull_request === undefined)
          .sort((a, b) => a.number - b.number);
      },
      (issue) => issue.number,
      async () => {
        const data = await this.app.graphql<{
          repository: { issues?: { nodes: ({ number: number } | null)[] } } | null;
        }>(
          this.repo,
          `query BoardNewestIssues($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    issues(last: 100, orderBy: { field: CREATED_AT, direction: ASC }) { nodes { number } }
  }
}`,
          { owner: this.repo.owner, name: this.repo.name },
        );
        return data.repository?.issues?.nodes?.flatMap((n) => (n ? [n.number] : []));
      },
    );
  }

  /**
   * A list that has everything GitHub's other API names. It is read once more
   * when it doesn't: something may have been added between the two.
   */
  private async whole<T>(
    what: string,
    read: () => Promise<T[]>,
    idOf: (item: T) => number,
    newest: () => Promise<number[] | undefined>,
  ): Promise<T[]> {
    for (let attempt = 1; ; attempt++) {
      const items = await read();
      const ids = await newest();
      if (ids === undefined) throw unreadable(`${this.name}'s newest ${what}`);
      const listed = new Set(items.map(idOf));
      if (ids.every((id) => listed.has(id))) return items;
      if (attempt === 2) {
        throw new GitHubError(`GitHub's list of ${this.name}'s ${what} isn't whole`, 0);
      }
    }
  }

  /**
   * The pages of a list; `items` is `undefined` when nothing changed since
   * `etag`. A page GitHub linked to that has nothing in it isn't the list's end.
   */
  private async pages<T>(first: string, etag?: string): Promise<Changes<T>> {
    let page: Page<T[] | undefined> = await this.app.requestPage<T[]>(this.repo, first, etag);
    if (page.body === undefined) return { items: undefined, etag };
    const whole = page.next === undefined ? page.etag : undefined;
    const items: T[] = [];
    for (let path = first; ; ) {
      if (!Array.isArray(page.body)) throw unreadable(`a list (GET ${path})`);
      if (page.body.length === 0 && path !== first) {
        throw new GitHubError(`GitHub's list broke off (GET ${path})`, 0);
      }
      items.push(...page.body);
      if (page.next === undefined) return { items, etag: whole };
      path = page.next;
      page = await this.app.requestPage<T[]>(this.repo, path);
    }
  }

  async get(number: number): Promise<RestIssue> {
    const path = this.path(`/issues/${number}`);
    const page = await this.app.requestPage<RestIssue>(this.repo, path);
    return { ...issueOf(page.body, "GET", path), read_at: page.date };
  }

  /** Makes an issue of what `make` gives once it is its turn; `make` may throw to hold it back. */
  async create(make: () => IssueWrite & { title: string; labels?: string[] }): Promise<RestIssue> {
    const path = this.path("/issues");
    const made = await this.write<RestIssue>("POST", path, () => clean(make()), { create: true });
    return issueOf(made, "POST", path);
  }

  /**
   * Changes an issue by what `make` makes of it as it is read right before:
   * GitHub has no conditional update of an issue, so this is as short as the
   * time between a read and its write gets (§14.5). `make` may throw to hold
   * the write back; without anything to write the issue read is the answer.
   */
  async change(
    number: number,
    make: (fresh: RestIssue) => IssueWrite | undefined,
  ): Promise<RestIssue> {
    await this.options.pacer?.turn(false, this.options.cancelled);
    const fresh = await this.get(number);
    const write = clean(make(fresh) ?? {});
    if (Object.keys(write).length === 0) return fresh;
    const path = this.path(`/issues/${number}`);
    return issueOf(
      await this.app.request<RestIssue>(this.repo, "PATCH", path, write),
      "PATCH",
      path,
    );
  }

  /** Puts labels on an issue; the others stay. */
  async addLabels(number: number, labels: readonly string[], before?: BeforeWrite): Promise<void> {
    await this.write("POST", this.path(`/issues/${number}/labels`), () => ({ labels }), {
      before,
    });
  }

  /** Takes one label off an issue; the others stay. One that is off already is no error. */
  async removeLabel(number: number, label: string, before?: BeforeWrite): Promise<void> {
    const path = this.path(`/issues/${number}/labels/${encodeURIComponent(label)}`);
    try {
      await this.write("DELETE", path, () => undefined, { before });
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 404) throw error;
    }
  }

  /**
   * Makes `child` (its REST id) a sub-issue of `parent`. GitHub refuses it
   * (422) when the child has a parent, so one set meanwhile isn't replaced.
   */
  async addSubIssue(parent: number, childId: number, before?: BeforeWrite): Promise<void> {
    const body = () => ({ sub_issue_id: childId });
    await this.write("POST", this.path(`/issues/${parent}/sub_issues`), body, { before });
  }

  /** Makes `child` (its REST id) no sub-issue of `parent` any more. */
  async removeSubIssue(parent: number, childId: number, before?: BeforeWrite): Promise<void> {
    const body = () => ({ sub_issue_id: childId });
    await this.write("DELETE", this.path(`/issues/${parent}/sub_issue`), body, { before });
  }

  /** Marks `number` as blocked by `blockerId` (its REST id). */
  async addBlockedBy(number: number, blockerId: number, before?: BeforeWrite): Promise<void> {
    const body = () => ({ issue_id: blockerId });
    await this.write("POST", this.path(`/issues/${number}/dependencies/blocked_by`), body, {
      before,
    });
  }

  /** Marks `number` as no longer blocked by `blockerId` (its REST id). */
  async removeBlockedBy(number: number, blockerId: number, before?: BeforeWrite): Promise<void> {
    await this.write(
      "DELETE",
      this.path(`/issues/${number}/dependencies/blocked_by/${blockerId}`),
      () => undefined,
      { before },
    );
  }

  // ── Changes since a cursor (§14.6) ─────────────────────────────────────────

  /**
   * The issues, not pull requests, updated since `since`, latest first: a
   * change made while the pages are read moves an item to the front, so none is
   * skipped; the next poll sees it.
   */
  async changed(since: string, etag?: string): Promise<Changes<RestIssue>> {
    const changes = await this.pages<RestIssue>(
      this.path(`/issues?state=all&${query(since)}`),
      etag,
    );
    return { ...changes, items: changes.items?.filter((i) => i.pull_request === undefined) };
  }

  /** The issues' comments updated since `since`; all of them without it. */
  async changedComments(since: string | undefined, etag?: string): Promise<Changes<RestComment>> {
    return this.pages<RestComment>(this.path(`/issues/comments?${query(since)}`), etag);
  }

  /**
   * One issue's comments, oldest first. One that isn't in them is posted
   * again (§14.4), so the newest ones are checked as {@link list}'s are.
   */
  async commentsOf(number: number): Promise<RestComment[]> {
    return this.whole(
      `comments on #${number}`,
      async () => {
        const path = this.path(`/issues/${number}/comments?per_page=100`);
        return (await this.pages<RestComment>(path)).items ?? [];
      },
      (comment) => comment.id,
      async () => {
        const data = await this.app.graphql<{
          repository: {
            issue?: { comments?: { nodes: ({ url: string } | null)[] } } | null;
          } | null;
        }>(
          this.repo,
          `query BoardNewestComments($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) { comments(last: 100) { nodes { url } } }
  }
}`,
          { owner: this.repo.owner, name: this.repo.name, number },
          undefined,
          { missing: true },
        );
        // `…/issues/1#issuecomment-<id>`: the REST API's id.
        return data.repository?.issue?.comments?.nodes?.flatMap((n) =>
          n ? [Number(/issuecomment-(\d+)$/.exec(n.url)?.[1])] : [],
        );
      },
    );
  }

  /** Posts a comment of the text `make` gives once it is its turn; it may throw to hold it back. */
  async postComment(number: number, make: () => string | Promise<string>): Promise<RestComment> {
    const path = this.path(`/issues/${number}/comments`);
    const body = async () => ({ body: await make() });
    const made = await this.write<RestComment>("POST", path, body, { create: true });
    return commentOf(made, "POST", path);
  }

  async comment(id: number): Promise<RestComment> {
    const path = this.path(`/issues/comments/${id}`);
    return commentOf(await this.app.request<RestComment>(this.repo, "GET", path), "GET", path);
  }

  /** Changes a comment to the text `make` gives once it is its turn; it may throw to hold it back. */
  async updateComment(id: number, make: () => string | Promise<string>): Promise<RestComment> {
    const body = async () => ({ body: await make() });
    return this.write<RestComment>("PATCH", this.path(`/issues/comments/${id}`), body);
  }

  /**
   * The edits of these comments (their node ids), oldest first, by the id
   * asked for (§14.4). One too far back to be listed counts as made by nobody
   * known; a comment GitHub doesn't tell of, deleted or not, isn't in it.
   */
  async commentEdits(ids: readonly string[]): Promise<Map<string, IssueHistory["edits"]>> {
    const found = new Map<string, IssueHistory["edits"]>();
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const data = await this.app.graphql<{
        nodes?: ({ lastEditedAt?: string | null; userContentEdits?: RawEdits | null } | null)[];
      }>(
        this.repo,
        `query BoardCommentEdits($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on IssueComment {
      id
      lastEditedAt
      userContentEdits(first: ${EDITS_READ}) { totalCount nodes { id editedAt editor { login } } }
    }
  }
}`,
        { ids: chunk },
        undefined,
        { missing: true },
      );
      // One for each id, in their order.
      if (data.nodes?.length !== chunk.length) throw unreadable("who edited the comments");
      for (const [n, id] of chunk.entries()) {
        const node = data.nodes[n];
        if (!node) continue;
        if (node.lastEditedAt === undefined || (node.lastEditedAt && !node.userContentEdits)) {
          throw unreadable("who edited a comment");
        }
        const { edits, cut } = editsOf(node.userContentEdits);
        found.set(id, [...(cut ? [{ id: "", editor: null, at: "" }] : []), ...edits]);
      }
    }
    return found;
  }

  /**
   * Which of these issues are still in the repository (§14.5), 100 to a
   * request: not those deleted or transferred. Throws when GitHub doesn't
   * say of one.
   */
  async present(numbers: readonly number[], fullName: string): Promise<Set<number>> {
    const present = new Set<number>();
    for (let i = 0; i < numbers.length; i += 100) {
      const chunk = numbers.slice(i, i + 100);
      const fields = chunk
        .map((n) => `    i${n}: issue(number: ${n}) { number repository { nameWithOwner } }`)
        .join("\n");
      const data = await this.app.graphql<{
        repository: Record<string, RawRef | null> | null;
      }>(
        this.repo,
        `query BoardIssueSweep($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
${fields}
  }
}`,
        { owner: this.repo.owner, name: this.repo.name },
        undefined,
        { missing: true },
      );
      // Not a word about the issues: the repository itself can't be read.
      if (!data.repository) throw new GitHubError(`GitHub doesn't show ${this.name}`, 403);
      for (const n of chunk) {
        const found = data.repository[`i${n}`];
        // `null` is GitHub's word that it isn't there; nothing at all isn't.
        if (found === undefined) throw unreadable(`whether #${n} is still there`);
        if (
          found?.number === n &&
          found.repository.nameWithOwner.toLowerCase() === fullName.toLowerCase()
        ) {
          present.add(n);
        }
      }
    }
    return present;
  }

  /**
   * The project's items that are issues of this repository, with their
   * field's option, by issue number, and what reading them cost (§14.6).
   */
  async projectItems(
    project: OrgProject,
  ): Promise<{ options: Map<number, string | null>; cost: number }> {
    const options = new Map<number, string | null>();
    let cost = 0;
    let after: string | null = null;
    do {
      const data: {
        node: {
          items: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: {
              content: Partial<RawRef> | null;
              fieldValueByName: { name?: string } | null;
            }[];
          };
        } | null;
        rateLimit?: { cost: number };
      } = await this.app.graphql(
        this.repo,
        `query BoardProjectItems($project: ID!, $after: String) {
  node(id: $project) {
    ... on ProjectV2 {
      items(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          content { ... on Issue { number repository { nameWithOwner } } }
          fieldValueByName(name: ${JSON.stringify(project.field?.name ?? "Status")}) {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
        }
      }
    }
  }
  rateLimit { cost }
}`,
        { project: project.id, after },
      );
      if (!data.node) throw new GitHubError("the board's App can't read the project's items", 404);
      if (!Array.isArray(data.node.items?.nodes)) throw unreadable("the project's items");
      cost += data.rateLimit?.cost ?? 1;
      for (const item of data.node.items.nodes) {
        const { number, repository } = item.content ?? {};
        if (
          number !== undefined &&
          repository?.nameWithOwner.toLowerCase() === this.name.toLowerCase()
        ) {
          options.set(number, item.fieldValueByName?.name ?? null);
        }
      }
      const { hasNextPage, endCursor } = data.node.items.pageInfo;
      after = hasNextPage ? endCursor : null;
    } while (after !== null);
    return { options, cost };
  }

  /**
   * Who set what on these issues, their relationships and the value of the
   * project field `field` (§14.5), 50 to a request. An issue GitHub says it
   * doesn't find isn't in it.
   */
  async details(numbers: readonly number[], field = "Status"): Promise<Map<number, IssueDetails>> {
    const found = new Map<number, IssueDetails>();
    for (let i = 0; i < numbers.length; i += DETAILS_PER_REQUEST) {
      const chunk = numbers.slice(i, i + DETAILS_PER_REQUEST);
      const fields = chunk
        .map((n) => `    i${n}: issue(number: ${n}) { ...BoardIssue }`)
        .join("\n");
      const data = await this.app.graphql<{ repository: Record<string, RawDetails | null> | null }>(
        this.repo,
        `query BoardIssueDetails($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
${fields}
  }
}
fragment BoardIssue on Issue {
  number
  id
  title
  body
  state
  stateReason
  issueType { name }
  labels(first: 100) { nodes { name } }
  author { login }
  lastEditedAt
  updatedAt
  userContentEdits(first: ${EDITS_READ}) { totalCount nodes { id editedAt editor { login } } }
  otherEndEdits: userContentEdits(last: 1) { nodes { id editedAt editor { login } } }
  parent { number repository { nameWithOwner } }
  subIssues(first: 100) { nodes { number repository { nameWithOwner } } }
  blockedBy(first: 100) { nodes { number repository { nameWithOwner } } }
  timelineItems(last: 250, itemTypes: [${TIMELINE_ITEMS.join(", ")}]) {
    nodes {
      __typename
      ... on LabeledEvent { id actor { login } label { name } createdAt }
      ... on UnlabeledEvent { id actor { login } label { name } createdAt }
      ... on IssueTypeAddedEvent { id actor { login } issueType { name } createdAt }
      ... on IssueTypeChangedEvent { id actor { login } issueType { name } createdAt }
      ... on IssueTypeRemovedEvent { id actor { login } createdAt }
      ... on RenamedTitleEvent { id actor { login } currentTitle createdAt }
      ... on ClosedEvent { id actor { login } closer { __typename } stateReason createdAt }
      ... on ReopenedEvent { id actor { login } createdAt }
      ... on ParentIssueAddedEvent { id actor { login } parent { number repository { nameWithOwner } } createdAt }
      ... on ParentIssueRemovedEvent { id actor { login } parent { number repository { nameWithOwner } } createdAt }
      ... on BlockedByAddedEvent { id actor { login } blockingIssue { number repository { nameWithOwner } } createdAt }
      ... on BlockedByRemovedEvent { id actor { login } blockingIssue { number repository { nameWithOwner } } createdAt }
      ... on ProjectV2ItemStatusChangedEvent { id actor { login } project { id } status createdAt }
    }
  }
  projectItems(first: 20) {
    nodes {
      project { id }
      fieldValueByName(name: ${JSON.stringify(field)}) {
        ... on ProjectV2ItemFieldSingleSelectValue { name updatedAt creator { login } }
      }
    }
  }
}`,
        { owner: this.repo.owner, name: this.repo.name },
        undefined,
        { missing: true },
      );
      for (const n of chunk) {
        const raw = data.repository?.[`i${n}`];
        if (raw === undefined) throw unreadable(`who changed #${n}`);
        if (raw) found.set(n, detailsOf(raw, this.name));
      }
    }
    return found;
  }

  /** An organization's project by number, with its single-select fields (§14.3). */
  async orgProject(org: string, number: number): Promise<OrgProject> {
    const data = await this.app.graphql<{
      organization: {
        projectV2: {
          id: string;
          fields: {
            nodes: {
              __typename?: string;
              id?: string;
              name?: string;
              options?: { id: string; name: string }[];
            }[];
          };
        } | null;
      } | null;
    }>(
      this.repo,
      `query BoardOrgProject($org: String!, $number: Int!) {
  organization(login: $org) {
    projectV2(number: $number) {
      id
      fields(first: 50) {
        nodes { __typename ... on ProjectV2SingleSelectField { id name options { id name } } }
      }
    }
  }
}`,
      { org, number },
    );
    const project = data.organization?.projectV2;
    if (!project) {
      throw new GitHubError(`the board's App can't read project ${number} of ${org}`, 404);
    }
    if (!project.id || !Array.isArray(project.fields?.nodes)) throw unreadable("the project");
    const fields = project.fields.nodes
      .filter((f) => typeof f.id === "string" && typeof f.name === "string" && f.options)
      .map((f) => ({ id: f.id as string, name: f.name as string, options: f.options ?? [] }));
    return { id: project.id, fields, field: undefined };
  }

  /**
   * Puts an issue (its node id) into a project and sets its field to an
   * option, or, with `null`, to none (§14.3). `check` gets the option the
   * field has right before it is written, and may throw to hold it back.
   */
  async setProjectOption(
    project: OrgProject,
    issueNodeId: string,
    optionId: string | null,
    check?: (option: string | null) => void,
  ): Promise<void> {
    if (!project.field) throw new Error("the project has no field for the states");
    await this.options.pacer?.turn(false, this.options.cancelled);
    const added = await this.app.graphql<{ addProjectV2ItemById: { item: { id: string } } }>(
      this.repo,
      `mutation BoardAddProjectItem($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
}`,
      { project: project.id, content: issueNodeId },
    );
    const item = added.addProjectV2ItemById?.item?.id;
    if (!item) throw unreadable("the issue's item in the project");
    await this.options.pacer?.turn(false, this.options.cancelled);
    if (check) {
      const read = await this.app.graphql<{
        node: { fieldValueByName?: { name?: string } | null } | null;
      }>(
        this.repo,
        `query BoardProjectItemOption($item: ID!) {
  node(id: $item) {
    ... on ProjectV2Item {
      fieldValueByName(name: ${JSON.stringify(project.field.name)}) {
        ... on ProjectV2ItemFieldSingleSelectValue { name }
      }
    }
  }
}`,
        { item },
      );
      const value = read.node?.fieldValueByName;
      if (value === undefined) throw unreadable("the item's option in the project");
      check(value?.name ?? null);
    }
    if (optionId === null) {
      await this.app.graphql(
        this.repo,
        `mutation BoardClearProjectField($project: ID!, $item: ID!, $field: ID!) {
  clearProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field }) {
    projectV2Item { id }
  }
}`,
        { project: project.id, item, field: project.field.id },
      );
      return;
    }
    await this.app.graphql(
      this.repo,
      `mutation BoardSetProjectField($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }
  ) { projectV2Item { id } }
}`,
      { project: project.id, item, field: project.field.id, option: optionId },
    );
  }
}

/** The body edits read of an issue or comment in one request (§14.5). */
const EDITS_READ = 50;

/** The timeline events that say who changed what (§14.5). */
const TIMELINE_ITEMS = [
  "LABELED_EVENT",
  "UNLABELED_EVENT",
  "ISSUE_TYPE_ADDED_EVENT",
  "ISSUE_TYPE_CHANGED_EVENT",
  "ISSUE_TYPE_REMOVED_EVENT",
  "RENAMED_TITLE_EVENT",
  "CLOSED_EVENT",
  "REOPENED_EVENT",
  "PARENT_ISSUE_ADDED_EVENT",
  "PARENT_ISSUE_REMOVED_EVENT",
  "BLOCKED_BY_ADDED_EVENT",
  "BLOCKED_BY_REMOVED_EVENT",
  "PROJECT_V2_ITEM_STATUS_CHANGED_EVENT",
];

/** A list's query: latest update first, 100 to a page. */
function query(since: string | undefined): string {
  const from = since !== undefined ? `since=${encodeURIComponent(since)}&` : "";
  return `${from}sort=updated&direction=desc&per_page=100`;
}

/** The number of the issue a comment is on. */
export function commentIssue(comment: Pick<RestComment, "issue_url">): number {
  return Number(comment.issue_url.slice(comment.issue_url.lastIndexOf("/") + 1));
}

/** An issue's labels' names. */
export function labelNames(issue: Pick<RestIssue, "labels">): string[] {
  return issue.labels
    .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
    .filter((l) => l !== "");
}

/** What the sync reads of a REST issue. */
export function snapshotOf(issue: RestIssue): IssueSnapshot {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state,
    state_reason: issue.state_reason,
    labels: labelNames(issue),
    issue_type: issue.type?.name ?? null,
  };
}

/** Text as GitHub may give it either way: line ends, and no text for an empty one. */
function plain(text: string | null | undefined): string {
  return (text ?? "").replace(/\r\n?/g, "\n").trimEnd();
}

/** An issue's state with the only reason that matters (§14.3). */
function stateOf(state: string, reason: string | null | undefined): string {
  if (state.toLowerCase() !== "closed") return "open";
  return reason?.toLowerCase() === "not_planned" ? "closed:not_planned" : "closed:completed";
}

/** Whether two reads say the same of an issue's own fields; GitHub's labels ignore case. */
export function sameContent(a: IssueContent, b: IssueContent): boolean {
  const key = (i: IssueContent) =>
    JSON.stringify([
      i.title.trim(),
      plain(i.body),
      stateOf(i.state, i.state_reason),
      i.type?.name?.toLowerCase() ?? null,
      labelNames(i)
        .map((l) => l.toLowerCase())
        .sort(),
    ]);
  return key(a) === key(b);
}

/**
 * Whether an issue and its details, two requests, are of the same moment.
 * `updated_at` alone doesn't say: it has whole seconds (§14.6).
 */
export function agrees(issue: RestIssue, details: IssueDetails): boolean {
  return (
    (details.updatedAt === null ||
      Date.parse(details.updatedAt) === Date.parse(issue.updated_at)) &&
    sameContent(issue, details.content)
  );
}

interface RawEdits {
  totalCount?: number;
  nodes: { id: string; editedAt: string; editor: { login: string } | null }[];
}

interface RawRef {
  number: number;
  repository: { nameWithOwner: string };
}

interface RawEvent {
  __typename: string;
  id: string;
  currentTitle?: string;
  stateReason?: string | null;
  /** The option a project's `Status` field was set to. */
  status?: string | null;
  actor?: { login: string } | null;
  createdAt?: string;
  label?: { name: string } | null;
  issueType?: { name: string } | null;
  closer?: { __typename: string } | null;
  parent?: RawRef | null;
  blockingIssue?: RawRef | null;
  project?: { id: string } | null;
}

interface RawDetails {
  number: number;
  id: string;
  title: string;
  body: string | null;
  state: string;
  stateReason?: string | null;
  issueType?: { name: string } | null;
  labels?: { nodes: { name: string }[] } | null;
  author: { login: string } | null;
  lastEditedAt: string | null;
  updatedAt?: string | null;
  userContentEdits?: RawEdits | null;
  otherEndEdits?: RawEdits | null;
  parent: RawRef | null;
  subIssues?: { nodes: RawRef[] } | null;
  blockedBy?: { nodes: RawRef[] } | null;
  timelineItems?: { nodes: RawEvent[] } | null;
  projectItems?: {
    nodes: {
      project: { id: string };
      fieldValueByName: {
        name?: string;
        updatedAt?: string;
        creator?: { login: string } | null;
      } | null;
    }[];
  } | null;
}

/** Edits oldest first, whichever way GitHub lists them, and whether some weren't listed. */
function editsOf(raw: RawEdits | null | undefined): {
  edits: IssueHistory["edits"];
  cut: boolean;
} {
  const nodes = [...(raw?.nodes ?? [])];
  // Edits of one second keep their order: GitHub's is newest first.
  const ends = [nodes[0], nodes.at(-1)].map((e) => Date.parse(e?.editedAt ?? ""));
  if (!((ends[0] as number) < (ends[1] as number))) nodes.reverse();
  const edits = nodes
    .map((e) => ({ id: e.id, editor: e.editor?.login ?? null, at: e.editedAt }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { edits, cut: (raw?.totalCount ?? nodes.length) > nodes.length };
}

function detailsOf(raw: RawDetails, repo: string): IssueDetails {
  // Without one of these a change would seem to be nobody's, or a relationship gone.
  if (
    !raw.timelineItems?.nodes ||
    !raw.subIssues?.nodes ||
    !raw.blockedBy?.nodes ||
    !raw.projectItems?.nodes ||
    raw.parent === undefined ||
    raw.author === undefined ||
    raw.lastEditedAt === undefined ||
    (raw.lastEditedAt !== null && !raw.userContentEdits?.nodes)
  ) {
    throw unreadable(`all of #${raw.number}`);
  }
  const labelActors: Record<string, Login> = {};
  const unlabeled: Record<string, Login> = {};
  const parentAdded: Record<number, Login> = {};
  const parentRemoved: Record<number, Login> = {};
  const blockerAdded: Record<number, Login> = {};
  const blockerRemoved: Record<number, Login> = {};
  const statusField: Record<string, IssueEvent[]> = {};
  const renames: IssueEvent<string>[] = [];
  const states: IssueEvent<string>[] = [];
  const types: IssueEvent[] = [];
  const events: IssueHistory["events"] = [];
  let issueTypeActor: Login = null;
  let issueType: Login = null;
  let title: Login = null;
  let state: IssueHistory["state"] = null;
  const put = (map: Record<number, Login>, ref: RawRef | null | undefined, actor: Login) => {
    if (ref?.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()) map[ref.number] = actor;
  };
  for (const event of raw.timelineItems.nodes) {
    const actor = event.actor?.login ?? null;
    const at = event.createdAt ?? "";
    const change = <T>(value: T): IssueEvent<T> => ({ id: event.id, actor, at, value });
    events.push({ id: event.id, at });
    switch (event.__typename) {
      case "LabeledEvent":
        if (event.label) labelActors[event.label.name] = actor;
        break;
      case "UnlabeledEvent":
        if (!event.label) break;
        delete labelActors[event.label.name];
        unlabeled[event.label.name] = actor;
        break;
      case "IssueTypeAddedEvent":
      case "IssueTypeChangedEvent":
        issueTypeActor = issueType = actor;
        types.push(change(event.issueType?.name ?? null));
        break;
      case "IssueTypeRemovedEvent":
        issueTypeActor = null;
        issueType = actor;
        types.push(change(null));
        break;
      case "RenamedTitleEvent":
        title = actor;
        renames.push(change(event.currentTitle ?? ""));
        break;
      case "ClosedEvent":
        state = { actor, byPullRequest: event.closer?.__typename === "PullRequest" };
        states.push(change(stateOf("closed", event.stateReason)));
        break;
      case "ReopenedEvent":
        state = { actor, byPullRequest: false };
        states.push(change("open"));
        break;
      case "ParentIssueAddedEvent":
        put(parentAdded, event.parent, actor);
        break;
      case "ParentIssueRemovedEvent":
        put(parentRemoved, event.parent, actor);
        break;
      case "BlockedByAddedEvent":
        put(blockerAdded, event.blockingIssue, actor);
        break;
      case "BlockedByRemovedEvent":
        put(blockerRemoved, event.blockingIssue, actor);
        break;
      case "ProjectV2ItemStatusChangedEvent": {
        const id = event.project?.id;
        if (!id) break;
        const changes = statusField[id] ?? [];
        changes.push(change(event.status || null));
        statusField[id] = changes;
        break;
      }
    }
  }
  // The latest body edit says whether the hidden line is trusted (§14.3).
  // GitHub lists an issue's edits newest first; the other end is read too
  // and the latest of them all taken, so an edit by someone outside
  // `people` is never missed if that order ever changed.
  const { edits, cut } = editsOf(raw.userContentEdits);
  const other = raw.otherEndEdits?.nodes[0]?.editedAt;
  const latest = edits.at(-1)?.at;
  const newestFirst = other === undefined || latest === undefined || other <= latest;
  const lastEdit = editsOf({
    nodes: [...(raw.userContentEdits?.nodes ?? []), ...(raw.otherEndEdits?.nodes ?? [])],
  }).edits.at(-1);
  const ref = (r: RawRef): IssueRef => ({ repo: r.repository.nameWithOwner, number: r.number });
  const items = raw.projectItems.nodes;
  return {
    number: raw.number,
    nodeId: raw.id,
    author: raw.author?.login ?? null,
    lastEditor: raw.lastEditedAt === null ? undefined : (lastEdit?.editor ?? null),
    labelActors,
    issueTypeActor,
    parent: raw.parent ? ref(raw.parent) : null,
    subIssues: raw.subIssues.nodes.map(ref),
    blockedBy: raw.blockedBy.nodes.map(ref),
    projectStatus: Object.fromEntries(
      items.map((n) => [n.project.id, n.fieldValueByName?.name ?? null]),
    ),
    updatedAt: raw.updatedAt ?? null,
    content: {
      title: raw.title,
      body: raw.body,
      state: raw.state.toLowerCase() === "closed" ? "closed" : "open",
      state_reason: raw.stateReason?.toLowerCase() ?? null,
      labels: raw.labels?.nodes ?? [],
      type: raw.issueType ?? null,
    },
    history: {
      renames,
      states,
      types,
      events,
      title,
      unlabeled,
      issueType,
      state,
      parentAdded,
      parentRemoved,
      blockerAdded,
      blockerRemoved,
      edits,
      editsSince: !cut ? "" : newestFirst ? (edits[0]?.at ?? null) : null,
      statusField,
      fieldValue: Object.fromEntries(
        items.flatMap((n) =>
          n.fieldValueByName?.updatedAt
            ? [
                [
                  n.project.id,
                  {
                    writer: n.fieldValueByName.creator?.login ?? null,
                    at: n.fieldValueByName.updatedAt,
                  },
                ],
              ]
            : [],
        ),
      ),
    },
  };
}

/** An answer that has an issue; what it says is known only then. */
function issueOf(answer: RestIssue, method: string, path: string): RestIssue {
  const read =
    typeof answer?.number === "number" &&
    typeof answer.id === "number" &&
    typeof answer.title === "string" &&
    typeof answer.html_url === "string" &&
    typeof answer.updated_at === "string" &&
    Array.isArray(answer.labels);
  if (!read) throw new GitHubError(`GitHub's answer to ${method} ${path} can't be read`, 0);
  return answer;
}

/** An answer that has a comment. */
function commentOf(answer: RestComment, method: string, path: string): RestComment {
  if (typeof answer?.id !== "number" || typeof answer.node_id !== "string") {
    throw new GitHubError(`GitHub's answer to ${method} ${path} can't be read`, 0);
  }
  return answer;
}

function clean(write: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(write).filter(([, v]) => v !== undefined));
}
