/**
 * The issue sync (§14): linking a project to a GitHub repository's issues,
 * unlinking it, its status, and when a linked project's passes run (§14.6):
 * a poll every `[github] poll_interval`, and one within seconds of a change
 * on the board. A link runs in the background (202) and
 * keeps going after a restart until its first import and export are done
 * (§14.6); a failed step is tried again after a minute, then after twice as
 * long each time, up to six hours.
 */
import {
  type BaseField,
  commentEntries,
  DEFAULT_PRIORITY,
  discoveryState,
  durationMs,
  entriesToPost,
  GITHUB_ORG_PROJECT,
  type InboxTicketSync,
  type MissingIssue,
  mirroredBody,
  type Project,
  type ProjectConfig,
  type RefusedMatch,
  readPriority,
  readRisk,
  readType,
  SYNC_DEFAULTS,
  SYNC_IMPORTS,
  type SyncConfig,
  SyncConfigSchema,
  type SyncImport,
  type SyncRecord,
  seeEntries,
  stateOptionName,
  type Ticket,
  type TicketBase,
  writerOf,
} from "@herdr-board/core";
import { ApiError, badRequest } from "../api/errors.ts";
import { type MoveContext, personMove } from "../api/move.ts";
import {
  describePermission,
  GitHubError,
  grants,
  ISSUES_PERMISSION,
  PROJECTS_PERMISSION,
} from "../forge/github/app.ts";
import type { GitHubAppService } from "../forge/github/credentials.ts";
import { GitHubIssues, IssueChanged, type OrgProject, stateField } from "../forge/github/issues.ts";
import { LOW_BUDGET, WritePacer } from "../forge/github/limits.ts";
import { repoName } from "../forge/github/remote.ts";
import {
  DEFAULT_POLL_INTERVAL_MS,
  type ForgeWait,
  POLL_FAILING_MS,
} from "../forge/pull-requests.ts";
import type { Store } from "../store/store.ts";
import {
  heldFromExport,
  LinkCancelled,
  type LinkProgress,
  type LinkSettings,
  type LinkTarget,
  type LinkWould,
  planLink,
  runLink,
  wouldOf,
} from "./link.ts";
import {
  defaultRepo,
  type FullSyncConfig,
  fullSync,
  issueUrl,
  linkedNumber,
  withDefaults,
} from "./linked.ts";
import { dropSyncFailed, raiseSyncNotice } from "./notices.ts";
import { PassMemory, type PassRequest, SyncPass, SyncWaits } from "./pass.ts";
import { InvalidSyncRecordError, SyncRecords } from "./records.ts";
import type { Choice, ConflictField } from "./ticket-sync.ts";

/** The first wait before a failed step is tried again, and the longest (§14.6, §8.5). */
export const RETRY_FIRST_MS = 60_000;
export const RETRY_MAX_MS = 6 * 3_600_000;
/** A change on the board waits this long for more of its burst, then goes out (§14.6). */
export const SETTLE_MS = 5000;
/** How often every linked issue is looked up, to find those that are gone (§14.5). */
export const SWEEP_INTERVAL_MS = 3_600_000;
/** How long the App's access and the repository's settings are taken as checked. */
const REACH_MS = 10 * 60_000;
/** What a poll is taken to cost when a low budget is spread until its reset (§8.5). */
const POLL_COST = 20;

export type SyncState = "off" | "linking" | "idle" | "syncing" | "waiting" | "failing";

/** `GET /v1/projects/:slug/sync` (§13.3). */
export interface SyncStatus {
  linked: boolean;
  /** `[sync]` with its defaults filled in; `null` when not linked. */
  settings: FullSyncConfig | null;
  state: SyncState;
  /** Why it fails, while `failing`. */
  error?: string;
  /** When a failed step is tried again, or until when the rate limit makes it wait. */
  retry_at?: string;
  /** The link's progress while linking, and once done. */
  progress: LinkProgress | null;
  last_poll: string | null;
  next_poll: string | null;
  /** Linked tickets. */
  tickets: number;
  /** Fields waiting as conflicts (§14.5). */
  conflicts: number;
  /** Tickets waiting on an invalid file (§14.5). */
  invalid: number;
  /** Issues matched to no ticket because they carry one ticket's hidden line (§14.3). */
  refused: RefusedMatch[];
  /** Tickets whose `external` names an issue the repository doesn't list (§14.6). */
  missing: MissingIssue[];
  /** Under `status = "project"`: the points a poll of the project's items cost (§14.6). */
  project_cost?: number;
}

/** A linked ticket's `sync` in `GET /v1/tickets/:key` (§13.3). */
export interface TicketSync {
  issue: { number: number; url: string } | null;
  last_synced: string | null;
  conflicts: { field: string; board: unknown; github: unknown }[];
  outside: string[];
  github_only: { relation: string; issue: number }[];
  left: { field: string; github: unknown }[];
  /** Relationships waiting for the other ticket's issue (§14.5). */
  pending: string[];
  /** It waits to be accepted before it is exported (§14.5). */
  held: boolean;
  /** Its `## Comments` entries that stay on the board: a run's, or older than the link (§14.4). */
  local_comments: number;
}

/** The body of `POST /v1/projects/:slug/sync/link` (§13.3). */
export interface LinkRequest {
  settings: SyncConfig;
  import: SyncImport;
  into?: string;
  dryRun: boolean;
  /** The elevated settings confirmed (§12.5): `sync.repo` (a public one), `sync.people`. */
  confirm: string[];
}

export interface SyncServiceOptions {
  store: Store;
  github: GitHubAppService;
  now?: () => Date;
  /** Between writes (§14.6); 1 s by default. Tests set 0. */
  createIntervalMs?: number;
  /** The most issues and comments made in an hour (§14.6). */
  createsPerHour?: number;
  /** How long a change on the board waits for more; tests shorten it. */
  settleMs?: number;
  /**
   * Runs a planned pass in `ms`; answers how to call that off. `setTimeout`
   * by default: tests run the passes themselves, whatever the machine's speed.
   */
  schedule?: (run: () => void, ms: number) => () => void;
  /** For the moves GitHub's states make (§14.3): into a state that integrates, say. */
  moves?: Omit<MoveContext, "store" | "github">;
  /** The first wait before a failed step is tried again; tests shorten it. */
  retryFirstMs?: number;
  /** Told what a move from GitHub warns of, such as a local base that didn't follow a push (§8.5). */
  onWarning?: (message: string) => void;
}

