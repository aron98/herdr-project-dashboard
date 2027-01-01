/**
 * The fake GitHub's issues (spec §14): issues with labels, issue types,
 * sub-issues and blockers, who did what (timeline events, body edits),
 * organizations' projects, and the GraphQL queries and mutations the board's
 * issue adapter sends, recognised by their operation name.
 */

/** A timeline event: who did what, and when. */
export interface FakeIssueEvent {
  kind:
    | "labeled"
    | "unlabeled"
    | "issue_type"
    | "renamed"
    | "closed"
    | "reopened"
    | "parent_added"
    | "parent_removed"
    | "blocked_by_added"
    | "blocked_by_removed"
    | "project_status";
  actor: string | null;
  label?: string;
  issueType?: string | null;
  /** The parent or blocker, by `owner/name#number`. */
  other?: string;
  /** For `closed`: what closed it, when not a person (`PullRequest`). */
  closer?: string;
  /** For `project_status`: the project's node id. */
  project?: string;
  /** The value it set: a rename's title, a closing's reason, the Status field's option. */
  value?: string | null;
  at: string;
}

export interface FakeComment {
  id: number;
  node_id: string;
  issue: number;
  author: string | null;
  body: string;
  created_at: string;
  updated_at: string;
  edits: { editor: string | null; at: string }[];
}

export interface FakeIssue {
  id: number;
  node_id: string;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  state_reason: "completed" | "not_planned" | "reopened" | null;
  labels: string[];
  issue_type: string | null;
  author: string | null;
  created_at: string;
  updated_at: string;
  /** Body edits after it was opened, oldest first. */
  edits: { editor: string | null; at: string }[];
  events: FakeIssueEvent[];
  /** The parent's number, in the same repository. */
  parent: number | null;
  /** Blockers, by `owner/name#number`. */
  blocked_by: string[];
  /** A parent or blocker in another repository, by `owner/name#number`. */
  outsideParent?: string;
  pull_request?: boolean;
  /** Deleted, or transferred to this repository (`owner/name#number`). */
  gone?: true | string;
}

/** What a test seeds an issue with. */
export interface IssueSeed {
  title: string;
  body?: string;
  author?: string;
  state?: "open" | "closed";
  state_reason?: "completed" | "not_planned" | null;
  /** Labels, each set by `author` unless given as `{ name: actor }`. */
  labels?: string[] | Record<string, string | null>;
  issue_type?: string | null;
  /** Who set the issue type; `author` by default. */
  issue_type_actor?: string | null;
  edits?: { editor: string | null; at?: string }[];
  parent?: number | null;
  /** Blockers: numbers in this repository, or `owner/name#number`. */
  blocked_by?: (number | string)[];
  outsideParent?: string;
  pull_request?: boolean;
}

/** An organization's project (§14.3): one single-select field with its options. */
export interface FakeProject {
  id: string;
  org: string;
  number: number;
  fields: { id: string; name: string; options: { id: string; name: string }[] }[];
  /** Items: issue node id → field values by field id (option id). */
  items: {
    id: string;
    content: string;
    values: Record<string, string>;
    /** Who wrote each field's value last, and when. */
    written: Record<string, { writer: string | null; at: string }>;
  }[];
}

export interface FakeIssueRepo {
  fullName: string;
  issues: FakeIssue[];
  issueTypes: string[];
  comments?: FakeComment[];
}

/** A GitHub error; `type` is GraphQL's (`NOT_FOUND`). */
export class FakeError {
  constructor(
    readonly status: number,
    readonly message: string,
  ) {}
}

/** What someone changes on an issue on GitHub ({@link FakeIssues.edit}). */
export interface IssueEdit {
  title?: string;
  body?: string;
  addLabels?: string[];
  removeLabels?: string[];
  issue_type?: string | null;
  state?: "open" | "closed";
  state_reason?: "completed" | "not_planned";
  /** What closed it: a merged pull request (`PullRequest`). */
  closer?: string;
  parent?: number | null;
  addBlockedBy?: number[];
  removeBlockedBy?: number[];
}

export class FakeIssues {
  private seq = 1000;
  readonly projects: FakeProject[] = [];
  /**
   * Lists body edits oldest first instead of newest first as GitHub does,
   * to check the adapter doesn't rest on that order.
   */
  editsOldestFirst = false;

  constructor(
    private readonly now: () => Date,
    /** The App's bot login, the author of what it writes. */
    private readonly appLogin: () => string,
  ) {}

  private stamp(): string {
    return this.now()
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");
  }

