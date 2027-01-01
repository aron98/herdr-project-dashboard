/** A linked project against the fake GitHub, for the two-way tests (§14). */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type GlobalConfig,
  type InboxItem,
  type Run,
  type SyncRecord,
  splitHiddenLine,
  type Ticket,
  type TicketBase,
} from "@herdr-board/core";
import { appKeyPair, FakeGitHub, type FakeIssue } from "../../../test/fake-github/github.ts";
import type { FakeComment, IssueEdit, IssueSeed } from "../../../test/fake-github/issues.ts";
import { DEFAULT_FEED_OPTIONS } from "../api/events.ts";
import type { Router } from "../api/router.ts";
import { acceptanceIn } from "../api/run-answer.ts";
import { type ApiContext, apiRouter, createHandler } from "../api/server.ts";
import { GitHubAppService } from "../forge/github/credentials.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { SyncService, type SyncServiceOptions, type SyncStatus } from "./service.ts";

const TOKEN = "test-token-0123456789";
export const RUN_TOKEN = "run-token-0123456789";
const keys = appKeyPair();
const AT = "2026-12-16T09:00:00Z";
/** The login in `[sync] people`, and one that isn't. */
export const PERSON = "octo";
export const OUTSIDER = "eve";
export const APP = "board-app[bot]";

export type Tickets = Record<string, [Record<string, unknown>, string?]>;

type Tamper = ((answer: Response) => Response | Promise<Response>) | undefined;

export class SyncHarness {
  clock = new Date("2026-12-16T10:00:00Z");
  store!: Store;
  sync!: SyncService;
  app!: GitHubAppService;
  readonly github: FakeGitHub;
  repo = "octo/dash";
  /** Answers a request in GitHub's place, for its failures; `op` is GraphQL's operation. */
  intercept: ((method: string, path: string, op?: string) => Response | undefined) | undefined;
  /** Changes GitHub's answer to a request it has acted on, or loses it by throwing. */
  answered: ((method: string, path: string, op: string | undefined) => Tamper) | undefined;
  /** Runs around a request: `act` lets GitHub act on it and gives its answer. */
  around:
    | ((
        request: { method: string; path: string; op: string | undefined },
        act: () => Promise<Response>,
      ) => Promise<Response>)
    | undefined;
  /** Requests GitHub acts on, but whose answer never comes. */
  loseAnswer: ((method: string, path: string) => boolean) | undefined;
  /** The machine's settings, and what else the API gets; set before {@link setUp}. */
  global: GlobalConfig | undefined;
  api: Partial<ApiContext> = {};
  router!: Router;
  /** What comes instead of a lost answer: nothing, a 502, or a success that can't be read. */
  lostAs: "lost" | "502" | "unreadable" = "lost";
  private handle!: ReturnType<typeof createHandler>;

  private constructor(readonly dir: string) {
    this.github = new FakeGitHub({
      appId: 42,
      publicKey: keys.publicKey,
      now: () => this.clock,
    });
    this.github.repo("octo/dash");
    this.github.install({
      id: 7,
      account: "octo",
      permissions: { issues: "write", metadata: "read", organization_projects: "write" },
    });
  }

  static async create(): Promise<SyncHarness> {
    const harness = new SyncHarness(await tempDir());
    await writeFile(join(harness.dir, "github-app.pem"), keys.privateKey, { mode: 0o600 });
    return harness;
  }

  async close(): Promise<void> {
    await this.sync?.stop();
    await this.store?.close();
    await removeDir(this.dir);
  }

  ticketPath(key: string): string {
    return join(this.dir, "data/projects/dash/tickets", `${key}.md`);
  }

  async writeTicketFile(key: string, fields: Record<string, unknown>, body = ""): Promise<void> {
    const lines = Object.entries({ key, ...fields, created: AT, updated: AT }).map(
      ([k, v]) => `${k}: ${JSON.stringify(v)}`,
    );
    await writeFile(this.ticketPath(key), `---\n${lines.join("\n")}\n---\n${body}`);
  }