interface Job {
  state: SyncState;
  progress: LinkProgress | null;
  error?: string;
  retryAt?: Date;
  failures: number;
  running?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  /** The passes, one at a time. */
  passes: Promise<void>;
  memory: PassMemory;
  /** When the next pass is planned. */
  passAt?: number;
  /** Calls off the planned pass. */
  passTimer?: () => void;
  lastPoll?: Date;
  /** When the next pass polls; now, after a start or a failure. */
  nextPoll?: Date;
  failingSince?: Date;
  /** Tickets asked to be exported again (`board sync now --export`). */
  exports: string[];
  reach?: { key: string; at: number; reached: Reached };
}

/** The repository, as the App reaches it. */
interface Reached {
  issues: GitHubIssues;
  target: LinkTarget;
  owner: string;
  ownerType: "User" | "Organization";
  isPrivate: boolean;
}

export class SyncService {
  readonly records: SyncRecords;
  private readonly jobs = new Map<string, Job>();
  /** Records as last read or written, by slug. */
  private readonly cache = new Map<string, SyncRecord>();
  private readonly now: () => Date;
  private stopped = false;
  /** Projects being linked or unlinked through the API: their own writes aren't reconciled. */
  private readonly busy = new Set<string>();
  /** Reconciles waiting or running, by slug, one at a time. */
  private readonly reconciling = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | undefined;
  /** Whether passes run by themselves: from {@link start} on. */
  private scheduling = false;
  /** One pace for every project: GitHub counts the App's writes together (§14.6). */
  private readonly pacer: WritePacer;

  constructor(private readonly options: SyncServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.records = new SyncRecords(options.store.dataDir, options.store.folder.runtime);
    this.pacer = new WritePacer({
      intervalMs: options.createIntervalMs ?? 1000,
      now: this.now,
      ...(options.createsPerHour !== undefined ? { createsPerHour: options.createsPerHour } : {}),
    });
    options.store.ticketSync = (slug, key) => this.inboxSync(slug, key);
    options.store.onTicketWritten = ({ project, previous, ticket, author }) => {
      const record = this.cache.get(project);
      if (!record) return;
      record.entries ??= {};
      const known = record.entries[ticket.key];
      const seen = known ?? seeEntries([], previous?.body ?? "", "system");
      const next = seeEntries(seen, ticket.body, writerOf(author), previous?.body ?? "");
      if (next === known) return;
      record.entries[ticket.key] = [...next];
      // Saved at once: who wrote an entry can't be told from the file (§14.4).
      this.records.write(project, record).catch(() => {});
    };
  }

  /**
   * Goes on with links that aren't done (an engine restart, §14.6), and from
   * then on links or unlinks a project whose `[sync]` is added or removed
   * by a settings `PATCH` or a hand edit (§12.5).
   */
  async start(): Promise<void> {
    this.stopped = false;
    for (const job of this.jobs.values()) {
      if (!job.cancelled) continue;
      // Stopped before, as for a switch that was undone (§4.6): on as after a restart.
      job.cancelled = false;
      job.memory = new PassMemory();
      delete job.timer;
      delete job.passTimer;
      delete job.passAt;
      delete job.nextPoll;
    }
    // Entries noted while it was stopped are in the records before they are read.
    await this.records.settled();
    this.unsubscribe ??= this.options.store.changes.subscribe((change) => {
      if (change.kind === "project" && "project" in change) {
        const slug = String(change.project);
        this.reconcile(slug);
        // A link that waits on another project (its repository taken) may go on now.
        for (const p of this.options.store.projects()) {
          if (p.slug !== slug && p.sync && !this.cache.has(p.slug)) {
            const job = this.jobs.get(p.slug);
            if (job?.state === "failing" && !job.running) this.reconcile(p.slug);
          }
        }
      } else if (change.kind === "ticket" && "project" in change) {
        this.plan(String(change.project), this.options.settleMs ?? SETTLE_MS);
      }
    });
    this.scheduling = true;
    for (const project of this.options.store.projects()) {
      if (!project.sync) continue;
      try {
        const record = await this.records.read(project.slug);
        if (record) {
          this.cache.set(project.slug, record);
          this.seeEdits(project.slug, record);
        }
        if (record?.link.done) this.plan(project.slug, 0);
        if (record && !record.link.done) this.launch(project.slug);
        // [sync] added by hand while the engine was stopped.
        if (!record) this.reconcile(project.slug);
      } catch (error) {
        if (!(error instanceof InvalidSyncRecordError)) throw error;
        this.jobFor(project.slug).state = "failing";
        this.jobFor(project.slug).error = error.message;
        await this.raiseFailed(project.slug, error.message);
        this.lookAgain(project.slug);
      }
    }
  }

  /** An invalid record waits for the person (§14.5): it is read again until they fixed it. */
  private lookAgain(slug: string): void {
    const job = this.jobFor(slug);
    if (this.stopped || job.cancelled || job.timer) return;
    job.timer = setTimeout(() => {
      delete job.timer;
      this.reconcile(slug);
    }, this.options.retryFirstMs ?? RETRY_FIRST_MS);
  }

  /** Entries added by hand while the engine was stopped are the person's (§14.4, `manual`). */
  private seeEdits(slug: string, record: SyncRecord): void {
    for (const [key, seen] of Object.entries(record.entries ?? {})) {
      const ticket = this.options.store.ticket(slug, key);
      if (!ticket || !record.entries) continue;
      record.entries[key] = [...seeEntries(seen, ticket.body, "person")];
    }
  }