  /** Seeds an issue as a person or outsider opened it. */
  seed(repo: FakeIssueRepo, seed: IssueSeed): FakeIssue {
    const at = this.stamp();
    const author = seed.author ?? "octocat";
    const labelMap: Record<string, string | null> = Array.isArray(seed.labels)
      ? Object.fromEntries(seed.labels.map((l) => [l, author]))
      : (seed.labels ?? {});
    const issue = this.make(repo, {
      title: seed.title,
      body: seed.body ?? "",
      author,
      labels: Object.keys(labelMap),
      issue_type: seed.issue_type ?? null,
    });
    issue.events = Object.entries(labelMap).map(([label, actor]) => ({
      kind: "labeled" as const,
      actor,
      label,
      at,
    }));
    if (seed.issue_type) {
      issue.events.push({
        kind: "issue_type",
        actor: seed.issue_type_actor === undefined ? author : seed.issue_type_actor,
        issueType: seed.issue_type,
        at,
      });
    }
    issue.state = seed.state ?? "open";
    issue.state_reason = issue.state === "closed" ? (seed.state_reason ?? "completed") : null;
    issue.edits = (seed.edits ?? []).map((e) => ({ editor: e.editor, at: e.at ?? at }));
    issue.parent = seed.parent ?? null;
    issue.blocked_by = (seed.blocked_by ?? []).map((b) =>
      typeof b === "number" ? `${repo.fullName}#${b}` : b,
    );
    if (seed.outsideParent) issue.outsideParent = seed.outsideParent;
    if (seed.pull_request) issue.pull_request = true;
    return issue;
  }

  private make(
    repo: FakeIssueRepo,
    fields: Pick<FakeIssue, "title" | "body" | "author" | "labels" | "issue_type">,
  ): FakeIssue {
    const at = this.stamp();
    const id = ++this.seq;
    const issue: FakeIssue = {
      id,
      node_id: `I_${id}`,
      number: repo.issues.length + 1,
      state: "open",
      state_reason: null,
      created_at: at,
      updated_at: at,
      edits: [],
      events: [],
      parent: null,
      blocked_by: [],
      ...fields,
    };
    repo.issues.push(issue);
    this.nodes.set(issue.node_id, issue);
    return issue;
  }

  /** An organization's project with a single-select field `name` and these options. */
  project(org: string, number: number, field = "Status", options: string[] = []): FakeProject {
    const id = `PVT_${++this.seq}`;
    const project: FakeProject = {
      id,
      org,
      number,
      fields: [
        {
          id: `F_${++this.seq}`,
          name: field,
          options: options.map((name) => ({ id: `O_${++this.seq}`, name })),
        },
      ],
      items: [],
    };
    this.projects.push(project);
    return project;
  }

  /** Adds a single-select field to a project. */
  addField(project: FakeProject, name: string, options: string[]): void {
    project.fields.push({
      id: `F_${++this.seq}`,
      name,
      options: options.map((option) => ({ id: `O_${++this.seq}`, name: option })),
    });
  }

  /** Puts an issue into a project with a field's option, as someone did on GitHub. */
  setItem(
    project: FakeProject,
    issue: FakeIssue,
    field: string,
    option: string,
    actor: string | null = "octocat",
  ): void {
    const f = project.fields.find((x) => x.name === field);
    const o = f?.options.find((x) => x.name === option);
    if (!f || !o) throw new Error(`the project has no ${field} option ${option}`);
    let item = project.items.find((i) => i.content === issue.node_id);
    if (!item) {
      item = { id: `PVTI_${++this.seq}`, content: issue.node_id, values: {}, written: {} };
      project.items.push(item);
    }
    this.writeValue(project, item, f.id, o.id, actor);
  }

  private writeValue(
    project: FakeProject,
    item: FakeProject["items"][number],
    field: string,
    option: string | undefined,
    actor: string | null,
  ): void {
    const at = this.stamp();
    if (option === undefined) {
      delete item.values[field];
      delete item.written[field];
    } else {
      item.values[field] = option;
      item.written[field] = { writer: actor, at };
    }
    const f = project.fields.find((x) => x.id === field);
    if (f?.name !== "Status") return;
    // GitHub's timeline has the Status field's changes only (§14.5).
    this.byNode(item.content)?.events.push({
      kind: "project_status",
      actor,
      project: project.id,
      value: f?.options.find((o) => o.id === option)?.name ?? "",
      at,
    });
  }

  private readonly nodes = new Map<string, FakeIssue>();
  private byNode(id: string): FakeIssue | undefined {
    return this.nodes.get(id);
  }

  // ── What people do on GitHub ──────────────────────────────────────────────

