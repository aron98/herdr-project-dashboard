/**
 * The issue sync (§14): linking a project to a GitHub repository's issues,
 * unlinking it, and its status. A link runs in the background (202) and
 * keeps going after a restart until its first import and export are done
 * (§14.6); a failed step is tried again after a minute, then after twice as
 * long each time, up to six hours.
 */
import {
  discoveryState,
  GITHUB_ORG_PROJECT,
  type MissingIssue,
  type Project,
  type ProjectConfig,
  type RefusedMatch,
  SYNC_DEFAULTS,
  SYNC_IMPORTS,
  type SyncConfig,
  SyncConfigSchema,
  type SyncImport,
  type SyncRecord,
  stateOptionName,
  type TicketBase,
} from "@herdr-board/core";
import { ApiError, badRequest } from "../api/errors.ts";
import {
  describePermission,
  grants,
  ISSUES_PERMISSION,
  PROJECTS_PERMISSION,
} from "../forge/github/app.ts";
import type { GitHubAppService } from "../forge/github/credentials.ts";
import { GitHubIssues, type OrgProject, stateField } from "../forge/github/issues.ts";
import { projectGitHubRepo, repoName } from "../forge/github/remote.ts";
import type { Store } from "../store/store.ts";
import {
  type FullSyncConfig,
  LinkCancelled,
  type LinkProgress,
  type LinkSettings,
  type LinkTarget,
  type LinkWould,
  linkedNumber,
  planLink,
  runLink,
  wouldOf,
} from "./link.ts";
import { InvalidSyncRecordError, SyncRecords } from "./records.ts";

/** The first wait before a failed step is tried again, and the longest (§14.6, §8.5). */
export const RETRY_FIRST_MS = 60_000;
export const RETRY_MAX_MS = 6 * 3_600_000;

export type SyncState = "off" | "linking" | "idle" | "syncing" | "waiting" | "failing";

/** `GET /v1/projects/:slug/sync` (§13.3). */
export interface SyncStatus {
  linked: boolean;
  /** `[sync]` with its defaults filled in; `null` when not linked. */
  settings: FullSyncConfig | null;
  state: SyncState;
  /** Why it fails, while `failing`. */
  error?: string;
  /** When a failed step is tried again. */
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
  /** A discovered ticket waits in triage before it is exported (§14.5). */
  held: boolean;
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
  /** Between writes that create content (§14.6); 1 s by default. Tests set 0. */
  createIntervalMs?: number;
  /** The first wait before a failed step is tried again; tests shorten it. */
  retryFirstMs?: number;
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

  constructor(private readonly options: SyncServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.records = new SyncRecords(options.store.dataDir, options.store.folder.runtime);
  }

