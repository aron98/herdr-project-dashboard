/**
 * A fake Bitbucket Data Center (spec §8.6): the parts of its REST API the
 * board's Bitbucket adapter uses, for one repository, on a local HTTP server,
 * so tests run the very `curl` the engine runs on a node. See `README.md`.
 */

export interface FakeComment {
  id: number;
  text: string;
  anchor?: Record<string, unknown>;
  /** Who wrote it, by login name; the token's account when left out. */
  author?: string;
}

export interface FakeBuild {
  key: string;
  name?: string;
  parent?: string;
  state: "SUCCESSFUL" | "FAILED" | "INPROGRESS" | "CANCELLED" | "UNKNOWN";
  url?: string;
  description?: string;
}

export interface FakeBitbucketPull {
  id: number;
  version: number;
  state: "OPEN" | "MERGED" | "DECLINED";
  draft: boolean;
  title: string;
  description: string;
  from: string;
  to: string;
  /** The head as it was when the pull request ended; the branch's while it is open. */
  endedAt?: string;
  closedDate?: number;
  /** Who opened it, by login name. */
  author: string;
  reviewers: { user: { name: string } }[];
  comments: FakeComment[];
  /** The strategy it was merged with. */
  strategy?: string;
}

export interface FakeBitbucketOptions {
  token: string;
  /** The repository's project key and slug. */
  project: string;
  slug: string;
  now: () => Date;
  /** A branch's head commit, or `undefined` without the branch. */
  headOf: (branch: string) => string | undefined;
  /** The new side of the pull request's diff: file to line to its type. */
  diffOf?: (pull: FakeBitbucketPull) => Record<string, Record<number, "ADDED" | "CONTEXT">>;
  /** Does the merge in the repository. */
  onMerge?: (pull: FakeBitbucketPull) => void;
}

export interface SeenRequest {
  method: string;
  path: string;
  body: unknown;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json;charset=UTF-8", ...headers },
  });

/** The login name of the token's account, and as Bitbucket's `X-AUSERNAME` header has it. */
export const ACCOUNT = "board+dash";
const ACCOUNT_HEADER = "board%2Bdash";

/** An error as Bitbucket words it. */
export const refusal = (status: number, exception: string, message: string) =>
  json(status, {
    errors: [{ context: null, message, exceptionName: `com.atlassian.bitbucket.${exception}` }],
  });