  /**
   * Stops its own work; {@link start} goes on with it. Who writes a ticket's
   * comments is still noted: runs are followed during a switch (§4.6), and
   * their entries mustn't pass for the person's (§14.4).
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.scheduling = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await Promise.all(this.reconciling.values());
    for (const job of this.jobs.values()) {
      job.cancelled = true;
      if (job.timer) clearTimeout(job.timer);
      job.passTimer?.();
    }
    await Promise.all(
      [...this.jobs.values()].flatMap((j) => [j.running?.catch(() => {}), j.passes]),
    );
    await this.records.settled();
  }

  /** Repositories whose sync waits for the rate limit or has failed for 10 minutes (§14.6). */
  forgeProblems(): ForgeWait[] {
    const now = this.now().getTime();
    const problems: ForgeWait[] = [];
    for (const [slug, job] of this.jobs) {
      const repo = this.cache.get(slug)?.repo ?? slug;
      if (job.state === "waiting" && job.retryAt) {
        problems.push({
          forge: "github",
          message: `GitHub's rate limit: the issue sync of ${repo} waits until ${job.retryAt.toISOString()}`,
        });
      } else if (
        job.state === "failing" &&
        job.failingSince &&
        now - job.failingSince.getTime() >= POLL_FAILING_MS
      ) {
        problems.push({
          forge: "github",
          message: `the issue sync of ${repo} has failed since ${job.failingSince.toISOString()}: ${job.error ?? "unknown error"}`,
        });
      }
    }
    return problems;
  }

  /** Invalid sync records, for `/v1/health`. */
  problems() {
    return this.records.problems();
  }

  private jobFor(slug: string): Job {
    let job = this.jobs.get(slug);
    if (!job) {
      job = {
        state: "idle",
        progress: null,
        failures: 0,
        cancelled: false,
        passes: Promise.resolve(),
        memory: new PassMemory(),
        exports: [],
      };
      this.jobs.set(slug, job);
    }
    return job;
  }

  status(slug: string): SyncStatus {
    const project = this.projectOr404(slug);
    const record = this.cache.get(slug);
    const job = this.jobs.get(slug);
    const linked = project.sync !== undefined;
    const tickets = record ? Object.values(record.tickets) : [];
    const state = job?.state ?? "idle";
    // `[sync]` is written, and told on the feed, before the link's job starts.
    const starting = state === "idle" && record?.link.done !== true;
    return {
      linked,
      settings: linked ? fullSync(project) : null,
      state: !linked ? "off" : starting ? "linking" : state,
      ...(linked && job?.error ? { error: job.error } : {}),
      ...(linked && job?.retryAt ? { retry_at: job.retryAt.toISOString() } : {}),
      progress: linked ? (job?.progress ?? null) : null,
      last_poll: (linked && job?.lastPoll?.toISOString()) || null,
      next_poll: (linked && job?.nextPoll?.toISOString()) || null,
      tickets: tickets.length,
      conflicts: tickets.reduce((n, t) => n + t.conflicts.length, 0),
      invalid: job?.memory.invalid.size ?? 0,
      refused: record?.refused ?? [],
      missing: record?.missing ?? [],
      ...(linked && job?.memory.projectCost !== undefined
        ? { project_cost: job.memory.projectCost }
        : {}),
    };
  }

  /** What the inbox says of a linked ticket (§11): its waiting fields, and what was taken off it. */
  private inboxSync(slug: string, key: string): InboxTicketSync | undefined {
    const base = this.cache.get(slug)?.tickets[key];
    const ticket = this.options.store.ticket(slug, key);
    if (!base || !ticket) return undefined;
    if (base.conflicts.length === 0 && base.removed === undefined) return undefined;
    return {
      conflicts: conflictsOf(ticket, base),
      since: base.conflicts_since ?? base.synced_at,
      ...(base.removed !== undefined
        ? {
            triage: `opened on GitHub; the board took off what nobody in [sync] people set: ${base.removed.join(", ")}`,
          }
        : {}),
    };
  }

  /**
   * A ticket's sync in a linked project (§13.3); `undefined` when the
   * project isn't linked. `issue` is `null` for a ticket without one, such
   * as a discovered ticket `held` in triage.
   */
  ticketSync(slug: string, key: string): TicketSync | undefined {
    const project = this.options.store.project(slug);
    const ticket = this.options.store.ticket(slug, key);
    if (!project?.sync || !ticket) return undefined;
    const repo = fullSync(project).repo;
    const number = linkedNumber(ticket, repo);
    const base: TicketBase | undefined = this.cache.get(slug)?.tickets[key];
    const held = number === undefined && heldFromExport(ticket, project);
    const github = (base?.github ?? {}) as Record<string, unknown>;
    return {
      issue: number === undefined ? null : { number, url: issueUrl(repo, number) },
      last_synced: base?.synced_at ?? null,
      conflicts: base ? conflictsOf(ticket, base) : [],
      outside: base?.outside ?? [],
      github_only: (base?.github_only ?? []).map((g) => ({ relation: g.relation, issue: g.issue })),
      left: (base?.left ?? []).map((field) => ({ field, github: github[field] })),
      pending: base?.pending ?? [],
      held,
      local_comments:
        commentEntries(ticket.body).filter((e) => e.github === undefined).length -
        (project.sync.comments === false
          ? 0
          : entriesToPost(ticket.body, this.cache.get(slug)?.entries?.[key] ?? []).filter(
              ({ entry }) => entry.github === undefined,
            ).length),
    };
  }

  /**
   * Links a project (§14.1): checks the settings and GitHub's side, then
   * writes `[sync]` and starts the first import and export; with `dryRun`,
   * answers what it would do and changes nothing.
   */
  async link(
    slug: string,
    request: LinkRequest,
  ): Promise<{ sync: SyncStatus } | { would: LinkWould }> {
    this.busy.add(slug);
    try {
      return await this.linkNow(slug, request);
    } finally {
      this.busy.delete(slug);
    }
  }