  /**
   * Goes on with links that aren't done (an engine restart, §14.6), and from
   * then on links or unlinks a project whose `[sync]` is added or removed
   * by a settings `PATCH` or a hand edit (§12.5).
   */
  async start(): Promise<void> {
    this.stopped = false;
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
      }
    });
    for (const project of this.options.store.projects()) {
      if (!project.sync) continue;
      try {
        const record = await this.records.read(project.slug);
        if (record) this.cache.set(project.slug, record);
        if (record && !record.link.done) {
          this.jobFor(project.slug).cancelled = false;
          this.launch(project.slug);
        }
        // [sync] added by hand while the engine was stopped.
        if (!record) this.reconcile(project.slug);
      } catch (error) {
        if (!(error instanceof InvalidSyncRecordError)) throw error;
        this.jobFor(project.slug).state = "failing";
        this.jobFor(project.slug).error = error.message;
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await Promise.all(this.reconciling.values());
    for (const job of this.jobs.values()) {
      job.cancelled = true;
      if (job.timer) clearTimeout(job.timer);
    }
    await Promise.all([...this.jobs.values()].map((j) => j.running?.catch(() => {})));
  }

  /** Invalid sync records, for `/v1/health`. */
  problems() {
    return this.records.problems();
  }

  private jobFor(slug: string): Job {
    let job = this.jobs.get(slug);
    if (!job) {
      job = { state: "idle", progress: null, failures: 0, cancelled: false };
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
    return {
      linked,
      settings: linked ? fullSync(project) : null,
      state: !linked ? "off" : (job?.state ?? "idle"),
      ...(linked && job?.error ? { error: job.error } : {}),
      ...(linked && job?.retryAt ? { retry_at: job.retryAt.toISOString() } : {}),
      progress: linked ? (job?.progress ?? null) : null,
      last_poll: null,
      next_poll: null,
      tickets: tickets.length,
      conflicts: tickets.reduce((n, t) => n + t.conflicts.length, 0),
      invalid: 0,
      refused: record?.refused ?? [],
      missing: record?.missing ?? [],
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
    const held =
      number === undefined &&
      ticket.discovered_from != null &&
      ticket.status === discoveryState(project.workflow);
    const github = (base?.github ?? {}) as Record<string, unknown>;
    const board = (base?.board ?? {}) as Record<string, unknown>;
    return {
      issue:
        number === undefined
          ? null
          : { number, url: `https://github.com/${repo}/issues/${number}` },
      last_synced: base?.synced_at ?? null,
      conflicts: (base?.conflicts ?? []).map((field) => ({
        field,
        board: board[field],
        github: github[field],
      })),
      outside: base?.outside ?? [],
      github_only: (base?.github_only ?? []).map((g) => ({ relation: g.relation, issue: g.issue })),
      left: (base?.left ?? []).map((field) => ({ field, github: github[field] })),
      pending: base?.pending ?? [],
      held,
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
        { settings: unconfirmed },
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

  /** Stops a project's link and removes its record. */
  private async forget(slug: string): Promise<void> {
    const job = this.jobs.get(slug);
    if (job) {
      job.cancelled = true;
      if (job.timer) clearTimeout(job.timer);
      await job.running?.catch(() => {});
      this.jobs.delete(slug);
    }
    await this.records.remove(slug);
    this.cache.delete(slug);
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
        waiting.error = `[sync] repo changed to ${repo} while linked to ${known.repo} (sync_relink): set it back, or remove [sync] and link the other repository`;
      } else if (job?.error?.includes("sync_relink")) {
        job.state = known.link.done ? "idle" : "linking";
        delete job.error;
        if (!known.link.done) this.launch(slug);
      }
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
        issues,
        settings,
        target,
        now: this.now,
        record,
        save: async (r) => {
          if (job.cancelled) throw new LinkCancelled();
          await this.records.write(slug, r);
          this.cache.set(slug, r);
        },
        ...(this.options.createIntervalMs !== undefined
          ? { createIntervalMs: this.options.createIntervalMs }
          : {}),
        progress: (p) => {
          job.progress = p;
        },
        cancelled: () => job.cancelled,
      });
      job.state = "idle";
      job.failures = 0;
      delete job.error;
      delete job.retryAt;
    } catch (error) {
      if (error instanceof LinkCancelled || job.cancelled) return;
      job.state = "failing";
      job.error = error instanceof Error ? error.message : String(error);
      if (error instanceof InvalidSyncRecordError) return;
      const wait = Math.min(
        (this.options.retryFirstMs ?? RETRY_FIRST_MS) * 2 ** job.failures,
        RETRY_MAX_MS,
      );
      job.failures++;
      job.retryAt = new Date(this.now().getTime() + wait);
      if (!this.stopped) {
        job.timer = setTimeout(() => {
          delete job.timer;
          if (!job.cancelled) this.launch(slug);
        }, wait);
      }
    }
  }

  /**
   * The repository as the sync reaches it through the App (§14.1): its
   * installation with Issues (read and write), and under `status =
   * "project"` the organization's project with a `Status` option for each
   * state. Anything missing is a 409 `sync_unavailable` saying what.
   */
  private async reach(
    sync: SyncConfig,
    project: Project,
  ): Promise<{
    issues: GitHubIssues;
    target: LinkTarget;
    owner: string;
    ownerType: "User" | "Organization";
    isPrivate: boolean;
  }> {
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
    const described = await app.describe().catch(() => ({ slug: "" }));
    const target: LinkTarget = {
      repo: repoName(repo),
      status: sync.status ?? SYNC_DEFAULTS.status,
      issueTypes: info.issueTypes,
      appSlug: described.slug || undefined,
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

/** A project's `[sync]` with its defaults (§12.2). */
export function fullSync(project: Project): FullSyncConfig {
  const sync = project.sync ?? {};
  return withDefaults(sync, sync.repo ?? defaultRepo(project) ?? "", sync.people ?? []);
}

function withDefaults(sync: SyncConfig, repo: string, people: string[]): FullSyncConfig {
  return {
    forge: sync.forge ?? SYNC_DEFAULTS.forge,
    repo,
    direction: sync.direction ?? SYNC_DEFAULTS.direction,
    status: sync.status ?? SYNC_DEFAULTS.status,
    ...(sync.project !== undefined ? { project: sync.project } : {}),
    people,
    comments: sync.comments ?? SYNC_DEFAULTS.comments,
    export_closed: sync.export_closed ?? SYNC_DEFAULTS.export_closed,
  };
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

/** The project's `repo` when it is on github.com (§14.1). */
function defaultRepo(project: Pick<Project, "repo">): string | undefined {
  const repo = projectGitHubRepo(project);
  return repo ? repoName(repo) : undefined;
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
  throw syncUnavailable(error instanceof Error ? error.message : String(error));
}
