/**
 * The fake GitHub's issues (spec §14): issues with labels, issue types,
 * sub-issues and blockers, who did what (timeline events, body edits),
 * organizations' projects, and the GraphQL queries and mutations the board's
 * issue adapter sends, recognised by their operation name.
 */

/** A label or issue type event: who set it, and when. */
export interface FakeIssueEvent {
  kind: "labeled" | "unlabeled" | "issue_type";
  actor: string | null;
  label?: string;
  issueType?: string | null;
  at: string;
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
  items: { id: string; content: string; values: Record<string, string> }[];
}

export interface FakeIssueRepo {
  fullName: string;
  issues: FakeIssue[];
  issueTypes: string[];
}

/** A GitHub error. */
export class FakeError {
  constructor(
    readonly status: number,
    readonly message: string,
  ) {}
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
  setItem(project: FakeProject, issue: FakeIssue, field: string, option: string): void {
    const f = project.fields.find((x) => x.name === field);
    const o = f?.options.find((x) => x.name === option);
    if (!f || !o) throw new Error(`the project has no ${field} option ${option}`);
    let item = project.items.find((i) => i.content === issue.node_id);
    if (!item) {
      item = { id: `PVTI_${++this.seq}`, content: issue.node_id, values: {} };
      project.items.push(item);
    }
    item.values[f.id] = o.id;
  }

  /** The option an issue's item has in a project's field, by name. */
  projectValue(project: FakeProject, issue: FakeIssue, field = "Status"): string | undefined {
    const f = project.fields.find((x) => x.name === field);
    const item = project.items.find((i) => i.content === issue.node_id);
    const option = f && item ? item.values[f.id] : undefined;
    return f?.options.find((o) => o.id === option)?.name;
  }

  // ── REST ──────────────────────────────────────────────────────────────────

