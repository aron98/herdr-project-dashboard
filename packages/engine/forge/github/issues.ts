/**
 * The issue adapter for GitHub (§14.8): a linked repository's issues through
 * the board's App, with its installation token (Issues permission). REST
 * for the issues themselves; GraphQL for what REST doesn't give in one
 * request: issue types, who set each label and type, the body's edits,
 * sub-issues, blockers and project fields (§14.5, §14.6).
 */
import type { IssueProvenance, IssueSnapshot } from "@herdr-board/core";
import type { GitHubApp, Page } from "./app.ts";
import { GitHubError } from "./app.ts";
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
  /** Its `updated_at` when these were read, to tell a change made since the issue was. */
  updatedAt: string | null;
  /** Who made each change the timeline tells of (§14.5). */
  history: IssueHistory;
}

/** An actor's login; `null` when GitHub doesn't say. */
export type Login = string | null;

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
  /** The body's edits read, oldest first. */
  edits: { editor: Login; at: string }[];
  /**
   * Since when {@link edits} are all of them: `""` for always, `null` when
   * that can't be told (more edits than were read).
   */
  editsSince: string | null;
  /** Changes of its projects' `Status` field, oldest first, by project node id. */
  statusField: Readonly<Record<string, { actor: Login; at: string }[]>>;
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

/** What an issue is created or changed with. */
export interface IssueWrite {
  title?: string;
  body?: string;
  labels?: string[];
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

  /** A write, in its turn; `create` for one that makes an issue or a comment. */
  private async write<T>(method: string, path: string, body: unknown, create = false): Promise<T> {
    await this.options.pacer?.turn(create, this.options.cancelled);
    return this.app.request<T>(this.repo, method, path, body);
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
    const ownerType = repo.owner?.type === "Organization" ? "Organization" : "User";
    let issueTypes: string[] = [];
    if (ownerType === "Organization") {
      const data = await this.app.graphql<{
        repository: { issueTypes: { nodes: { name: string }[] } | null } | null;
      }>(
        this.repo,
        `query BoardIssueTypes($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { issueTypes(first: 50) { nodes { name } } }
}`,
        { owner: this.repo.owner, name: this.repo.name },
      );
      issueTypes = (data.repository?.issueTypes?.nodes ?? []).map((n) => n.name);
    }
    return {
      // Only a repository GitHub says is private counts as one: the public one's
      // confirmation (§14.1) never fails open.
      private: repo.private === true,
      owner: repo.owner?.login ?? this.repo.owner,
      ownerType,
      issueTypes,
      fullName: repo.full_name ?? this.name,
      hasIssues: repo.has_issues !== false,
    };
  }

  /** The repository's issues, not pull requests, in number order (§14.6). */
  async list(state: "open" | "all"): Promise<RestIssue[]> {
    const issues: RestIssue[] = [];
    let path: string | undefined = this.path(
      `/issues?state=${state}&sort=created&direction=asc&per_page=100`,
    );
    while (path !== undefined) {
      const page: { body: RestIssue[]; next: string | undefined } = await this.app.requestPage<
        RestIssue[]
      >(this.repo, path);
      issues.push(...page.body.filter((i) => i.pull_request === undefined));
      path = page.next;
    }
    return issues.sort((a, b) => a.number - b.number);
  }

  async get(number: number): Promise<RestIssue> {
    return this.app.request<RestIssue>(this.repo, "GET", this.path(`/issues/${number}`));
  }

  async create(write: IssueWrite & { title: string }): Promise<RestIssue> {
    return this.write<RestIssue>("POST", this.path("/issues"), clean(write), true);
  }

  async update(number: number, write: IssueWrite): Promise<RestIssue> {
    return this.write<RestIssue>("PATCH", this.path(`/issues/${number}`), clean(write));
  }

  /** Makes `child` (its REST id) a sub-issue of `parent`, replacing a parent it has. */
  async addSubIssue(parent: number, childId: number): Promise<void> {
    await this.write("POST", this.path(`/issues/${parent}/sub_issues`), {
      sub_issue_id: childId,
      replace_parent: true,
    });
  }

  /** Makes `child` (its REST id) no sub-issue of `parent` any more. */
  async removeSubIssue(parent: number, childId: number): Promise<void> {
    await this.write("DELETE", this.path(`/issues/${parent}/sub_issue`), {
      sub_issue_id: childId,
    });
  }