  /** A project with these tickets, and the engine's services over it. */
  async setUp(tickets: Tickets = {}, options: Partial<SyncServiceOptions> = {}): Promise<void> {
    const project = join(this.dir, "data/projects/dash");
    await mkdir(join(project, "tickets"), { recursive: true });
    await writeFile(
      join(project, "project.toml"),
      `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@github.com:${this.repo}.git"\n`,
    );
    for (const [key, [fields, body]] of Object.entries(tickets)) {
      await this.writeTicketFile(key, fields, body ?? "");
    }
    await this.open(options);
  }

  /** Opens the data folder, as an engine start does. */
  async open(options: Partial<SyncServiceOptions> = {}): Promise<void> {
    this.store = await Store.open({
      dataDir: join(this.dir, "data"),
      watch: false,
      ...(this.global ? { global: this.global } : {}),
    });
    this.app = new GitHubAppService({
      config: () => ({ app_id: 42, private_key_file: join(this.dir, "github-app.pem") }),
      home: this.dir,
      apiUrl: this.github.url,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const { pathname } = new URL(request.url);
        const op =
          pathname === "/graphql"
            ? /(?:query|mutation) (\w+)/.exec(await request.clone().text())?.[1]
            : undefined;
        if (this.around) {
          const asked = { method: request.method, path: pathname, op };
          return this.around(asked, () => this.github.fetch(request));
        }
        const answer = this.intercept?.(request.method, pathname, op);
        if (answer) return answer;
        const tamper = this.answered?.(request.method, pathname, op);
        if (tamper) return tamper(await this.github.fetch(request));
        const lost = this.loseAnswer?.(request.method, new URL(request.url).pathname);
        const real = await this.github.fetch(request);
        if (lost && this.lostAs === "502") return Response.json({}, { status: 502 });
        if (lost && this.lostAs === "unreadable") return new Response('{"id": 1', { status: 201 });
        if (lost) throw new Error("the connection broke");
        return real;
      }) as typeof fetch,
      now: () => this.clock,
    });
    this.sync = new SyncService({
      store: this.store,
      github: this.app,
      now: () => this.clock,
      createIntervalMs: 0,
      retryFirstMs: 60_000,
      ...options,
    });
    this.router = apiRouter({
      store: this.store,
      startedAt: new Date(),
      feed: DEFAULT_FEED_OPTIONS,
      github: this.app,
      sync: this.sync,
      now: () => this.clock,
      ...this.api,
    });
    this.handle = createHandler(
      this.router,
      TOKEN,
      () => {},
      (token) => (token === RUN_TOKEN ? this.run : undefined),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      acceptanceIn(this.store),
      (key) => this.store.projectOfKey(key)?.slug,
    );
  }

  /** Stops and opens again: what was only in memory is gone. */
  async restart(options: Partial<SyncServiceOptions> = {}): Promise<void> {
    await this.sync.stop();
    await this.store.close();
    await this.open(options);
    await this.sync.start();
    await this.sync.pass("dash");
  }

  /** The run whose token `RUN_TOKEN` is. */
  run: Run | undefined;

  async call(
    method: string,
    path: string,
    body?: unknown,
    token: string = TOKEN,
  ): Promise<Response> {
    return this.handle(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  }

  /** A call that must succeed. */
  async ok<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.call(method, path, body);
    const answer = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(answer)}`);
    return answer as T;
  }

  /** A call that must be refused: its status and code. */
  async refused(method: string, path: string, body?: unknown): Promise<[number, string]> {
    const response = await this.call(method, path, body);
    const answer = (await response.json()) as { error?: { code: string } };
    return [response.status, answer.error?.code ?? "ok"];
  }

  async status(): Promise<SyncStatus> {
    return (await this.ok<{ sync: SyncStatus }>("GET", "/v1/projects/dash/sync")).sync;
  }

  /** Links the project and waits for the first import and export; then a first pass. */
  async link(body: Record<string, unknown> = {}): Promise<void> {
    await this.ok("POST", "/v1/projects/dash/sync/link", {
      people: [PERSON],
      confirm: ["sync.people", "sync.repo"],
      ...body,
    });
    await this.linked();
    await this.pass();
  }

  /** Waits until the link is over; its failure fails the test. */
  async linked(): Promise<void> {
    for (let i = 0; i < 1000; i++) {
      const s = await this.status();
      if (s.state === "failing") throw new Error(s.error);
      if (s.state !== "linking") break;
      await Bun.sleep(2);
    }
  }

  tick(seconds = 90): void {
    this.clock = new Date(this.clock.getTime() + seconds * 1000);
  }

  /** Time goes on, then a pass that polls; its failure fails the test. */
  async pass(): Promise<void> {
    this.tick();
    await this.sync.pass("dash", { poll: true });
    const s = await this.status();
    if (s.state === "failing") throw new Error(s.error);
  }

  ticket(key: string): Ticket {
    const ticket = this.store.ticket("dash", key);
    if (!ticket) throw new Error(`no ticket ${key}`);
    return ticket;
  }

  issue(key: string): FakeIssue {
    const found = this.issues().find((i) => !i.gone && splitHiddenLine(i.body).key === key);
    if (!found) throw new Error(`no issue of ${key}`);
    return found;
  }

  issues(): FakeIssue[] {
    return this.github.knownRepo(this.repo).issues;
  }

  comments(): FakeComment[] {
    const { fullName } = this.github.knownRepo(this.repo);
    return this.github.issues.repos.find((r) => r.fullName === fullName)?.comments ?? [];
  }

  /** The ticket of an issue, by its `external`. */
  ticketOf(number: number): Ticket | undefined {
    return this.store.tickets("dash").find((t) => t.external?.number === number);
  }

  /** `login` changes a ticket's issue on GitHub, a while after the last pass. */
  edit(key: string, change: IssueEdit, login: string | null = PERSON): void {
    this.tick(5);
    const { number } = this.issue(key);
    this.github.issues.edit(this.github.knownRepo(this.repo), number, login, change);
  }

  /**
   * `login` changes an issue in this very second: no time goes on, so GitHub
   * gives the change the same `updated_at` as anything else done now.
   */
  editNow(number: number, change: IssueEdit, login: string | null = PERSON): void {
    this.github.issues.edit(this.github.knownRepo(this.repo), number, login, change);
  }

  /**
   * Does `act` once, right before GitHub acts on the first request that
   * `matches`. Answers whether it happened.
   */
  before(matches: (method: string, path: string) => boolean, act: () => void): () => boolean {
    let done = false;
    this.intercept = (method, path) => {
      if (!done && matches(method, path)) {
        done = true;
        act();
      }
      return undefined;
    };
    return () => done;
  }

  /** Someone opens an issue. */
  opened(seed: IssueSeed): FakeIssue {
    this.tick(5);
    return this.github.issue(this.repo, seed);
  }

  comment(key: string, author: string, body: string): FakeComment {
    this.tick(5);
    const repo = this.github.knownRepo(this.repo);
    return this.github.issues.comment(repo, this.issue(key).number, author, body);
  }

  /** The person changes a ticket on the board. */
  async patch(key: string, fields: Record<string, unknown>): Promise<void> {
    this.tick(5);
    await this.ok("PATCH", `/v1/tickets/${key}`, fields);
  }

  async move(key: string, to: string): Promise<void> {
    this.tick(5);
    await this.ok("POST", `/v1/tickets/${key}/transition`, { to });
  }

  async record(): Promise<SyncRecord> {
    return JSON.parse(await readFile(join(this.dir, "data/runtime/sync/dash.json"), "utf8"));
  }

  async base(key: string): Promise<TicketBase> {
    const base = (await this.record()).tickets[key];
    if (!base) throw new Error(`no base of ${key}`);
    return base;
  }

  inbox(kind: string): InboxItem[] {
    return inboxItems(this.store, this.clock).filter((i) => i.kind === kind);
  }

  /** The requests that changed something on GitHub since `from`. */
  writes(from = 0): string[] {
    return this.github.requests
      .slice(from)
      .filter(
        (r) =>
          (r.method !== "GET" && r.path.startsWith("/repos/")) ||
          (r.path === "/graphql" && JSON.stringify(r.body).includes("mutation")),
      )
      .map((r) => `${r.method} ${r.path}`);
  }

  /** Whether a pass now finds nothing to do on either side. */
  async settled(): Promise<{ writes: string[]; tickets: string }> {
    const from = this.github.requests.length;
    await this.pass();
    return { writes: this.writes(from), tickets: JSON.stringify(this.store.tickets("dash")) };
  }
}