  /** `actor` changes an issue on GitHub, with the events GitHub records. */
  edit(repo: FakeIssueRepo, number: number, actor: string | null, change: IssueEdit): FakeIssue {
    const issue = this.get(repo, number);
    const at = this.stamp();
    const event = (e: Omit<FakeIssueEvent, "actor" | "at">) =>
      issue.events.push({ ...e, actor, at });
    if (change.title !== undefined && change.title !== issue.title) {
      issue.title = change.title;
      event({ kind: "renamed", value: change.title });
    }
    if (change.body !== undefined && change.body !== issue.body) {
      issue.body = change.body;
      issue.edits.push({ editor: actor, at });
    }
    for (const label of change.addLabels ?? []) {
      if (issue.labels.includes(label)) continue;
      issue.labels.push(label);
      event({ kind: "labeled", label });
    }
    for (const label of change.removeLabels ?? []) {
      if (!issue.labels.includes(label)) continue;
      issue.labels = issue.labels.filter((l) => l !== label);
      event({ kind: "unlabeled", label });
    }
    if (change.issue_type !== undefined && change.issue_type !== issue.issue_type) {
      issue.issue_type = change.issue_type;
      event({ kind: "issue_type", issueType: change.issue_type });
    }
    if (change.state !== undefined && change.state !== issue.state) {
      issue.state = change.state;
      issue.state_reason =
        change.state === "open" ? "reopened" : (change.state_reason ?? "completed");
      event({
        kind: change.state === "open" ? "reopened" : "closed",
        value: issue.state_reason,
        ...(change.closer ? { closer: change.closer } : {}),
      });
    }
    if (change.parent !== undefined && change.parent !== issue.parent) {
      this.setParent(repo, issue, change.parent, actor);
    }
    for (const n of change.addBlockedBy ?? []) this.block(repo, issue, n, true, actor);
    for (const n of change.removeBlockedBy ?? []) this.block(repo, issue, n, false, actor);
    issue.updated_at = at;
    return issue;
  }

  private setParent(
    repo: FakeIssueRepo,
    issue: FakeIssue,
    parent: number | null,
    actor: string | null,
  ): void {
    const at = this.stamp();
    const ref = (n: number) => `${repo.fullName}#${n}`;
    if (issue.parent !== null) {
      issue.events.push({ kind: "parent_removed", other: ref(issue.parent), actor, at });
      this.get(repo, issue.parent).updated_at = at;
    }
    issue.parent = parent;
    if (parent !== null) {
      issue.events.push({ kind: "parent_added", other: ref(parent), actor, at });
      this.get(repo, parent).updated_at = at;
    }
    issue.updated_at = at;
  }

  private block(
    repo: FakeIssueRepo,
    issue: FakeIssue,
    blocker: number,
    add: boolean,
    actor: string | null,
  ): void {
    const other = `${repo.fullName}#${blocker}`;
    if (issue.blocked_by.includes(other) === add) return;
    issue.blocked_by = add
      ? [...issue.blocked_by, other]
      : issue.blocked_by.filter((b) => b !== other);
    const at = this.stamp();
    issue.events.push({ kind: add ? "blocked_by_added" : "blocked_by_removed", other, actor, at });
    issue.updated_at = at;
  }

  /** The issue is deleted, or, with `to` (`owner/name#number`), transferred. */
  remove(repo: FakeIssueRepo, number: number, to?: string): void {
    this.get(repo, number).gone = to ?? true;
  }

  /** Someone comments on an issue. */
  comment(repo: FakeIssueRepo, number: number, author: string | null, body: string): FakeComment {
    const issue = this.get(repo, number);
    const at = this.stamp();
    const id = ++this.seq;
    const comment: FakeComment = {
      id,
      node_id: `IC_${id}`,
      issue: number,
      author,
      body,
      created_at: at,
      updated_at: at,
      edits: [],
    };
    repo.comments ??= [];
    repo.comments.push(comment);
    issue.updated_at = at;
    return comment;
  }

  commentOf(repo: FakeIssueRepo, id: number): FakeComment {
    const comment = repo.comments?.find((c) => c.id === id);
    if (!comment) throw new FakeError(404, "Not Found");
    return comment;
  }

  /** Someone edits a comment. */
  editComment(repo: FakeIssueRepo, id: number, editor: string | null, body: string): FakeComment {
    const comment = this.commentOf(repo, id);
    comment.body = body;
    comment.updated_at = this.stamp();
    comment.edits.push({ editor, at: comment.updated_at });
    return comment;
  }

  /** `GET …/issues/comments` (with `since`) and `GET …/issues/:n/comments`. */
  listComments(
    repo: FakeIssueRepo,
    query: URLSearchParams,
    number?: number,
  ): { body: unknown[]; link?: string } {
    if (number !== undefined) this.get(repo, number);
    const since = query.get("since");
    const found = (repo.comments ?? [])
      .filter((c) => number === undefined || c.issue === number)
      .filter((c) => since === null || Date.parse(c.updated_at) >= Date.parse(since));
    if (query.get("sort") === "updated") sortUpdated(found, query);
    return paged(
      found.map((c) => this.restComment(repo, c)),
      query,
      `${repo.fullName}/issues/${number === undefined ? "" : `${number}/`}comments`,
    );
  }