  /** Marks `number` as blocked by `blockerId` (its REST id). */
  async addBlockedBy(number: number, blockerId: number): Promise<void> {
    await this.write("POST", this.path(`/issues/${number}/dependencies/blocked_by`), {
      issue_id: blockerId,
    });
  }

  /** Marks `number` as no longer blocked by `blockerId` (its REST id). */
  async removeBlockedBy(number: number, blockerId: number): Promise<void> {
    await this.write(
      "DELETE",
      this.path(`/issues/${number}/dependencies/blocked_by/${blockerId}`),
      undefined,
    );
  }

  // ── Changes since a cursor (§14.6) ─────────────────────────────────────────

  /** The issues, not pull requests, updated since `since`. */
  async changed(since: string, etag?: string): Promise<Changes<RestIssue>> {
    const changes = await this.since<RestIssue>(
      this.path(`/issues?state=all&${query(since)}`),
      etag,
    );
    return { ...changes, items: changes.items?.filter((i) => i.pull_request === undefined) };
  }

  /** The issues' comments updated since `since`; all of them without it. */
  async changedComments(since: string | undefined, etag?: string): Promise<Changes<RestComment>> {
    return this.since<RestComment>(this.path(`/issues/comments?${query(since)}`), etag);
  }

  /**
   * A list, latest update first: a change made while its pages are read
   * moves an item to the front, so none is skipped; the next poll sees it.
   */
  private async since<T>(first: string, etag: string | undefined): Promise<Changes<T>> {
    const items: T[] = [];
    let page: Page<T[] | undefined> = await this.app.requestPage<T[]>(this.repo, first, etag);
    if (page.body === undefined) return { items: undefined, etag };
    const whole = page.next === undefined ? page.etag : undefined;
    items.push(...page.body);
    while (page.next !== undefined) {
      page = await this.app.requestPage<T[]>(this.repo, page.next);
      items.push(...(page.body ?? []));
    }
    return { items, etag: whole };
  }

  /** One issue's comments, oldest first. */
  async commentsOf(number: number): Promise<RestComment[]> {
    const comments: RestComment[] = [];
    let path: string | undefined = this.path(`/issues/${number}/comments?per_page=100`);
    while (path !== undefined) {
      const page: Page<RestComment[]> = await this.app.requestPage<RestComment[]>(this.repo, path);
      comments.push(...page.body);
      path = page.next;
    }
    return comments;
  }

  async postComment(number: number, body: string): Promise<RestComment> {
    return this.write<RestComment>("POST", this.path(`/issues/${number}/comments`), { body }, true);
  }

  async updateComment(id: number, body: string): Promise<RestComment> {
    return this.write<RestComment>("PATCH", this.path(`/issues/comments/${id}`), { body });
  }

  /**
   * Who edited these comments (their node ids), by id (§14.4). An edit too
   * far back to be listed counts as one by nobody known.
   */
  async commentEditors(ids: readonly string[]): Promise<Map<string, Login[]>> {
    const editors = new Map<string, Login[]>();
    for (let i = 0; i < ids.length; i += 50) {
      const data = await this.app.graphql<{
        nodes: ({ id?: string; userContentEdits?: RawEdits | null } | null)[];
      }>(
        this.repo,
        `query BoardCommentEdits($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on IssueComment {
      id
      userContentEdits(first: ${EDITS_READ}) { totalCount nodes { editedAt editor { login } } }
    }
  }
}`,
        { ids: ids.slice(i, i + 50) },
        undefined,
        { missing: true },
      );
      for (const node of data.nodes) {
        if (!node?.id) continue;
        const { edits, cut } = editsOf(node.userContentEdits);
        editors.set(node.id, [...edits.map((e) => e.editor), ...(cut ? [null] : [])]);
      }
    }
    return editors;
  }