  private async linkNow(
    slug: string,
    request: LinkRequest,
  ): Promise<{ sync: SyncStatus } | { would: LinkWould }> {
    const project = this.projectOr404(slug);
    if (project.sync) {
      throw new ApiError(
        409,
        "already_linked",
        `${slug} is already linked to ${fullSync(project).repo}: unlink it first`,
      );
    }
    const { repo, into, issues, target, isPrivate, people, written } = await this.checkLink(
      project,
      request.settings,
      request.into,
    );
    const sync = withDefaults(written, repo, people);
    const settings: LinkSettings = { sync, import: request.import, into };
    if (request.dryRun) {
      const plan = await planLink(this.options.store, project, issues, settings, target).catch(
        unavailable,
      );
      return { would: wouldOf(plan) };
    }

    // Elevated (§12.5): a public repository publishes the tickets, and
    // people may change them from GitHub.
    const elevated = [...(isPrivate ? [] : ["sync.repo"]), "sync.people"];
    const unconfirmed = elevated.filter((e) => !request.confirm.includes(e));
    if (unconfirmed.length > 0) {
      const why = [
        ...(isPrivate
          ? []
          : [
              `${repo} is public: its issues, and so the tickets' titles, bodies and comments, are public`,
            ]),
        `${people.join(", ")} may change tickets from GitHub, their text, risk and state included, as you would`,
      ];
      throw new ApiError(
        409,
        "confirmation_required",
        `confirm linking ${repo}: ${why.join("; ")}. Send ${unconfirmed.join(" and ")} in confirm`,
        { settings: unconfirmed, repo, people },
      );
    }
    await this.options.store.writeProjectSettings(
      slug,
      (current) => {
        if (current.sync) {
          throw new ApiError(409, "already_linked", `${slug} is already linked`);
        }
        this.checkRepoFree(slug, repo);
        return { ...current, sync: written } as ProjectConfig;
      },
      "human",
    );
    const record: SyncRecord = {
      version: 1,
      repo,
      link: { at: this.now().toISOString(), import: request.import, into, done: false },
      cursor: null,
      tickets: {},
      refused: [],
    };
    await this.records.remove(slug);
    await this.records.write(slug, record);
    this.cache.set(slug, record);
    const job = this.jobFor(slug);
    job.cancelled = false;
    job.failures = 0;
    delete job.error;
    delete job.retryAt;
    this.launch(slug);
    return { sync: this.status(slug) };
  }

  /**
   * The checks of every way of linking (§14.1, §12.5), `board sync link`,
   * a settings `PATCH` that adds `[sync]` and a hand edit alike: the
   * settings, the one-repository rule, the state imports go into, the App's
   * access, and `people`, which is the owner's login by default and must be
   * named for an organization's repository. `written` is the `[sync]` to
   * write, with `repo` and `people` filled in.
   */
  private async checkLink(
    project: Project,
    given: SyncConfig,
    into: string | undefined,
  ): Promise<{
    repo: string;
    into: string;
    issues: GitHubIssues;
    target: LinkTarget;
    isPrivate: boolean;
    people: string[];
    written: SyncConfig;
  }> {
    const slug = project.slug;
    const repo = given.repo ?? defaultRepo(project);
    if (repo === undefined) {
      throw invalidSettings(
        "repo",
        "name the repository, owner/name on github.com: the project's repo isn't on github.com",
      );
    }
    const parsed = SyncConfigSchema.safeParse({ ...given, repo });
    if (!parsed.success) {
      throw badRequest("invalid_settings", "the sync settings are invalid", {
        problems: parsed.error.issues.map((i) => ({
          field: ["sync", ...i.path.map(String)].join("."),
          message: i.message,
        })),
      });
    }
    this.checkRepoFree(slug, repo);
    const state = into ?? discoveryState(project.workflow);
    const todo = project.workflow.states.filter((s) => s.category === "todo").map((s) => s.id);
    if (state === undefined || !todo.includes(state)) {
      throw invalidSettings(
        "into",
        `must be one of the workflow's todo states: ${todo.join(", ")}`,
      );
    }
    const { issues, target, owner, ownerType, isPrivate } = await this.reach(parsed.data, project);
    let people = parsed.data.people;
    if (people === undefined) {
      if (ownerType === "Organization") {
        throw invalidSettings(
          "people",
          `${repo} belongs to the organization ${owner}: name your own GitHub logins in people`,
        );
      }
      people = [owner];
    }
    const written: SyncConfig = { ...parsed.data, repo, people };
    return { repo, into: state, issues, target, isPrivate, people, written };
  }

  /**
   * The one-repository rule (§14.1): refuses `repo` if another project's
   * `[sync]` names it. Checked before a link, and again inside the settings
   * write that adds `[sync]`, which the store runs one at a time across
   * projects, so two links of one repository at once can't both pass.
   */
  checkRepoFree(slug: string, repo: string): void {
    const other = this.options.store
      .projects()
      .find(
        (p) => p.slug !== slug && p.sync && fullSync(p).repo.toLowerCase() === repo.toLowerCase(),
      );
    if (other) {
      throw new ApiError(
        409,
        "sync_repo_taken",
        `${repo} is linked to ${other.slug}: a repository is linked to one project at most`,
        { project: other.slug },
      );
    }
  }

  /**
   * A settings `PATCH` that adds `[sync]` links as `board sync link` does
   * (§12.5): the same checks, refused with the same errors, before anything
   * is written. Answers the `[sync]` to write, `people` filled in. Its
   * confirmation is the `PATCH`'s own (`sync.repo`, `sync.people`).
   */
  async checkSettingsLink(slug: string, sync: SyncConfig): Promise<SyncConfig> {
    const project = this.projectOr404(slug);
    return (await this.checkLink(project, sync, undefined)).written;
  }

  /**
   * Unlinks a project (§14.1): removes `[sync]` and its record. Tickets
   * keep `external`, issues stay as they are. A link under way stops.
   */
  async unlink(slug: string): Promise<SyncStatus> {
    this.projectOr404(slug);
    this.busy.add(slug);
    try {
      await this.forget(slug);
      await this.options.store.writeProjectSettings(
        slug,
        (current) => {
          const { sync: _, ...rest } = current;
          return rest as ProjectConfig;
        },
        "human",
      );
      return this.status(slug);
    } finally {
      this.busy.delete(slug);
    }
  }