  restComment(repo: FakeIssueRepo, comment: FakeComment): Record<string, unknown> {
    return {
      id: comment.id,
      node_id: comment.node_id,
      body: comment.body,
      user: comment.author ? { login: comment.author } : null,
      issue_url: `https://api.github.test/repos/${repo.fullName}/issues/${comment.issue}`,
      created_at: comment.created_at,
      updated_at: comment.updated_at,
    };
  }

  /** The option an issue's item has in a project's field, by name. */
  projectValue(project: FakeProject, issue: FakeIssue, field = "Status"): string | undefined {
    const f = project.fields.find((x) => x.name === field);
    const item = project.items.find((i) => i.content === issue.node_id);
    const option = f && item ? item.values[f.id] : undefined;
    return f?.options.find((o) => o.id === option)?.name;
  }

  // ── REST ──────────────────────────────────────────────────────────────────

  /**
   * `GET /repos/:o/:r/issues`: by number, or by `updated` with `since`;
   * `state`, `per_page` and `page`, with a `Link`.
   */
  list(repo: FakeIssueRepo, query: URLSearchParams): { body: unknown[]; link?: string } {
    const state = query.get("state") ?? "open";
    const direction = query.get("direction") ?? "desc";
    const since = query.get("since");
    const all = repo.issues
      .filter((i) => i.gone === undefined && (state === "all" || i.state === state))
      .filter((i) => since === null || Date.parse(i.updated_at) >= Date.parse(since))
      .sort((a, b) => (direction === "asc" ? a.number - b.number : b.number - a.number));
    if (query.get("sort") === "updated") sortUpdated(all, query);
    return paged(
      all.map((i) => this.rest(repo, i)),
      query,
      `${repo.fullName}/issues`,
    );
  }

  /** An issue as it is read: 404 for a deleted one, the new one for a transferred one. */
  read(repo: FakeIssueRepo, number: number): unknown {
    const issue = this.get(repo, number);
    if (issue.gone === true) throw new FakeError(410, "This issue was deleted");
    if (issue.gone !== undefined) {
      // GitHub redirects to it, which `fetch` follows.
      const [name, n] = issue.gone.split("#") as [string, string];
      return { ...this.rest({ ...repo, fullName: name }, issue), number: Number(n) };
    }
    return this.rest(repo, issue);
  }

  get(repo: FakeIssueRepo, number: number): FakeIssue {
    const issue = repo.issues.find((i) => i.number === number);
    if (!issue) throw new FakeError(404, "Not Found");
    return issue;
  }

  /** `POST /repos/:o/:r/issues`, as the App. */
  create(repo: FakeIssueRepo, body: Record<string, unknown>): unknown {
    if (typeof body.title !== "string" || body.title === "") {
      throw new FakeError(422, "Validation Failed: title");
    }
    const type = this.typeOf(repo, body.type);
    const labels = this.labelsOf(body.labels);
    const issue = this.make(repo, {
      title: body.title,
      body: typeof body.body === "string" ? body.body : "",
      author: this.appLogin(),
      labels,
      issue_type: type ?? null,
    });
    const at = this.stamp();
    issue.events = labels.map((label) => ({
      kind: "labeled" as const,
      actor: this.appLogin(),
      label,
      at,
    }));
    if (type)
      issue.events.push({ kind: "issue_type", actor: this.appLogin(), issueType: type, at });
    return this.rest(repo, issue);
  }

  /** `PATCH /repos/:o/:r/issues/:n`, as the App. */
  update(repo: FakeIssueRepo, number: number, body: Record<string, unknown>): unknown {
    const issue = this.get(repo, number);
    if (issue.gone !== undefined) throw new FakeError(410, "This issue was deleted");
    const at = this.stamp();
    if (typeof body.title === "string" && body.title !== issue.title) {
      issue.title = body.title;
      issue.events.push({ kind: "renamed", actor: this.appLogin(), value: body.title, at });
    }
    if (typeof body.body === "string" && body.body !== issue.body) {
      issue.body = body.body;
      issue.edits.push({ editor: this.appLogin(), at });
    }
    if (body.state === "open" || body.state === "closed") {
      if (body.state !== issue.state) {
        const kind = body.state === "open" ? ("reopened" as const) : ("closed" as const);
        issue.state = body.state;
        issue.state_reason =
          body.state === "open"
            ? "reopened"
            : body.state_reason === "not_planned"
              ? "not_planned"
              : "completed";
        issue.events.push({ kind, actor: this.appLogin(), value: issue.state_reason, at });
      } else if (body.state === "closed" && body.state_reason === "not_planned") {
        issue.state_reason = "not_planned";
      }
    }
    if (body.labels !== undefined) {
      const labels = this.labelsOf(body.labels);
      for (const label of labels.filter((l) => !issue.labels.includes(l))) {
        issue.events.push({ kind: "labeled", actor: this.appLogin(), label, at });
      }
      for (const label of issue.labels.filter((l) => !labels.includes(l))) {
        issue.events.push({ kind: "unlabeled", actor: this.appLogin(), label, at });
      }
      issue.labels = labels;
    }
    if (body.type !== undefined) {
      const type = body.type === null ? null : (this.typeOf(repo, body.type) ?? null);
      issue.issue_type = type;
      issue.events.push({ kind: "issue_type", actor: this.appLogin(), issueType: type, at });
    }
    issue.updated_at = at;
    return this.rest(repo, issue);
  }