  /**
   * Which of these issues are still in the repository (§14.5), 100 to a
   * request: not those deleted or transferred.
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
   * project field `field` (§14.5), 50 to a request.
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
  author { login }
  lastEditedAt
  updatedAt
  userContentEdits(first: ${EDITS_READ}) { totalCount nodes { editedAt editor { login } } }
  otherEndEdits: userContentEdits(last: 1) { nodes { editedAt editor { login } } }
  parent { number repository { nameWithOwner } }
  subIssues(first: 100) { nodes { number repository { nameWithOwner } } }
  blockedBy(first: 100) { nodes { number repository { nameWithOwner } } }
  timelineItems(last: 250, itemTypes: [${TIMELINE_ITEMS.join(", ")}]) {
    nodes {
      __typename
      ... on LabeledEvent { actor { login } label { name } createdAt }
      ... on UnlabeledEvent { actor { login } label { name } createdAt }
      ... on IssueTypeAddedEvent { actor { login } issueType { name } createdAt }
      ... on IssueTypeChangedEvent { actor { login } issueType { name } createdAt }
      ... on IssueTypeRemovedEvent { actor { login } createdAt }
      ... on RenamedTitleEvent { actor { login } createdAt }
      ... on ClosedEvent { actor { login } closer { __typename } createdAt }
      ... on ReopenedEvent { actor { login } createdAt }
      ... on ParentIssueAddedEvent { actor { login } parent { number repository { nameWithOwner } } createdAt }
      ... on ParentIssueRemovedEvent { actor { login } parent { number repository { nameWithOwner } } createdAt }
      ... on BlockedByAddedEvent { actor { login } blockingIssue { number repository { nameWithOwner } } createdAt }
      ... on BlockedByRemovedEvent { actor { login } blockingIssue { number repository { nameWithOwner } } createdAt }
      ... on ProjectV2ItemStatusChangedEvent { actor { login } project { id } createdAt }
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
    const fields = project.fields.nodes
      .filter((f) => typeof f.id === "string" && typeof f.name === "string" && f.options)
      .map((f) => ({ id: f.id as string, name: f.name as string, options: f.options ?? [] }));
    return { id: project.id, fields, field: undefined };
  }

  /**
   * Puts an issue (its node id) into a project and sets its field to an
   * option, or, with `null`, to none (§14.3).
   */
  async setProjectOption(
    project: OrgProject,
    issueNodeId: string,
    optionId: string | null,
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
    const item = added.addProjectV2ItemById.item.id;
    await this.options.pacer?.turn(false, this.options.cancelled);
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

interface RawEdits {
  totalCount?: number;
  nodes: { editedAt: string; editor: { login: string } | null }[];
}

interface RawRef {
  number: number;
  repository: { nameWithOwner: string };
}

interface RawEvent {
  __typename: string;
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
  edits: { editor: Login; at: string }[];
  cut: boolean;
} {
  const nodes = raw?.nodes ?? [];
  const edits = nodes
    .map((e) => ({ editor: e.editor?.login ?? null, at: e.editedAt }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { edits, cut: (raw?.totalCount ?? nodes.length) > nodes.length };
}

function detailsOf(raw: RawDetails, repo: string): IssueDetails {
  const labelActors: Record<string, Login> = {};
  const unlabeled: Record<string, Login> = {};
  const parentAdded: Record<number, Login> = {};
  const parentRemoved: Record<number, Login> = {};
  const blockerAdded: Record<number, Login> = {};
  const blockerRemoved: Record<number, Login> = {};
  const statusField: Record<string, { actor: Login; at: string }[]> = {};
  let issueTypeActor: Login = null;
  let issueType: Login = null;
  let title: Login = null;
  let state: IssueHistory["state"] = null;
  const put = (map: Record<number, Login>, ref: RawRef | null | undefined, actor: Login) => {
    if (ref?.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()) map[ref.number] = actor;
  };
  for (const event of raw.timelineItems?.nodes ?? []) {
    const actor = event.actor?.login ?? null;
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
        break;
      case "IssueTypeRemovedEvent":
        issueTypeActor = null;
        issueType = actor;
        break;
      case "RenamedTitleEvent":
        title = actor;
        break;
      case "ClosedEvent":
        state = { actor, byPullRequest: event.closer?.__typename === "PullRequest" };
        break;
      case "ReopenedEvent":
        state = { actor, byPullRequest: false };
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
        changes.push({ actor, at: event.createdAt ?? "" });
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
  const items = raw.projectItems?.nodes ?? [];
  return {
    number: raw.number,
    nodeId: raw.id,
    author: raw.author?.login ?? null,
    lastEditor: raw.lastEditedAt === null ? undefined : (lastEdit?.editor ?? null),
    labelActors,
    issueTypeActor,
    parent: raw.parent ? ref(raw.parent) : null,
    subIssues: (raw.subIssues?.nodes ?? []).map(ref),
    blockedBy: (raw.blockedBy?.nodes ?? []).map(ref),
    projectStatus: Object.fromEntries(
      items.map((n) => [n.project.id, n.fieldValueByName?.name ?? null]),
    ),
    updatedAt: raw.updatedAt ?? null,
    history: {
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

function clean(write: IssueWrite): Record<string, unknown> {
  return Object.fromEntries(Object.entries(write).filter(([, v]) => v !== undefined));
}