  /**
   * Stops a project's sync while the project is being deleted (§7.1), once
   * what it is at is over, and answers how to go on: a deleted project's
   * record is removed (its issues stay as they are), another's sync goes on.
   */
  async hold(slug: string): Promise<() => Promise<void>> {
    this.busy.add(slug);
    await this.reconciling.get(slug);
    await this.cancel(slug);
    return async () => {
      this.jobs.delete(slug);
      if (!this.options.store.project(slug)) {
        this.cache.delete(slug);
        await this.records.remove(slug);
        this.busy.delete(slug);
        return;
      }
      this.busy.delete(slug);
      const known = this.cache.get(slug);
      if (known && !known.link.done) this.launch(slug);
      else this.reconcile(slug);
    };
  }

  /** Calls off a project's link and passes, and waits for those under way. */
  private async cancel(slug: string): Promise<void> {
    const job = this.jobs.get(slug);
    if (!job) return;
    job.cancelled = true;
    if (job.timer) clearTimeout(job.timer);
    job.passTimer?.();
    await job.running?.catch(() => {});
    await job.passes;
  }

  /** Stops a project's link and removes its record. */
  private async forget(slug: string): Promise<void> {
    await this.cancel(slug);
    this.jobs.delete(slug);
    this.cache.delete(slug);
    await this.records.remove(slug);
    await dropSyncFailed(this.options.store, slug);
  }

  /** Reconciles a project's link with its `[sync]` after a change of its settings. */
  private reconcile(slug: string): void {
    if (this.stopped || this.busy.has(slug)) return;
    const before = this.reconciling.get(slug) ?? Promise.resolve();
    const next = before
      .then(() => this.reconcileNow(slug))
      .catch((error) => {
        const job = this.jobFor(slug);
        job.state = "failing";
        job.error =
          error instanceof ApiError
            ? `${error.message} (${error.code})`
            : error instanceof Error
              ? error.message
              : String(error);
        if (error instanceof InvalidSyncRecordError) this.lookAgain(slug);
        return this.raiseFailed(slug, job.error);
      })
      .finally(() => {
        if (this.reconciling.get(slug) === next) this.reconciling.delete(slug);
      });
    this.reconciling.set(slug, next);
  }

  private async reconcileNow(slug: string): Promise<void> {
    if (this.stopped || this.busy.has(slug)) return;
    const project = this.options.store.project(slug);
    if (!project) return;
    const job = this.jobs.get(slug);
    const known = this.cache.get(slug);
    if (!project.sync) {
      // [sync] removed: unlinked, as `board sync unlink` does (§12.5).
      if (known || job) await this.forget(slug);
      return;
    }
    const repo = fullSync(project).repo;
    if (known) {
      if (known.repo.toLowerCase() !== repo.toLowerCase()) {
        // A hand edit of repo (§12.5): the sync waits until it is set back.
        const waiting = this.jobFor(slug);
        waiting.state = "failing";
        waiting.passTimer?.();
        delete waiting.passAt;
        waiting.error = `[sync] repo changed to ${repo} while linked to ${known.repo} (sync_relink): set it back, or remove [sync] and link the other repository`;
      } else if (job?.error?.includes("sync_relink")) {
        job.state = known.link.done ? "idle" : "linking";
        delete job.error;
        if (!known.link.done) this.launch(slug);
        else this.plan(slug, 0);
      } else if (known.link.done) this.plan(slug, 0);
      return;
    }
    if (job?.running) return;
    // [sync] added: linked, as `board sync link` does, with its defaults and
    // its checks (§12.5). One that fails them (a repository another project
    // uses, an organization's without people, the App's access) waits,
    // failing with why, and imports nothing.
    let record = await this.records.read(slug);
    if (!record) {
      const checked = await this.checkLink(project, project.sync, undefined);
      if (project.sync.people === undefined) {
        // The owner's login, written as `board sync link` writes it.
        this.busy.add(slug);
        try {
          await this.options.store.writeProjectSettings(
            slug,
            (current) =>
              current.sync && current.sync.people === undefined
                ? ({
                    ...current,
                    sync: { ...current.sync, people: checked.people },
                  } as ProjectConfig)
                : current,
            "human",
          );
        } finally {
          this.busy.delete(slug);
        }
      }
      const into = checked.into;
      const waiting = this.jobs.get(slug);
      if (waiting && !waiting.running) {
        waiting.failures = 0;
        delete waiting.error;
        delete waiting.retryAt;
      }
      record = {
        version: 1,
        repo,
        link: { at: this.now().toISOString(), import: "open", into, done: false },
        cursor: null,
        tickets: {},
        refused: [],
      };
      await this.records.write(slug, record);
    }
    this.cache.set(slug, record);
    if (!record.link.done) this.launch(slug);
    else this.plan(slug, 0);
  }

  /** Runs (or goes on with) a project's link in the background. */
  private launch(slug: string): void {
    const job = this.jobFor(slug);
    if (job.running || this.stopped) return;
    job.state = "linking";
    const running = this.runLinkJob(slug, job).finally(() => {
      if (job.running === running) delete job.running;
    });
    job.running = running;
  }

  private async runLinkJob(slug: string, job: Job): Promise<void> {
    try {
      const project = this.projectOr404(slug);
      if (!project.sync) return;
      const record = (await this.records.read(slug)) ?? this.cache.get(slug);
      if (!record) return;
      this.cache.set(slug, record);
      const { issues, target } = await this.reach(project.sync, project);
      const settings: LinkSettings = {
        sync: fullSync(project),
        import: record.link.import,
        into: record.link.into,
      };
      await runLink({
        store: this.options.store,
        project,
        issues: this.paced(issues, job),
        settings,
        target,
        now: this.now,
        record,
        save: async (r) => {
          if (job.cancelled) throw new LinkCancelled();
          await this.records.write(slug, r);
          this.cache.set(slug, r);
        },
        progress: (p) => {
          job.progress = p;
        },
        cancelled: () => job.cancelled,
      });
      await this.works(slug, job);
      this.plan(slug, 0);
    } catch (error) {
      if (error instanceof LinkCancelled || job.cancelled) return;
      const wait = await this.failed(slug, job, error);
      if (!this.stopped) {
        job.timer = setTimeout(() => {
          delete job.timer;
          if (!job.cancelled) this.launch(slug);
        }, wait);
      }
    }
  }

  // ── Passes (§14.6) ─────────────────────────────────────────────────────────

