/**
 * The issue adapter for GitHub (§14.8): a linked repository's issues through
 * the board's App, with its installation token (Issues permission). REST
 * for the issues themselves; GraphQL for what REST doesn't give in one
 * request: issue types, who set each label and type, the body's edits,
 * sub-issues, blockers and project fields (§14.5, §14.6).
 */
import type { IssueProvenance, IssueSnapshot } from "@herdr-board/core";
import type { GitHubApp } from "./app.ts";
import { GitHubError } from "./app.ts";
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
  updated_at: string;
  pull_request?: unknown;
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
}

/** The repository as linking needs it (§14.1). */
export interface IssueRepoInfo {
  private: boolean;
  owner: string;
  ownerType: "User" | "Organization";
  /** Its organization's issue types by name; empty for a person's repository. */
  issueTypes: string[];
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

export class GitHubIssues {
  readonly name: string;

  constructor(
    private readonly app: GitHubApp,
    readonly repo: GitHubRepo,
  ) {
    this.name = repoName(repo);
  }

  private path(rest = ""): string {
    return `/repos/${this.name}${rest}`;
  }

  async info(): Promise<IssueRepoInfo> {
    const repo = await this.app.request<{
      private?: boolean;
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
    return this.app.request<RestIssue>(this.repo, "POST", this.path("/issues"), clean(write));
  }

  async update(number: number, write: IssueWrite): Promise<RestIssue> {
    return this.app.request<RestIssue>(
      this.repo,
      "PATCH",
      this.path(`/issues/${number}`),
      clean(write),
    );
  }

  /** Makes `child` (its REST id) a sub-issue of `parent`, replacing a parent it has. */
  async addSubIssue(parent: number, childId: number): Promise<void> {
    await this.app.request(this.repo, "POST", this.path(`/issues/${parent}/sub_issues`), {
      sub_issue_id: childId,
      replace_parent: true,
    });
  }

  /** Marks `number` as blocked by `blockerId` (its REST id). */
  async addBlockedBy(number: number, blockerId: number): Promise<void> {
    await this.app.request(
      this.repo,
      "POST",
      this.path(`/issues/${number}/dependencies/blocked_by`),
      { issue_id: blockerId },
    );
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
  userContentEdits(first: 1) { nodes { editedAt editor { login } } }
  otherEndEdits: userContentEdits(last: 1) { nodes { editedAt editor { login } } }
  parent { number repository { nameWithOwner } }
  subIssues(first: 100) { nodes { number repository { nameWithOwner } } }
  blockedBy(first: 100) { nodes { number repository { nameWithOwner } } }
  timelineItems(last: 250, itemTypes: [LABELED_EVENT, UNLABELED_EVENT, ISSUE_TYPE_ADDED_EVENT, ISSUE_TYPE_CHANGED_EVENT]) {
    nodes {
      __typename
      ... on LabeledEvent { actor { login } label { name } createdAt }
      ... on UnlabeledEvent { actor { login } label { name } createdAt }
      ... on IssueTypeAddedEvent { actor { login } issueType { name } createdAt }
      ... on IssueTypeChangedEvent { actor { login } issueType { name } createdAt }
    }
  }
  projectItems(first: 20) {
    nodes {
      project { id }
      fieldValueByName(name: ${JSON.stringify(field)}) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
    }
  }
}`,
        { owner: this.repo.owner, name: this.repo.name },
      );
      for (const n of chunk) {
        const raw = data.repository?.[`i${n}`];
        if (raw) found.set(n, detailsOf(raw));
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

  /** Puts an issue (its node id) into a project and sets its field to an option (§14.3). */
  async setProjectOption(
    project: OrgProject,
    issueNodeId: string,
    optionId: string,
  ): Promise<void> {
    if (!project.field) throw new Error("the project has no field for the states");
    const added = await this.app.graphql<{ addProjectV2ItemById: { item: { id: string } } }>(
      this.repo,
      `mutation BoardAddProjectItem($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
}`,
      { project: project.id, content: issueNodeId },
    );
    await this.app.graphql(
      this.repo,
      `mutation BoardSetProjectField($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }
  ) { projectV2Item { id } }
}`,
      {
        project: project.id,
        item: added.addProjectV2ItemById.item.id,
        field: project.field.id,
        option: optionId,
      },
    );
  }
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
  nodes: { editedAt: string; editor: { login: string } | null }[];
}

interface RawDetails {
  number: number;
  id: string;
  author: { login: string } | null;
  lastEditedAt: string | null;
  userContentEdits?: RawEdits | null;
  otherEndEdits?: RawEdits | null;
  parent: { number: number; repository: { nameWithOwner: string } } | null;
  subIssues?: { nodes: { number: number; repository: { nameWithOwner: string } }[] } | null;
  blockedBy?: { nodes: { number: number; repository: { nameWithOwner: string } }[] } | null;
  timelineItems?: {
    nodes: {
      __typename: string;
      actor?: { login: string } | null;
      label?: { name: string } | null;
      issueType?: { name: string } | null;
    }[];
  } | null;
  projectItems?: {
    nodes: { project: { id: string }; fieldValueByName: { name?: string } | null }[];
  } | null;
}

function detailsOf(raw: RawDetails): IssueDetails {
  const labelActors: Record<string, string | null> = {};
  let issueTypeActor: string | null = null;
  for (const event of raw.timelineItems?.nodes ?? []) {
    const actor = event.actor?.login ?? null;
    if (event.__typename === "LabeledEvent" && event.label) labelActors[event.label.name] = actor;
    if (event.__typename === "UnlabeledEvent" && event.label) delete labelActors[event.label.name];
    if (
      event.__typename === "IssueTypeAddedEvent" ||
      event.__typename === "IssueTypeChangedEvent"
    ) {
      issueTypeActor = actor;
    }
  }
  // The latest body edit says whether the hidden line is trusted (§14.3).
  // GitHub lists an issue's edits newest first, so `first: 1` is it; the
  // other end is read too and the later of the two taken, so an edit by
  // someone outside `people` is never missed if that order ever changed.
  const ends = [raw.userContentEdits?.nodes?.[0], raw.otherEndEdits?.nodes?.[0]];
  const lastEdit = ends.reduce(
    (latest, e) => (e && (!latest || e.editedAt > latest.editedAt) ? e : latest),
    undefined as RawEdits["nodes"][number] | undefined,
  );
  const ref = (r: { number: number; repository: { nameWithOwner: string } }): IssueRef => ({
    repo: r.repository.nameWithOwner,
    number: r.number,
  });
  return {
    number: raw.number,
    nodeId: raw.id,
    author: raw.author?.login ?? null,
    lastEditor: raw.lastEditedAt === null ? undefined : (lastEdit?.editor?.login ?? null),
    labelActors,
    issueTypeActor,
    parent: raw.parent ? ref(raw.parent) : null,
    subIssues: (raw.subIssues?.nodes ?? []).map(ref),
    blockedBy: (raw.blockedBy?.nodes ?? []).map(ref),
    projectStatus: Object.fromEntries(
      (raw.projectItems?.nodes ?? []).map((n) => [n.project.id, n.fieldValueByName?.name ?? null]),
    ),
  };
}

function clean(write: IssueWrite): Record<string, unknown> {
  return Object.fromEntries(Object.entries(write).filter(([, v]) => v !== undefined));
}