  /** `GET /repos/:o/:r/issues`: by number, `state`, `per_page` and `page`, with a `Link`. */
  list(repo: FakeIssueRepo, query: URLSearchParams): { body: unknown[]; link?: string } {
    const state = query.get("state") ?? "open";
    const perPage = Math.min(Number(query.get("per_page") ?? 30), 100);
    const page = Number(query.get("page") ?? 1);
    const direction = query.get("direction") ?? "desc";
    const all = repo.issues
      .filter((i) => state === "all" || i.state === state)
      .sort((a, b) => (direction === "asc" ? a.number - b.number : b.number - a.number));
    const slice = all.slice((page - 1) * perPage, page * perPage);
    const more = page * perPage < all.length;
    const next = new URLSearchParams(query);
    next.set("page", String(page + 1));
    return {
      body: slice.map((i) => this.rest(repo, i)),
      ...(more
        ? {
            link: `<https://api.github.test/repos/${repo.fullName}/issues?${next}>; rel="next"`,
          }
        : {}),
    };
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
    const at = this.stamp();
    if (typeof body.title === "string") issue.title = body.title;
    if (typeof body.body === "string" && body.body !== issue.body) {
      issue.body = body.body;
      issue.edits.push({ editor: this.appLogin(), at });
    }
    if (body.state === "open" || body.state === "closed") {
      if (body.state !== issue.state) {
        issue.state = body.state;
        issue.state_reason =
          body.state === "open"
            ? "reopened"
            : body.state_reason === "not_planned"
              ? "not_planned"
              : "completed";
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

  /** `POST /repos/:o/:r/issues/:n/sub_issues` `{ sub_issue_id, replace_parent }`. */
  addSubIssue(repo: FakeIssueRepo, number: number, body: Record<string, unknown>): unknown {
    const parent = this.get(repo, number);
    const child = repo.issues.find((i) => i.id === body.sub_issue_id);
    if (!child) throw new FakeError(422, "Validation Failed: sub_issue_id");
    if (child.parent !== null && child.parent !== parent.number && body.replace_parent !== true) {
      throw new FakeError(422, "Validation Failed: the issue already has a parent");
    }
    child.parent = parent.number;
    parent.updated_at = child.updated_at = this.stamp();
    return this.rest(repo, parent);
  }

  /** `POST /repos/:o/:r/issues/:n/dependencies/blocked_by` `{ issue_id }`. */
  addBlockedBy(repo: FakeIssueRepo, number: number, body: Record<string, unknown>): unknown {
    const issue = this.get(repo, number);
    const blocker = repo.issues.find((i) => i.id === body.issue_id);
    if (!blocker) throw new FakeError(422, "Validation Failed: issue_id");
    const ref = `${repo.fullName}#${blocker.number}`;
    if (!issue.blocked_by.includes(ref)) issue.blocked_by.push(ref);
    issue.updated_at = this.stamp();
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
        out[m[1] as string] = issue ? this.details(repo, issue, field) : null;
      }
      return { repository: out };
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
    if (op === "BoardAddProjectItem" || op === "BoardSetProjectField") {
      const project = this.projects.find((p) => p.id === vars.project);
      if (!project) throw new FakeError(200, "Could not resolve to a ProjectV2");
      projectAccess(project.org, true);
      if (op === "BoardAddProjectItem") {
        let item = project.items.find((i) => i.content === vars.content);
        if (!item) {
          item = { id: `PVTI_${++this.seq}`, content: String(vars.content), values: {} };
          project.items.push(item);
        }
        return { addProjectV2ItemById: { item: { id: item.id } } };
      }
      const item = project.items.find((i) => i.id === vars.item);
      if (!item) throw new FakeError(200, "Could not resolve to a ProjectV2Item");
      item.values[String(vars.field)] = String(vars.option);
      return { updateProjectV2ItemFieldValue: { projectV2Item: { id: item.id } } };
    }
    throw new FakeError(200, `the fake doesn't know the operation ${op}`);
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
    const lastLabeled = issue.events.filter((e) => e.kind !== "issue_type");
    const lastEdit = issue.edits.at(-1);
    const ordered = this.editsOldestFirst ? [...issue.edits] : [...issue.edits].reverse();
    const edits = ordered.map((e) => ({
      editedAt: e.at,
      editor: e.editor ? { login: bare(e.editor) } : null,
    }));
    return {
      number: issue.number,
      id: issue.node_id,
      author: issue.author ? { login: issue.author.replace(/\[bot\]$/, "") } : null,
      lastEditedAt: lastEdit?.at ?? null,
      // `userContentEdits(first: 1)` and `otherEndEdits: userContentEdits(last: 1)`:
      // newest first, as GitHub lists them, unless `editsOldestFirst`.
      userContentEdits: { nodes: edits.slice(0, 1) },
      otherEndEdits: { nodes: edits.slice(-1) },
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
        nodes: [
          ...lastLabeled.map((e) => ({
            __typename: e.kind === "labeled" ? "LabeledEvent" : "UnlabeledEvent",
            actor: e.actor ? { login: bare(e.actor) } : null,
            label: { name: e.label },
            createdAt: e.at,
          })),
          ...issue.events
            .filter((e) => e.kind === "issue_type")
            .map((e) => ({
              __typename: "IssueTypeAddedEvent",
              actor: e.actor ? { login: bare(e.actor) } : null,
              issueType: e.issueType ? { name: e.issueType } : null,
              createdAt: e.at,
            })),
        ],
      },
      projectItems: {
        nodes: this.projects
          .flatMap((p) =>
            p.items.filter((i) => i.content === issue.node_id).map((item) => ({ p, item })),
          )
          .map(({ p, item }) => {
            const field = p.fields.find((f) => f.name === fieldName);
            const option = field?.options.find((o) => o.id === item.values[field.id]);
            return {
              project: { id: p.id },
              fieldValueByName: option ? { name: option.name } : null,
            };
          }),
      },
    };
  }
}

/** GraphQL names a bot by its slug, without REST's `[bot]`. */
function bare(login: string): string {
  return login.replace(/\[bot\]$/, "");
}