  private paced(issues: GitHubIssues, job: Job): GitHubIssues {
    return issues.with({
      pacer: this.pacer,
      cancelled: () => {
        if (job.cancelled) throw new LinkCancelled();
      },
    });
  }

  /** The sync works: whatever failed before is over. */
  private async works(slug: string, job: Job): Promise<void> {
    job.state = "idle";
    job.failures = 0;
    delete job.error;
    delete job.retryAt;
    delete job.failingSince;
    await dropSyncFailed(this.options.store, slug);
  }

  /**
   * Notes a failure (§14.6): GitHub's rate limit makes the sync wait, anything
   * else is tried again after a minute, then twice as long each time, with a
   * `sync_failed` notice. An invalid record waits for the person, and is
   * looked at every minute. Answers how long to wait.
   */
  private async failed(slug: string, job: Job, error: unknown): Promise<number> {
    const now = this.now();
    const until = waitsUntil(error);
    if (until) {
      job.state = "waiting";
      job.retryAt = until;
      delete job.error;
      return Math.max(1000, until.getTime() - now.getTime());
    }
    job.state = "failing";
    job.error = error instanceof Error ? error.message : String(error);
    job.failingSince ??= now;
    await this.raiseFailed(slug, job.error);
    if (error instanceof InvalidSyncRecordError) {
      delete job.retryAt;
      return this.retryAfterMs(1);
    }
    job.failures++;
    const wait = this.retryAfterMs(job.failures);
    job.retryAt = new Date(now.getTime() + wait);
    return wait;
  }

  private retryAfterMs(failures: number): number {
    return Math.min(
      (this.options.retryFirstMs ?? RETRY_FIRST_MS) * 2 ** (failures - 1),
      RETRY_MAX_MS,
    );
  }

  private raiseFailed(slug: string, reason: string): Promise<void> {
    return raiseSyncNotice(this.options.store, "sync_failed", slug, null, reason, this.now());
  }

  /** Plans a project's next pass in `ms`, unless one comes sooner. */
  private plan(slug: string, ms: number): void {
    if (!this.scheduling || !this.cache.get(slug)?.link.done) return;
    const job = this.jobFor(slug);
    const now = this.now().getTime();
    // A failing or waiting sync isn't hurried by changes on the board.
    const at = Math.max(now + ms, job.retryAt?.getTime() ?? 0);
    if (job.passAt !== undefined && job.passAt <= at) return;
    job.passTimer?.();
    job.passAt = at;
    const schedule =
      this.options.schedule ??
      ((run, wait) => {
        const timer = setTimeout(run, wait);
        return () => clearTimeout(timer);
      });
    job.passTimer = schedule(() => {
      delete job.passTimer;
      delete job.passAt;
      void this.pass(slug);
    }, at - now);
  }

  private pollIntervalMs(slug: string): number {
    const set = this.options.store.global?.github?.poll_interval;
    const interval = set !== undefined ? durationMs(set) : DEFAULT_POLL_INTERVAL_MS;
    // A low budget is spread until its reset (§8.5).
    const now = this.now();
    const owner = this.cache.get(slug)?.repo.split("/")[0] ?? "";
    const budget = this.options.github.limits.lowest(owner, now);
    if (!budget || budget.remaining >= budget.limit * LOW_BUDGET) return interval;
    const polls = Math.max(1, Math.floor(budget.remaining / POLL_COST));
    return Math.max(interval, (budget.resetAt - now.getTime()) / polls);
  }

  /**
   * Runs a pass once those before it are done. It polls when that is due, or
   * with `poll`. Never throws: a failure is in the status and the inbox.
   */
  pass(slug: string, options: { poll?: boolean } = {}): Promise<void> {
    const job = this.jobFor(slug);
    const pass = job.passes.then(() => this.passNow(slug, job, options.poll === true));
    job.passes = pass;
    return pass;
  }

  private async passNow(slug: string, job: Job, forced: boolean): Promise<void> {
    const record = this.cache.get(slug);
    const project = this.options.store.project(slug);
    if (this.stopped || job.cancelled || !record?.link.done || !project?.sync) return;
    if (record.repo.toLowerCase() !== fullSync(project).repo.toLowerCase()) return;
    const now = this.now();
    const poll = forced || job.nextPoll === undefined || now >= job.nextPoll;
    const exports = job.exports;
    job.exports = [];
    const swept = record.swept_at ?? record.link.at;
    const request: PassRequest = {
      poll,
      sweep: exports.length > 0 || now.getTime() - Date.parse(swept) >= SWEEP_INTERVAL_MS,
      exports,
    };
    const conflicts = conflictSignature(record);
    if (poll) job.state = "syncing";
    let next: number;
    try {
      const pass = await this.preparePass(project, job, record);
      const result = await pass.run(request);
      if (poll && !result.readAt) {
        job.lastPoll = now;
        job.nextPoll = new Date(now.getTime() + this.pollIntervalMs(slug));
      }
      const failures = [...job.memory.failures.entries()];
      const first = failures[0];
      if (first) {
        // The rest of the project goes on syncing.
        job.state = "failing";
        job.failingSince ??= now;
        delete job.retryAt;
        job.error = failures.map(([key, f]) => `${key}: ${f.error}`).join("; ");
        await this.raiseFailed(slug, job.error);
      } else await this.works(slug, job);
      const waits = result.readAt ?? result.createAt;
      if (waits && !first) {
        job.state = "waiting";
        job.retryAt = waits;
      }
      const retries = failures.map(([, f]) => f.retryAt);
      const due = [
        ...(job.nextPoll ? [job.nextPoll.getTime()] : []),
        ...(waits ? [waits.getTime()] : []),
        ...retries,
        ...(result.more ? [0] : []),
      ];
      next = Math.max(0, Math.min(...due) - this.now().getTime());
      // Only reads or creates wait: the board's other changes still go out.
      if (waits) {
        this.planAt(slug, job, next);
        return;
      }
    } catch (error) {
      if (error instanceof LinkCancelled || job.cancelled) return;
      delete job.nextPoll;
      delete job.reach;
      job.exports = [...new Set([...exports, ...job.exports])];
      next = await this.failed(slug, job, error);
    } finally {
      if (conflictSignature(record) !== conflicts) {
        this.options.store.changes.record({ kind: "inbox" });
      }
    }
    this.plan(slug, next);
  }