  /** `POST /repos/:o/:r/issues/:n/labels` `{ labels }`: the others stay. */
  addLabels(repo: FakeIssueRepo, number: number, body: Record<string, unknown>): unknown {
    const issue = this.get(repo, number);
    if (issue.gone !== undefined) throw new FakeError(410, "This issue was deleted");
    const has = new Set(issue.labels.map((l) => l.toLowerCase()));
    const added = this.labelsOf(body.labels).filter((l) => !has.has(l.toLowerCase()));
    this.edit(repo, number, this.appLogin(), { addLabels: added });
    return issue.labels.map((name) => ({ name }));
  }

  /** `DELETE /repos/:o/:r/issues/:n/labels/:name`: 404 when it isn't on the issue. */
  removeLabel(repo: FakeIssueRepo, number: number, name: string): unknown {
    const issue = this.get(repo, number);
    const label = issue.labels.find((l) => l.toLowerCase() === name.toLowerCase());
    if (label === undefined) throw new FakeError(404, "Label does not exist");
    this.edit(repo, number, this.appLogin(), { removeLabels: [label] });
    return issue.labels.map((l) => ({ name: l }));
  }

  /** `POST /repos/:o/:r/issues/:n/sub_issues` `{ sub_issue_id, replace_parent }`. */
  addSubIssue(repo: FakeIssueRepo, number: number, body: Record<string, unknown>): unknown {
    const parent = this.get(repo, number);
    const child = repo.issues.find((i) => i.id === body.sub_issue_id);
    if (!child) throw new FakeError(422, "Validation Failed: sub_issue_id");
    if (child.parent === parent.number || (child.parent !== null && body.replace_parent !== true)) {
      throw new FakeError(422, "Validation Failed: the issue already has a parent");
    }
    this.setParent(repo, child, parent.number, this.appLogin());
    return this.rest(repo, parent);
  }

  /** `DELETE /repos/:o/:r/issues/:n/sub_issue` `{ sub_issue_id }`. */
  removeSubIssue(repo: FakeIssueRepo, number: number, body: Record<string, unknown>): unknown {
    const child = repo.issues.find((i) => i.id === body.sub_issue_id);
    if (!child || child.parent !== number) throw new FakeError(404, "Not Found");
    this.setParent(repo, child, null, this.appLogin());
    return this.rest(repo, this.get(repo, number));
  }

  /** `POST /repos/:o/:r/issues/:n/dependencies/blocked_by` `{ issue_id }`. */
  addBlockedBy(repo: FakeIssueRepo, number: number, body: Record<string, unknown>): unknown {
    const issue = this.get(repo, number);
    const blocker = repo.issues.find((i) => i.id === body.issue_id);
    if (!blocker || issue.blocked_by.includes(`${repo.fullName}#${blocker.number}`)) {
      throw new FakeError(422, "Validation Failed: issue_id");
    }
    this.block(repo, issue, blocker.number, true, this.appLogin());
    return this.rest(repo, blocker);
  }

  /** `DELETE /repos/:o/:r/issues/:n/dependencies/blocked_by/:id`. */
  removeBlockedBy(repo: FakeIssueRepo, number: number, blockerId: number): unknown {
    const blocker = repo.issues.find((i) => i.id === blockerId);
    if (!blocker?.number) throw new FakeError(404, "Not Found");
    if (!this.get(repo, number).blocked_by.includes(`${repo.fullName}#${blocker.number}`)) {
      throw new FakeError(404, "Not Found");
    }
    this.block(repo, this.get(repo, number), blocker.number, false, this.appLogin());
    return this.rest(repo, blocker);
  }

  private typeOf(repo: FakeIssueRepo, type: unknown): string | undefined {
    if (type === undefined || type === null) return undefined;
    const found = repo.issueTypes.find((t) => t.toLowerCase() === String(type).toLowerCase());
    if (!found) throw new FakeError(422, `Validation Failed: no issue type ${String(type)}`);
    return found;
  }