export class FakeBitbucket {
  readonly pulls: FakeBitbucketPull[] = [];
  readonly requests: SeenRequest[] = [];
  /** Build statuses by commit. */
  readonly builds = new Map<string, FakeBuild[]>();
  /** Whether this version has draft pull requests (8.17 and newer). */
  drafts = true;
  /** What the merge checks say against any merge. */
  vetoes: string[] = [];
  conflicted = false;
  /** The head open pull requests are shown with, while Bitbucket hasn't taken in a push yet. */
  shownHead: string | undefined;
  outcome: "CLEAN" | "UNKNOWN" | undefined;
  minimumBuilds = 0;
  /** Whether answers name the token's account (`X-AUSERNAME`); something in between may drop it. */
  namesAccount = true;
  conditions: { buildParentKeys: string[]; refMatcher: { id: string; type: { id: string } } }[] =
    [];
  /** The merge strategies, by id: each flag as Atlassian documents it, and those the repository allows. */
  flags: Record<string, string> = {
    "no-ff": "--no-ff",
    squash: "--squash",
    "rebase-ff-only": "rebase + merge --ff-only",
  };
  strategies = ["squash", "no-ff", "rebase-ff-only"];
  defaultBranch = "main";
  pageSize = 100;
  /** Sees each request first; its answer, if any, is given instead of the fake's. */
  intercept: ((method: string, path: string, headers: Headers) => Response | undefined) | undefined;
  private removed = 0;
  private comments = 0;
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(private readonly options: FakeBitbucketOptions) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const answer = await this.answer(request);
        const known = request.headers.get("authorization") === `Bearer ${options.token}`;
        if (known && this.namesAccount) answer.headers.set("X-AUSERNAME", ACCOUNT_HEADER);
        return answer;
      },
    });
  }

  /** Its base URL, with a context path as many installations have. */
  get url(): string {
    return `http://127.0.0.1:${this.server.port}/bitbucket`;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  pull(id = 1): FakeBitbucketPull {
    const pull = this.pulls.find((p) => p.id === id);
    if (pull === undefined) throw new Error(`no pull request #${id}`);
    return pull;
  }

  /** Someone deletes a pull request by hand; its number isn't used again. */
  remove(id: number): void {
    this.pulls.splice(this.pulls.indexOf(this.pull(id)), 1);
    this.removed += 1;
  }

  /** Someone merges or declines a pull request by hand. */
  end(id: number, state: "MERGED" | "DECLINED"): void {
    const pull = this.pull(id);
    const head = this.headOf(pull);
    if (state === "MERGED") this.options.onMerge?.(pull);
    pull.endedAt = head;
    pull.state = state;
    pull.closedDate = this.options.now().getTime();
    pull.version += 1;
  }

  /** How many requests wrote something. */
  writes(): SeenRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  private headOf(pull: FakeBitbucketPull): string {
    return pull.endedAt ?? this.shownHead ?? this.options.headOf(pull.from) ?? "0".repeat(40);
  }

  private view(pull: FakeBitbucketPull) {
    const repository = { slug: this.options.slug, project: { key: this.options.project } };
    const ref = (branch: string, latestCommit: string) => ({
      id: `refs/heads/${branch}`,
      displayId: branch,
      latestCommit,
      repository,
    });
    return {
      id: pull.id,
      version: pull.version,
      title: pull.title,
      description: pull.description,
      state: pull.state,
      open: pull.state === "OPEN",
      closed: pull.state !== "OPEN",
      ...(this.drafts ? { draft: pull.draft } : {}),
      ...(pull.closedDate !== undefined ? { closedDate: pull.closedDate } : {}),
      fromRef: ref(pull.from, this.headOf(pull)),
      toRef: ref(pull.to, this.options.headOf(pull.to) ?? ""),
      author: { user: { name: pull.author }, role: "AUTHOR" },
      reviewers: pull.reviewers,
      links: {
        self: [
          {
            href: `https://bitbucket.example.com/projects/${this.options.project}/repos/${this.options.slug}/pull-requests/${pull.id}`,
          },
        ],
      },
    };
  }

  private page(url: URL, values: unknown[]): Response {
    const start = Number(url.searchParams.get("start") ?? 0);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 25), this.pageSize);
    const end = start + limit;
    const last = end >= values.length;
    return json(200, {
      values: values.slice(start, end),
      size: Math.min(limit, values.length - start),
      isLastPage: last,
      start,
      limit,
      nextPageStart: last ? null : end,
    });
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = `${url.pathname}${url.search}`.replace(/^\/bitbucket/, "");
    const { method } = request;
    const text = await request.text();
    const body = text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>);
    this.requests.push({ method, path, body });
    const instead = this.intercept?.(method, path, request.headers);
    if (instead !== undefined) return instead;
    if (request.headers.get("authorization") !== `Bearer ${this.options.token}`) {
      return refusal(
        401,
        "AuthorisationException",
        "You are not permitted to access this resource",
      );
    }
    if (method !== "GET" && !request.headers.get("content-type")?.startsWith("application/json")) {
      return new Response("XSRF check failed", { status: 403 });
    }
    const [plain = ""] = path.split("?");
    const { project, slug } = this.options;
    const builds = /^\/rest\/build-status\/latest\/commits\/([0-9a-f]+)$/.exec(plain);
    if (builds) return this.page(url, this.builds.get(builds[1] as string) ?? []);
    const named =
      /^\/rest\/(api|required-builds)\/latest\/projects\/([^/]+)\/repos\/([^/]+)(\/.*)$/i;
    const at = named.exec(plain);
    if (!at) return new Response("<html>Not found</html>", { status: 404 });
    if (
      at[2]?.toLowerCase() !== project.toLowerCase() ||
      at[3]?.toLowerCase() !== slug.toLowerCase()
    ) {
      return refusal(404, "repository.NoSuchRepositoryException", "Repository does not exist.");
    }
    const rest = at[4] as string;
    if (at[1] === "required-builds" && rest === "/conditions") {
      return this.page(url, this.conditions);
    }
    if (rest === "/default-branch") {
      return json(200, { id: `refs/heads/${this.defaultBranch}`, displayId: this.defaultBranch });
    }
    if (rest === "/settings/pull-requests") {
      const minimum = { enabled: this.minimumBuilds > 0, count: String(this.minimumBuilds || 1) };
      return json(200, {
        mergeConfig: {
          strategies: Object.entries(this.flags).map(([id, flag]) => ({
            id,
            flag,
            enabled: this.strategies.includes(id),
          })),
        },
        requiredSuccessfulBuilds: this.minimumBuilds,
        "com.atlassian.bitbucket.server.bitbucket-build.requiredBuildsMergeCheck": minimum,
      });
    }
    if (rest === "/pull-requests") {
      return method === "POST" ? this.open(body ?? {}) : this.list(url);
    }
    const one = /^\/pull-requests\/(\d+)(\/[a-z]+)?$/.exec(rest);
    if (!one) return new Response("<html>Not found</html>", { status: 404 });
    const pull = this.pulls.find((p) => p.id === Number(one[1]));
    if (pull === undefined) {
      return refusal(404, "pull.NoSuchPullRequestException", "Pull request does not exist.");
    }
    return this.onPull(method, one[2] ?? "", pull, url, body ?? {});
  }

  private list(url: URL): Response {
    const at = url.searchParams.get("at");
    const state = url.searchParams.get("state") ?? "OPEN";
    const found = this.pulls
      .filter((p) => `refs/heads/${p.from}` === at)
      .filter((p) => state === "ALL" || p.state === state)
      .toReversed();
    return this.page(
      url,
      found.map((p) => this.view(p)),
    );
  }

  private open(body: Record<string, unknown>): Response {
    const branch = (ref: unknown) =>
      String((ref as { id?: string } | undefined)?.id).replace("refs/heads/", "");
    const from = branch(body.fromRef);
    const to = branch(body.toRef);
    if (this.options.headOf(from) === undefined) {
      return refusal(404, "commit.NoSuchCommitException", `Branch ${from} does not exist.`);
    }
    if (this.pulls.some((p) => p.from === from && p.to === to && p.state === "OPEN")) {
      return refusal(
        409,
        "pull.DuplicatePullRequestException",
        "Only one pull request may be open for a given source and target branch",
      );
    }
    const pull: FakeBitbucketPull = {
      id: this.pulls.length + this.removed + 1,
      version: 0,
      state: "OPEN",
      draft: this.drafts && body.draft === true,
      title: String(body.title),
      description: String(body.description ?? ""),
      from,
      to,
      author: ACCOUNT,
      reviewers: [],
      comments: [],
    };
    this.pulls.push(pull);
    return json(201, this.view(pull));
  }

  private onPull(
    method: string,
    action: string,
    pull: FakeBitbucketPull,
    url: URL,
    body: Record<string, unknown>,
  ): Response {
    const outdated = () =>
      Number(url.searchParams.get("version") ?? body.version) === pull.version
        ? undefined
        : refusal(
            409,
            "pull.PullRequestOutOfDateException",
            "You are attempting to modify a pull request based on out-of-date information.",
          );
    const illegal = (message: string) =>
      refusal(409, "pull.IllegalPullRequestStateException", message);
    switch (`${method} ${action}`) {
      case "GET ":
        return json(200, this.view(pull));
      case "PUT ": {
        const refused = outdated();
        if (refused) return refused;
        pull.title = String(body.title);
        pull.description = String(body.description ?? "");
        pull.reviewers = (body.reviewers ?? []) as FakeBitbucketPull["reviewers"];
        if (this.drafts && typeof body.draft === "boolean") pull.draft = body.draft;
        pull.version += 1;
        return json(200, this.view(pull));
      }
      case "POST /decline": {
        if (pull.state !== "OPEN") return illegal("This pull request isn't open.");
        const refused = outdated();
        if (refused) return refused;
        this.end(pull.id, "DECLINED");
        return json(200, this.view(pull));
      }
      case "POST /reopen": {
        if (pull.state !== "DECLINED") return illegal("This pull request isn't declined.");
        const refused = outdated();
        if (refused) return refused;
        if (this.options.headOf(pull.from) === undefined) {
          return illegal("The source branch no longer exists.");
        }
        pull.state = "OPEN";
        pull.version += 1;
        delete pull.endedAt;
        delete pull.closedDate;
        return json(200, this.view(pull));
      }
      case "GET /merge":
        if (pull.state !== "OPEN") return illegal("This pull request isn't open.");
        return json(200, {
          canMerge: !this.conflicted && this.vetoes.length === 0,
          conflicted: this.conflicted,
          outcome: this.outcome ?? (this.conflicted ? "CONFLICTED" : "CLEAN"),
          vetoes: this.vetoes.map((summaryMessage) => ({
            summaryMessage,
            detailedMessage: `${summaryMessage}, in more words`,
          })),
        });
      case "POST /merge": {
        if (pull.state !== "OPEN") return illegal("This pull request isn't open.");
        const refused = outdated();
        if (refused) return refused;
        if (this.conflicted || this.vetoes.length > 0) {
          return refusal(
            409,
            "pull.PullRequestMergeVetoedException",
            this.vetoes[0] ?? "The pull request has conflicts.",
          );
        }
        if (!this.strategies.includes(String(body.strategyId))) {
          return refusal(
            409,
            "ArgumentValidationException",
            `The merge strategy ${body.strategyId} is not enabled`,
          );
        }
        pull.strategy = String(body.strategyId);
        this.end(pull.id, "MERGED");
        return json(200, this.view(pull));
      }
      case "GET /activities":
        return this.page(url, [
          ...pull.comments.toReversed().map((c) => ({
            id: 1000 + c.id,
            action: "COMMENTED",
            commentAction: "ADDED",
            user: { name: c.author ?? ACCOUNT },
            comment: { id: c.id, text: c.text, author: { name: c.author ?? ACCOUNT } },
            ...(c.anchor ? { commentAnchor: c.anchor } : {}),
          })),
          { id: 1, action: "OPENED" },
        ]);
      case "GET /diff":
        return json(200, { diffs: this.diffs(pull), truncated: false });
      case "POST /comments": {
        const anchor = body.anchor as Record<string, unknown> | undefined;
        if (anchor !== undefined) {
          const file = this.options.diffOf?.(pull)[String(anchor.path)];
          if (file?.[Number(anchor.line)] !== anchor.lineType) {
            return refusal(400, "comment.InvalidCommentAnchorException", "The anchor isn't valid.");
          }
        }
        this.comments += 1;
        const comment = {
          id: this.comments,
          text: String(body.text),
          ...(anchor ? { anchor } : {}),
        };
        pull.comments.push(comment);
        return json(201, { id: comment.id, version: 0, text: comment.text });
      }
      default:
        return new Response("<html>Not found</html>", { status: 404 });
    }
  }

  private diffs(pull: FakeBitbucketPull): unknown[] {
    return Object.entries(this.options.diffOf?.(pull) ?? {}).map(([path, lines]) => ({
      source: null,
      destination: { toString: path, name: path },
      hunks: [
        {
          segments: Object.entries(lines).map(([line, type]) => ({
            type,
            lines: [{ source: 0, destination: Number(line), line: "text" }],
          })),
        },
      ],
    }));
  }
}