  /** Plans the next pass without making changes on the board wait for `retryAt`. */
  private planAt(slug: string, job: Job, ms: number): void {
    const { retryAt } = job;
    delete job.retryAt;
    this.plan(slug, ms);
    if (retryAt) job.retryAt = retryAt;
  }

  private async preparePass(project: Project, job: Job, record: SyncRecord): Promise<SyncPass> {
    const slug = project.slug;
    const { store, github, moves } = this.options;
    const owner = record.repo.split("/")[0] as string;
    const gate = (kind: "read" | "write") => {
      if (job.cancelled) throw new LinkCancelled();
      const until = github.limits.syncWaits(owner, kind, this.now());
      if (until) throw new SyncWaits(until);
    };
    gate("write");
    // The disk's word counts: the person may have broken or removed the record.
    const saved = await this.records.read(slug);
    if (!saved) await this.records.write(slug, record);
    const { issues, target } = await this.reached(project, job);
    return new SyncPass({
      store,
      project,
      sync: fullSync(project),
      target,
      issues: this.paced(issues, job),
      pacer: this.pacer,
      record,
      memory: job.memory,
      now: this.now,
      save: async () => {
        if (job.cancelled) throw new LinkCancelled();
        await this.records.write(slug, record);
      },
      move: async (key, to, author) => {
        const context = { ...moves, store, github };
        const { ticket, warnings } = await personMove(context, slug, key, to, author, this.now());
        for (const { message } of warnings ?? []) this.options.onWarning?.(`${key}: ${message}`);
        return ticket;
      },
      notice: (kind, key, reason) => raiseSyncNotice(store, kind, slug, key, reason, this.now()),
      gate,
      retryAfterMs: (failures) => this.retryAfterMs(failures),
    });
  }

  /** {@link reach}, asked again every ten minutes and after a failure or a change of settings. */
  private async reached(project: Project, job: Job): Promise<Reached> {
    const key = JSON.stringify([
      project.sync,
      project.workflow.states.map((s) => s.name),
      this.options.store.global?.github,
    ]);
    const at = this.now().getTime();
    if (job.reach?.key === key && at - job.reach.at < REACH_MS) return job.reach.reached;
    const reached = await this.reach(project.sync ?? {}, project);
    job.reach = { key, at, reached };
    return reached;
  }

  /** `POST /v1/projects/:slug/sync/now` (§13.3): a pass at once, with a poll. */
  syncNow(slug: string, exports: readonly string[] = []): SyncStatus {
    const project = this.linkedOr409(slug);
    for (const key of exports) {
      if (!this.options.store.ticket(slug, key)) {
        throw new ApiError(404, "not_found", `unknown ticket: ${key}`, { ticket: key });
      }
    }
    const record = this.cache.get(slug);
    const job = this.jobFor(slug);
    if (!record?.link.done) {
      // Its link isn't done: a failed step is tried again now.
      if (job.timer) clearTimeout(job.timer);
      delete job.timer;
      if (record) this.launch(slug);
      else this.reconcile(project.slug);
      return this.status(slug);
    }
    job.exports = [...new Set([...job.exports, ...exports])];
    job.memory.failures.clear();
    delete job.reach;
    void this.pass(slug, { poll: true });
    return { ...this.status(slug), state: "syncing" };
  }

  /** `POST /v1/tickets/:key/sync/resolve` (§13.3): the person's choice for a waiting field. */
  async resolve(key: string, field: string, take: "board" | "github"): Promise<Ticket> {
    const { store } = this.options;
    const project = store.projectOfKey(key);
    const slug = project?.slug ?? "";
    if (!project || !store.ticket(slug, key)) {
      throw new ApiError(404, "not_found", `unknown ticket: ${key}`, { ticket: key });
    }
    this.linkedOr409(slug);
    const job = this.jobFor(slug);
    const work = job.passes.then(async () => {
      const record = this.cache.get(slug);
      if (!record?.tickets[key]?.conflicts.includes(field)) {
        throw new ApiError(409, "no_conflict", `${key}'s ${field} doesn't wait for a choice`, {
          ticket: key,
          field,
        });
      }
      const choice: Choice = { field: field as ConflictField, take };
      try {
        await (await this.preparePass(project, job, record)).resolve(key, choice);
      } catch (error) {
        if (error instanceof ApiError && !(error.cause instanceof GitHubError)) throw error;
        if (
          error instanceof SyncWaits ||
          error instanceof GitHubError ||
          error instanceof IssueChanged ||
          error instanceof ApiError
        )
          throw new ApiError(503, "unavailable", `GitHub: ${error.message}`);
        throw error;
      } finally {
        // Also when it still waits: GitHub's value may be another one now.
        store.changes.record({ kind: "inbox" });
      }
    });
    job.passes = work.catch(() => {});
    await work;
    return store.ticket(slug, key) as Ticket;
  }

  private linkedOr409(slug: string): Project {
    const project = this.projectOr404(slug);
    if (!project.sync) {
      throw new ApiError(409, "not_linked", `${slug} isn't linked to a repository's issues`);
    }
    return project;
  }