  private labelsOf(labels: unknown): string[] {
    if (labels === undefined) return [];
    if (!Array.isArray(labels)) throw new FakeError(422, "Validation Failed: labels");
    return [...new Set(labels.map((l) => (typeof l === "string" ? l : String(l?.name))))];
  }

  /** An issue as GitHub's REST API answers it. */
  rest(repo: FakeIssueRepo, issue: FakeIssue): Record<string, unknown> {
    return {
      id: issue.id,
      node_id: issue.node_id,
      number: issue.number,
      title: issue.title,
      body: issue.body === "" ? null : issue.body,
      state: issue.state,
      state_reason: issue.state_reason,
      labels: issue.labels.map((name) => ({ name })),
      type: issue.issue_type ? { name: issue.issue_type } : null,
      user: issue.author ? { login: issue.author } : null,
      html_url: `https://github.com/${repo.fullName}/issues/${issue.number}`,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      ...(issue.pull_request ? { pull_request: { url: "x" } } : {}),
    };
  }

  // ── GraphQL ───────────────────────────────────────────────────────────────

  /**
   * Answers the adapter's GraphQL operations by name. `repoOf` finds a
   * repository the token may read; `projectAccess` says whether it may
   * reach an organization's projects.
   */
  graphql(
    request: { query?: string; operationName?: string; variables?: Record<string, unknown> },
    repoOf: (owner: string, name: string) => FakeIssueRepo,
    projectAccess: (org: string, write: boolean) => void,
  ): unknown {
    const query = request.query ?? "";
    const op = request.operationName ?? /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
    const vars = request.variables ?? {};
    if (op === "BoardIssueTypes") {
      const repo = repoOf(String(vars.owner), String(vars.name));
      return {
        repository: {
          issueTypes: repo.issueTypes.length
            ? { nodes: repo.issueTypes.map((name) => ({ name })) }
            : null,
        },
      };
    }
    if (op === "BoardIssueDetails") {
      const repo = repoOf(String(vars.owner), String(vars.name));
      const out: Record<string, unknown> = {};
      for (const m of query.matchAll(/(i\d+): issue\(number: (\d+)\)/g)) {
        const issue = repo.issues.find((i) => i.number === Number(m[2]));
        const field = /fieldValueByName\(name: "([^"]+)"\)/.exec(query)?.[1] ?? "Status";
        out[m[1] as string] =
          issue && issue.gone === undefined ? this.details(repo, issue, field) : null;
      }
      return { repository: out };
    }
    if (op === "BoardIssueSweep") {
      const repo = repoOf(String(vars.owner), String(vars.name));
      const out: Record<string, unknown> = {};
      for (const m of query.matchAll(/(i\d+): issue\(number: (\d+)\)/g)) {
        const issue = repo.issues.find((i) => i.number === Number(m[2]));
        out[m[1] as string] =
          issue && issue.gone === undefined
            ? { number: issue.number, repository: { nameWithOwner: repo.fullName } }
            : null;
      }
      return { repository: out };
    }
    if (op === "BoardNewestIssues") {
      const repo = repoOf(String(vars.owner), String(vars.name));
      const found = repo.issues.filter((i) => i.gone === undefined && !i.pull_request);
      return {
        repository: { issues: { nodes: found.slice(-100).map(({ number }) => ({ number })) } },
      };
    }
    if (op === "BoardNewestComments") {
      const repo = repoOf(String(vars.owner), String(vars.name));
      const issue = repo.issues.find((i) => i.number === vars.number && i.gone === undefined);
      const found = (repo.comments ?? []).filter((c) => c.issue === vars.number).slice(-100);
      const url = `https://github.com/${repo.fullName}/issues/${vars.number}`;
      const nodes = found.map((c) => ({ url: `${url}#issuecomment-${c.id}` }));
      return { repository: { issue: issue ? { comments: { nodes } } : null } };
    }
    if (op === "BoardCommentEdits") {
      const ids = (vars.ids ?? []) as string[];
      return {
        nodes: ids.map((id) => {
          const comment = this.allComments().find((c) => c.node_id === id);
          if (!comment) return null;
          const lastEditedAt = comment.edits.at(-1)?.at ?? null;
          return {
            id,
            lastEditedAt,
            userContentEdits: listed(numbered(id, comment.edits).reverse()),
          };
        }),
      };
    }
    if (op === "BoardProjectItems") {
      const project = this.projects.find((p) => p.id === vars.project);
      if (!project) return { node: null, rateLimit: { cost: 1 } };
      projectAccess(project.org, false);
      const name = /fieldValueByName\(name: "([^"]+)"\)/.exec(query)?.[1] ?? "Status";
      const start = typeof vars.after === "string" ? Number(vars.after) : 0;
      const items = project.items.slice(start, start + 100).map((item) => {
        const field = project.fields.find((f) => f.name === name);
        const option = field?.options.find((o) => o.id === item.values[field.id]);
        const issue = this.byNode(item.content);
        const repo = this.repos.find((r) => issue && r.issues.includes(issue));
        return {
          content:
            issue && repo
              ? { number: issue.number, repository: { nameWithOwner: repo.fullName } }
              : null,
          fieldValueByName: option ? { name: option.name } : null,
        };
      });
      return {
        node: {
          items: {
            pageInfo: {
              hasNextPage: start + 100 < project.items.length,
              endCursor: String(start + 100),
            },
            nodes: items,
          },
        },
        rateLimit: { cost: 1 },
      };
    }
    if (op === "BoardProjectItemOption") {
      const project = this.projects.find((p) => p.items.some((i) => i.id === vars.item));
      if (!project) return { node: null };
      projectAccess(project.org, false);
      const name = /fieldValueByName\(name: "([^"]+)"\)/.exec(query)?.[1] ?? "Status";
      const field = project.fields.find((f) => f.name === name);
      const value = project.items.find((i) => i.id === vars.item)?.values[field?.id ?? ""];
      const option = field?.options.find((o) => o.id === value);
      return { node: { fieldValueByName: option ? { name: option.name } : null } };
    }
    if (op === "BoardOrgProject") {
      projectAccess(String(vars.org), false);
      const project = this.projects.find(
        (p) => p.org.toLowerCase() === String(vars.org).toLowerCase() && p.number === vars.number,
      );
      return {
        organization: {
          projectV2: project
            ? {
                id: project.id,
                fields: {
                  nodes: project.fields.map((f) => ({
                    __typename: "ProjectV2SingleSelectField",
                    id: f.id,
                    name: f.name,
                    options: f.options,
                  })),
                },
              }
            : null,
        },
      };
    }
    if (
      op === "BoardAddProjectItem" ||
      op === "BoardSetProjectField" ||
      op === "BoardClearProjectField"
    ) {
      const project = this.projects.find((p) => p.id === vars.project);
      if (!project) throw new FakeError(200, "Could not resolve to a ProjectV2");
      projectAccess(project.org, true);
      if (op === "BoardAddProjectItem") {
        let item = project.items.find((i) => i.content === vars.content);
        if (!item) {
          item = {
            id: `PVTI_${++this.seq}`,
            content: String(vars.content),
            values: {},
            written: {},
          };
          project.items.push(item);
        }
        return { addProjectV2ItemById: { item: { id: item.id } } };
      }
      const item = project.items.find((i) => i.id === vars.item);
      if (!item) throw new FakeError(200, "Could not resolve to a ProjectV2Item");
      const option = op === "BoardClearProjectField" ? undefined : String(vars.option);
      this.writeValue(project, item, String(vars.field), option, this.appLogin());
      if (option === undefined) {
        return { clearProjectV2ItemFieldValue: { projectV2Item: { id: item.id } } };
      }
      return { updateProjectV2ItemFieldValue: { projectV2Item: { id: item.id } } };
    }
    throw new FakeError(200, `the fake doesn't know the operation ${op}`);
  }

  /** The repositories the fake GitHub knows, for lookups by node id. */
  readonly repos: FakeIssueRepo[] = [];

  private allComments(): FakeComment[] {
    return this.repos.flatMap((r) => r.comments ?? []);
  }

  private details(
    repo: FakeIssueRepo,
    issue: FakeIssue,
    fieldName: string,
  ): Record<string, unknown> {
    const ref = (full: string) => {
      const [name, number] = full.split("#") as [string, string];
      return { number: Number(number), repository: { nameWithOwner: name } };
    };
    const lastEdit = issue.edits.at(-1);
    const all = numbered(issue.node_id, issue.edits);
    const ordered = this.editsOldestFirst ? all : all.reverse();
    const edits = listed(ordered);
    return {
      number: issue.number,
      id: issue.node_id,
      title: issue.title,
      body: issue.body,
      state: issue.state.toUpperCase(),
      stateReason: issue.state_reason?.toUpperCase() ?? null,
      issueType: issue.issue_type ? { name: issue.issue_type } : null,
      labels: { nodes: issue.labels.map((name) => ({ name })) },
      author: issue.author ? { login: issue.author.replace(/\[bot\]$/, "") } : null,
      updatedAt: issue.updated_at,
      lastEditedAt: lastEdit?.at ?? null,
      // `userContentEdits(first: 50)` and `otherEndEdits: userContentEdits(last: 1)`:
      // newest first, as GitHub lists them, unless `editsOldestFirst`.
      userContentEdits: edits,
      otherEndEdits: { nodes: listed(ordered.slice(-1)).nodes },
      parent: issue.outsideParent
        ? ref(issue.outsideParent)
        : issue.parent !== null
          ? ref(`${repo.fullName}#${issue.parent}`)
          : null,
      subIssues: {
        nodes: repo.issues
          .filter((i) => i.parent === issue.number)
          .map((i) => ref(`${repo.fullName}#${i.number}`)),
      },
      blockedBy: { nodes: issue.blocked_by.map(ref) },
      timelineItems: {
        nodes: issue.events.map((e, i) => ({
          __typename: EVENT_TYPES[e.kind],
          id: `E_${issue.id}_${i}`,
          ...(e.kind === "renamed" ? { currentTitle: e.value } : {}),
          ...(e.kind === "closed" ? { stateReason: e.value?.toUpperCase() } : {}),
          ...(e.kind === "project_status" ? { status: e.value } : {}),
          actor: e.actor ? { login: bare(e.actor) } : null,
          createdAt: e.at,
          ...(e.label !== undefined ? { label: { name: e.label } } : {}),
          ...(e.kind === "issue_type"
            ? e.issueType
              ? { issueType: { name: e.issueType } }
              : { __typename: "IssueTypeRemovedEvent" }
            : {}),
          ...(e.kind === "closed" ? { closer: e.closer ? { __typename: e.closer } : null } : {}),
          ...(e.kind.startsWith("parent_") ? { parent: ref(e.other as string) } : {}),
          ...(e.kind.startsWith("blocked_by_") ? { blockingIssue: ref(e.other as string) } : {}),
          ...(e.project !== undefined ? { project: { id: e.project } } : {}),
        })),
      },
      projectItems: {
        nodes: this.projects
          .flatMap((p) =>
            p.items.filter((i) => i.content === issue.node_id).map((item) => ({ p, item })),
          )
          .map(({ p, item }) => {
            const field = p.fields.find((f) => f.name === fieldName);
            const option = field?.options.find((o) => o.id === item.values[field.id]);
            const written = field ? item.written[field.id] : undefined;
            return {
              project: { id: p.id },
              fieldValueByName: option
                ? {
                    name: option.name,
                    updatedAt: written?.at,
                    creator: written?.writer ? { login: bare(written.writer) } : null,
                  }
                : null,
            };
          }),
      },
    };
  }
}