  /**
   * The repository as the sync reaches it through the App (§14.1): its
   * installation with Issues (read and write), and under `status =
   * "project"` the organization's project with a `Status` option for each
   * state. Anything missing is a 409 `sync_unavailable` saying what.
   */
  private async reach(sync: SyncConfig, project: Project): Promise<Reached> {
    const repoText = sync.repo ?? defaultRepo(project);
    if (repoText === undefined) throw invalidSettings("repo", "name the repository");
    const [owner, name] = repoText.split("/") as [string, string];
    const repo = { owner, name };
    const state = await this.options.github.state();
    if (!state.configured) {
      throw syncUnavailable(
        "the board's GitHub App isn't set up: add [github] to config.toml (docs/github-app.md)",
      );
    }
    if (!state.ok) throw syncUnavailable(state.problem);
    const app = state.app;
    const installation = await app.installation(repo, { fresh: true }).catch(unavailable);
    const needs = [ISSUES_PERMISSION];
    if (sync.status === "project") needs.push(PROJECTS_PERMISSION);
    const missing = needs.filter((p) => !grants(installation.permissions, p));
    if (missing.length > 0) {
      throw syncUnavailable(
        `the board's GitHub App lacks ${missing.map(describePermission).join(", ")} on ${repoName(repo)}: give it in the App's settings (Permissions and events), then accept the new permissions on the installation (${installation.account})`,
        { missing: missing.map(describePermission) },
      );
    }
    const issues = new GitHubIssues(app, repo);
    const info = await issues.info().catch(unavailable);
    // Who the App is tells the board's writes from an outsider's: no guess.
    const described = await app.describe().catch(unavailable);
    const target: LinkTarget = {
      repo: repoName(repo),
      fullName: info.fullName,
      status: sync.status ?? SYNC_DEFAULTS.status,
      issueTypes: info.issueTypes,
      appSlug: described.slug,
    };
    if (sync.status === "project" && sync.project) {
      const match = GITHUB_ORG_PROJECT.exec(sync.project) as RegExpExecArray;
      const found: OrgProject = await issues
        .orgProject(match[1] as string, Number(match[2]))
        .catch(unavailable);
      const states = project.workflow.states.map((s) => stateOptionName(project.workflow, s.id));
      const field = stateField(found.fields, states);
      if (!field) {
        // Say what the Status field (or the first single-select one) lacks.
        const nearest =
          found.fields.find((f) => f.name.toLowerCase() === "status") ?? found.fields[0];
        const options = new Set((nearest?.options ?? []).map((o) => o.name.toLowerCase()));
        const lacking = states.filter((n) => !options.has(n.toLowerCase()));
        throw syncUnavailable(
          nearest
            ? `the project's ${nearest.name} field has no option for ${lacking.join(", ")}: add one for each state`
            : `the project ${sync.project} has no single-select field to show the states in`,
          { missing_options: lacking },
        );
      }
      target.project = { ...found, field };
    }
    return {
      issues,
      target,
      owner: info.owner,
      ownerType: info.ownerType,
      isPrivate: info.private,
    };
  }

  private projectOr404(slug: string): Project {
    const project = this.options.store.project(slug);
    if (!project)
      throw new ApiError(404, "not_found", `unknown project: ${slug}`, { project: slug });
    return project;
  }
}

/**
 * Refuses a change of the linked repository (§14.1): 409 `sync_relink`;
 * unlink, then link the other one.
 */
export function checkRelink(current: ProjectConfig, next: ProjectConfig): void {
  if (!current.sync || !next.sync) return;
  const was = current.sync.repo ?? defaultRepo(current);
  const is = next.sync.repo ?? defaultRepo(next);
  if (was?.toLowerCase() === is?.toLowerCase()) return;
  throw new ApiError(
    409,
    "sync_relink",
    `the project is linked to ${was}: unlink it, then link ${is ?? "the other repository"}`,
    { repo: was },
  );
}

/** Reads a link request's body (§13.3). */
export function linkRequest(body: Record<string, unknown>): LinkRequest {
  const { import: imported, into, dry_run, confirm, ...settings } = body;
  if (imported !== undefined && !(SYNC_IMPORTS as readonly unknown[]).includes(imported)) {
    throw invalidSettings("import", `must be one of ${SYNC_IMPORTS.join(", ")}`);
  }
  if (into !== undefined && typeof into !== "string") {
    throw invalidSettings("into", "must be a todo state's id");
  }
  return {
    settings: settings as SyncConfig,
    import: (imported as SyncImport | undefined) ?? "open",
    ...(into !== undefined ? { into } : {}),
    dryRun: dry_run === true,
    confirm:
      confirm === true
        ? ["sync.repo", "sync.people"]
        : Array.isArray(confirm)
          ? confirm.filter((c): c is string => typeof c === "string")
          : [],
  };
}

function invalidSettings(field: string, message: string): ApiError {
  return badRequest("invalid_settings", `${field} ${message}`, {
    problems: [
      { field: field === "into" || field === "import" ? field : `sync.${field}`, message },
    ],
  });
}

function syncUnavailable(message: string, details?: Record<string, unknown>): ApiError {
  return new ApiError(409, "sync_unavailable", message, details);
}

/** A GitHub refusal while checking the link: the sync can't work (§14.1). */
function unavailable(error: unknown): never {
  if (error instanceof ApiError) throw error;
  const refusal = syncUnavailable(error instanceof Error ? error.message : String(error));
  refusal.cause = error;
  throw refusal;
}

/** Until when GitHub asked for nothing, when that is why a step failed. */
function waitsUntil(error: unknown): Date | undefined {
  if (error instanceof SyncWaits) return error.until;
  const cause = error instanceof ApiError ? error.cause : error;
  return cause instanceof GitHubError ? cause.waitUntil : undefined;
}

/** A ticket's waiting fields with both sides' values, each as the ticket has them (§13.3). */
function conflictsOf(ticket: Ticket, base: TicketBase) {
  return base.conflicts.map((field) => ({
    field,
    board: boardValue(ticket, field),
    github: gitHubValue(field, base.github[field as BaseField]),
  }));
}

function boardValue(ticket: Ticket, field: string): unknown {
  if (field === "body") return mirroredBody(ticket.body);
  if (field === "priority") return ticket.priority ?? DEFAULT_PRIORITY;
  return (ticket as unknown as Record<string, unknown>)[field] ?? null;
}

/** GitHub's value of a field: a type, priority or risk as the ticket's, else as the issue has it. */
function gitHubValue(field: string, value: unknown): unknown {
  const read = { type: readType, priority: readPriority, risk: readRisk }[field];
  const found = read?.(value as string[]);
  return found?.ok ? found.value : (value ?? null);
}

function conflictSignature(record: SyncRecord): string {
  return JSON.stringify(
    Object.entries(record.tickets).flatMap(([key, base]) =>
      base.conflicts.length > 0 ? [[key, base.conflicts, base.github]] : [],
    ),
  );
}