const EVENT_TYPES: Record<FakeIssueEvent["kind"], string> = {
  labeled: "LabeledEvent",
  unlabeled: "UnlabeledEvent",
  issue_type: "IssueTypeAddedEvent",
  renamed: "RenamedTitleEvent",
  closed: "ClosedEvent",
  reopened: "ReopenedEvent",
  parent_added: "ParentIssueAddedEvent",
  parent_removed: "ParentIssueRemovedEvent",
  blocked_by_added: "BlockedByAddedEvent",
  blocked_by_removed: "BlockedByRemovedEvent",
  project_status: "ProjectV2ItemStatusChangedEvent",
};

/** Edits with their node ids, which stay the same as others are added. */
function numbered<T>(id: string, edits: readonly T[]): (T & { id: string })[] {
  return edits.map((e, i) => ({ ...e, id: `UCE_${id}_${i}` }));
}

/** The first 50 edits, as `userContentEdits(first: 50)` answers them. */
function listed(edits: readonly { id: string; editor: string | null; at: string }[]) {
  return {
    totalCount: edits.length,
    nodes: edits.slice(0, 50).map((e) => ({
      id: e.id,
      editedAt: e.at,
      editor: e.editor ? { login: bare(e.editor) } : null,
    })),
  };
}

function sortUpdated(items: { updated_at: string }[], query: URLSearchParams): void {
  const sign = query.get("direction") === "asc" ? 1 : -1;
  items.sort((a, b) => sign * (Date.parse(a.updated_at) - Date.parse(b.updated_at)));
}

/** A page of a list, with the `Link` to the next. */
function paged(
  all: unknown[],
  query: URLSearchParams,
  path: string,
): { body: unknown[]; link?: string } {
  const perPage = Math.min(Number(query.get("per_page") ?? 30), 100);
  const page = Number(query.get("page") ?? 1);
  const body = all.slice((page - 1) * perPage, page * perPage);
  if (page * perPage >= all.length) return { body };
  const next = new URLSearchParams(query);
  next.set("page", String(page + 1));
  return { body, link: `<https://api.github.test/repos/${path}?${next}>; rel="next"` };
}

/** GraphQL names a bot by its slug, without REST's `[bot]`. */
function bare(login: string): string {
  return login.replace(/\[bot\]$/, "");
}
