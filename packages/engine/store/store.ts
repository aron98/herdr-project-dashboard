/**
 * The store: the engine's hold on its data folder (§5.1, §5.6). Opening it lays
 * out the folder, takes the engine lock, removes what an interrupted write left
 * behind and loads every project. All writes go through it and are atomic.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { access, appendFile, chmod, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  BUILTIN_PROFILES,
  type ChosenMoves,
  CONFIG_DEFAULTS,
  checkChosenMoves,
  type Decision,
  DecisionSchema,
  type Draft,
  durationMs,
  type EnteredFile,
  editTomlReport,
  type FileIssue,
  type FixRequest,
  FixRequestSchema,
  type GlobalConfig,
  ID_PATTERN,
  type InboxFile,
  type InboxNotice,
  type InboxTicketSync,
  isRunInProgress,
  isRunResting,
  loadWorkflow,
  noticeItemId,
  type Project,
  type ProjectConfig,
  ProjectConfigSchema,
  type ProjectPause,
  projectPermissionProblems,
  type RemovalRecord,
  type RetiredKeys,
  RetiredKeysSchema,
  type Review,
  ReviewSchema,
  type Run,
  RunSchema,
  remapTickets,
  type Schedule,
  type StateEntry,
  type StateMove,
  serialiseProjectConfig,
  serialiseSchedule,
  serialiseTicket,
  serialiseWorkflowFile,
  settledGrant,
  type Ticket,
  type TicketKey,
  type Workflow,
  type WorkflowFile,
} from "@herdr-board/core";
import { AccountMarks } from "./accounts.ts";
import { isTempFile, removeTempFiles, writeFileAtomic } from "./atomic.ts";
import { ChangeLog } from "./changes.ts";
import { Chats } from "./chats.ts";
import { type Author, History } from "./commits.ts";
import { git, headCommit } from "./git.ts";
import { Grants } from "./grants.ts";
import { enteredTimes, type StatusChange, statusHistory } from "./history.ts";
import { JsonFile } from "./json-file.ts";
import { isNotFound, keyNumber } from "./keys.ts";
import {
  DATA_FORMAT_FILE,
  DataFolder,
  DRAFTS_DIR,
  GITIGNORE_LINES,
  isEditorFile,
  KEY_COUNTER_FILE,
  PROJECTS_DIR,
  RETIRED_KEYS_FILE,
  REVIEWS_DIR,
  TICKETS_DIR,
} from "./layout.ts";
import {
  type LoadedProject,
  type LoadOptions,
  loadProject,
  loadProjects,
  loadScheduleFile,
  loadTicketFile,
  problem,
  projectPoolIssues,
  type StoreProblem,
} from "./load.ts";
import { acquireEngineLock, type EngineLock } from "./lock.ts";
import {
  DATA_FORMAT,
  type DataFormatOptions,
  type MigrationResult,
  migrateDataFolder,
} from "./migrate.ts";
import { Pauses } from "./pauses.ts";
import { PrRecords } from "./prs.ts";
import {
  byTicketAndNumber,
  DECISION_FILE,
  FIX_FILE,
  loadDecisions,
  loadDrafts,
  loadEnteredFile,
  loadFixRequests,
  loadInboxFile,
  loadReviews,
  loadRuns,
  ROUND_FILE,
} from "./records.ts";
import { Removals } from "./removals.ts";
import { FolderWatcher, slashPath } from "./watch.ts";

/** What the store keeps per project besides {@link LoadedProject}. */
interface ProjectRecords {
  reviews: Review[];
  /** Human decisions (§8.4), by ticket and number. */
  decisions: Decision[];
  /** Fix requests from the pull request (§8.5), by ticket and number. */
  fixes: FixRequest[];
  drafts: Draft[];
  /** When each ticket entered its current state, where known (§11). */
  entered: Map<string, string>;
}

export interface StoreOptions extends LoadOptions {
  /** The data folder (§5.1); created if it doesn't exist. `~` is not expanded here. */
  dataDir: string;
  /**
   * Milliseconds between auto-commits (§5.6). Defaults to the global config's
   * `commit_interval`, else 30 s.
   */
  commitInterval?: number | undefined;
  /** Watch the folder for edits by hand (§5.6); on by default. */
  watch?: boolean | undefined;
  /** Milliseconds without file events before a hand edit is reloaded. */
  watchDebounce?: number | undefined;
  /** Milliseconds before a failed watcher is started again. */
  watchRetry?: number | undefined;
  /**
   * Called after a hand edit of a workflow moved tickets out of removed
   * states (§6.4), once that turn of the queue is over; the engine prunes
   * the inbox then (§11). Not called for {@link Store.writeWorkflow} or
   * {@link Store.remapRemovedStates}, whose callers prune themselves.
   */
  onRemapped?: ((store: Store, now: Date) => void | Promise<void>) | undefined;
  /** The clock for moves the store makes by itself (after hand edits); the real one by default. */
  now?: (() => Date) | undefined;
  /** The data format's migrations (§4.6); the engine's own by default. Tests pass their own. */
  dataFormat?: DataFormatOptions | undefined;
}

const DEFAULT_COMMIT_INTERVAL = "30s";
const DEFAULT_WATCH_DEBOUNCE = 100;
const DEFAULT_WATCH_RETRY = 5_000;

export class UnknownProjectError extends Error {
  constructor(readonly slug: string) {
    super(`unknown project: ${slug}`);
    this.name = "UnknownProjectError";
  }
}

/**
 * A write to a ticket whose file was deleted by hand while the engine ran; the
 * deletion stands (§5.6).
 */
export class DeletedTicketError extends Error {
  constructor(readonly path: string) {
    super(`${path} was deleted by hand; the engine doesn't bring it back`);
    this.name = "DeletedTicketError";
  }
}

/** A write to a ticket that isn't loaded (no such ticket in the project). */
export class UnknownTicketError extends Error {
  constructor(
    readonly slug: string,
    readonly key: string,
  ) {
    super(`unknown ticket: ${key}`);
    this.name = "UnknownTicketError";
  }
}

/** A write to a schedule that isn't loaded (no such schedule in the project). */
export class UnknownScheduleError extends Error {
  constructor(
    readonly slug: string,
    readonly id: string,
  ) {
    super(`unknown schedule: ${id}`);
    this.name = "UnknownScheduleError";
  }
}

export class UnknownDraftError extends Error {
  constructor(readonly id: string) {
    super(`unknown draft: ${id}`);
    this.name = "UnknownDraftError";
  }
}

/** What {@link Store.writeProjectSettings} did, or would do on a dry run. */
export interface ProjectSettingsWrite {
  /** The project as loaded afterwards (unchanged on a dry run). */
  project: Project;
  /** `project.toml` before the write, and after it. */
  before: string;
  text: string;
  /** Whether the change couldn't be placed in the file's text, so it was written afresh. */
  rewritten: boolean;
  /** The settings before the write. */
  previous: ProjectConfig;
}

/** One problem with a value the store was asked to write. */
export interface WriteProblem {
  /** The field, as a dotted path, if the problem is in one. */
  field?: string;
  message: string;
}

/** A write refused because what it would write is invalid; nothing was written. */
export class StoreValidationError extends Error {
  constructor(
    /** An error code for the API, such as `invalid_workflow`. */
    readonly code: string,
    message: string,
    readonly problems: readonly WriteProblem[],
  ) {
    super(message);
    this.name = "StoreValidationError";
  }
}

/** A write refused because of what is already there; nothing was written. */
export class StoreConflictError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "StoreConflictError";
  }
}

/** A write to a file that is invalid on disk; it is kept as the person left it (§5.6). */
export class InvalidFileError extends Error {
  constructor(readonly path: string) {
    super(`${path} is invalid; fix it by hand before the engine changes it`);
    this.name = "InvalidFileError";
  }
}

export class Store {
  private closed = false;
  /** Every change made through the store (§13.1), for the change feed. */
  readonly changes = new ChangeLog();
  /**
   * Told of each ticket written, by the engine or by hand (`manual`), with
   * the ticket before, in the write's turn of the queue: the change feed
   * doesn't say who wrote it, and the issue sync must know (§14.4).
   */
  onTicketWritten:
    | ((write: {
        project: string;
        previous: Ticket | undefined;
        ticket: Ticket;
        author: Author;
      }) => void)
    | undefined;
  /** What the issue sync says of a linked ticket, for its inbox items (§14.5). */
  ticketSync: ((project: string, key: string) => InboxTicketSync | undefined) | undefined;
  /**
   * Each ticket's pull request as the engine last saw it (`runtime/prs.json`,
   * §8.5). Replaced by the file's records as the store opens.
   */
  prs!: PrRecords;
  /**
   * The accounts marked after a usage limit (`runtime/accounts.json`,
   * §7.11), and what waits for an account.
   */
  accounts!: AccountMarks;
  /**
   * The elevations the person approved, until their run starts
   * (`runtime/grants.json`, §7.12). A change of a ticket settles its grant.
   */
  grants!: Grants;
  /** The projects' chats (`runtime/chats/`, §9.3). */
  chats!: Chats;
  /** The pauses of projects and of everything (`runtime/paused.json`, §7.1). */
  pauses!: Pauses;
  /** Deleted projects that still have something on their nodes (`runtime/removals.json`, §7.1). */
  removals!: Removals;
  /** The highest number each deleted project's key prefix had (`retired-keys.json`, §5.2). */
  private retired!: JsonFile<RetiredKeys>;
  /** Projects being deleted: nothing starts in them, and nothing of theirs is followed. */
  private readonly removing = new Set<string>();
  /** Projects deleted since the start, until one is made with the slug: no notice of theirs is kept. */
  private readonly removed = new Set<string>();
  private watcher: FolderWatcher | undefined;
  /** Watches `runtime/` for a hand fix of an invalid `inbox.json`. */
  private runtimeWatcher: FolderWatcher | undefined;
  /**
   * The text of each file as the store last read or wrote it, by absolute
   * path. A file on disk that differs was edited by hand (§5.6).
   */
  private readonly known = new Map<string, string>();
  /** Problems by file, relative to the data folder. */
  private readonly found = new Map<string, StoreProblem[]>();
  /** Why handling hand edits last failed, until it next succeeds. */
  private editError: unknown;
  /** Why the folder watcher failed, until it is started again (§5.6). */
  private watchError: unknown;
  private watchRetryTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * When the engine moved tickets into their states, by slug and key (§11),
   * as kept in `runtime/entered.json`.
   */
  private readonly stateEntries: Map<string, Map<string, StateEntry>>;
  /**
   * Whether `runtime/entered.json` could be read. An invalid one is reported
   * and never written: entries are then kept in memory only.
   */
  private readonly enteredReadable: boolean;
  /** Why recording state entries last failed, until it next succeeds. */
  private enteredError: unknown;
  /** Ticket files (absolute paths) deleted by hand while the engine ran. */
  private readonly deletedByHand = new Set<string>();
  /**
   * Every mutation of the store runs here, one at a time: engine writes, hand
   * edits and reloads. Each reads what it needs from disk inside its turn, so
   * no mutation acts on a snapshot another one has made stale.
   */
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * Run tokens (§13.2) of unfinished runs, and of stopped ones whose agent
   * may still go on ({@link keepsToken}), as their SHA-256 only: the run id
   * by hash, and the hash by run id. Kept in memory and, as `token_sha256`,
   * in `runtime/runs.jsonl`; the token itself is never stored.
   */
  private readonly tokenRuns = new Map<string, string>();
  private readonly runTokens = new Map<string, string>();
  /**
   * One-time bridge codes (§7.9) of unfinished omac runs that haven't spent
   * theirs, by run id: the code's SHA-256 and when it expires. Kept like run
   * tokens, as `bridge_code_sha256` and `bridge_code_expires_at`.
   */
  private readonly bridgeCodes = new Map<string, BridgeCode>();

  private constructor(
    readonly folder: DataFolder,
    private readonly lock: EngineLock,
    private readonly history: History,
    private readonly loaded: Map<string, LoadedProject>,
    private readonly records: Map<string, ProjectRecords>,
    private readonly runList: Run[],
    /** `undefined` when `runtime/inbox.json` is invalid: it is then never written. */
    private inboxFile: InboxFile | undefined,
    private readonly loadOptions: StoreOptions,
    entered: EnteredFile | undefined,
  ) {
    this.enteredReadable = entered !== undefined;
    for (const [i, run] of runList.entries()) {
      const stored = run as Run & Record<string, unknown>;
      const hash = stored[TOKEN_HASH_FIELD];
      const codeHash = stored[BRIDGE_CODE_HASH_FIELD];
      const codeExpires = stored[BRIDGE_CODE_EXPIRES_FIELD];
      const rest = withoutToken(run);
      runList[i] = rest;
      if (typeof hash === "string" && TOKEN_HASH_PATTERN.test(hash) && keepsToken(rest)) {
        this.grantHash(rest.id, hash);
      }
      if (
        typeof codeHash === "string" &&
        TOKEN_HASH_PATTERN.test(codeHash) &&
        typeof codeExpires === "string" &&
        !Number.isNaN(Date.parse(codeExpires)) &&
        isRunInProgress(rest)
      ) {
        this.bridgeCodes.set(rest.id, { hash: codeHash, expiresAt: codeExpires });
      }
    }
    this.stateEntries = new Map(
      Object.entries(entered ?? {}).map(([slug, keys]) => [slug, new Map(Object.entries(keys))]),
    );
  }

  /**
   * Opens the data folder. Throws `EngineLockedError` if another engine holds
   * `runtime/engine.lock`.
   */
  static async open(options: StoreOptions): Promise<Store> {
    const folder = new DataFolder(resolve(options.dataDir));
    await mkdir(folder.runtime, { recursive: true });
    const lock = acquireEngineLock(folder.lock);
    let store: Store | undefined;
    let historyOpened: History | undefined;
    // Hand edits committed before the store exists (§4.6), looked at once it does.
    const manualBeforeOpen: string[] = [];
    try {
      await mkdir(folder.projects, { recursive: true });
      await removeTempFiles(folder.root);
      const interval =
        options.commitInterval ??
        durationMs(options.global?.commit_interval ?? DEFAULT_COMMIT_INTERVAL);
      const history = await History.open({
        root: folder.root,
        interval,
        // Changes git found that nobody recorded: hand edits the watcher missed.
        onManual: (paths) => {
          if (!store) {
            manualBeforeOpen.push(...paths);
            return;
          }
          return store.processEdits(paths.map((p) => resolve(folder.root, p))).catch(() => {});
        },
      });
      historyOpened = history;
      if (await ensureGitignore(folder)) {
        history.record({ path: ".gitignore", author: "system" });
      }
      // Before anything is read: the files may change format (§4.6). What
      // changed while the engine was stopped is committed first, as `manual`.
      const migration = await migrateDataFolder(folder, options.dataFormat, {
        commitPending: async () => {
          await history.flush();
        },
      });
      if (migration.created) history.record({ path: DATA_FORMAT_FILE, author: "system" });
      const { projects, problems } = await loadProjects(folder, options);
      const report = (p: StoreProblem) => problems.push(p);
      const entered = await loadEnteredFile(folder, report);
      const records = new Map<string, ProjectRecords>();
      for (const [slug, loaded] of projects) {
        const recorded = new Map(Object.entries(entered?.[slug] ?? {}));
        records.set(slug, await loadRecords(folder, slug, loaded, recorded, report));
      }
      const runs = await loadRuns(folder, report);
      // It holds run tokens (§13.2): readable by the engine's user only.
      await chmod(folder.runs, RUNS_FILE_MODE).catch((error: unknown) => {
        if (!isNotFound(error)) throw error;
      });
      const inbox = await loadInboxFile(folder, report);
      store = new Store(folder, lock, history, projects, records, runs, inbox, options, entered);
      store.migration = migration;
      const opened = store;
      // A change of a ticket's pull request is a change of its project's ticket (§8.5).
      store.prs = await PrRecords.load(
        folder.prs,
        (project, key) => opened.changes.record({ kind: "ticket", project, key }),
        (project) => opened.loaded.has(project),
      );
      store.pauses = await Pauses.load(
        folder.pauses,
        (options.now ?? (() => new Date()))(),
        (slug) => {
          for (const p of slug === undefined ? opened.projects().map((q) => q.slug) : [slug]) {
            opened.changes.record({ kind: "project", project: p });
          }
          // Its items say that it is paused (§11).
          opened.changes.record({ kind: "inbox" });
        },
      );
      store.removals = await Removals.load(folder.removals);
      store.retired = await JsonFile.load(
        folder.retiredKeys,
        RETIRED_KEYS_FILE,
        RetiredKeysSchema,
        {},
      );
      for (const loaded of projects.values()) await store.skipRetiredKeys(loaded);
      store.accounts = await AccountMarks.load(
        folder.accounts,
        () => opened.changes.record({ kind: "accounts" }),
        // The accounts_exhausted item changed (§11).
        () => opened.changes.record({ kind: "inbox" }),
      );
      store.grants = await Grants.load(folder.grants, (project, key) =>
        opened.changes.record({ kind: "ticket", project, key }),
      );
      store.chats = await Chats.load(folder.chats, (project, id) =>
        opened.changes.record({ kind: "chat", project, id }),
      );
      store.changes.onRecord = (change) => {
        if (change.kind === "ticket") opened.settleGrant(change.project, change.key);
        else if (change.kind === "project") opened.settleGrants(change.project);
      };
      // Tickets may have changed while the engine was stopped.
      store.settleGrants();
      for (const p of problems) store.addProblem(p);
      for (const loaded of projects.values()) store.learn(loaded.texts);
      if (manualBeforeOpen.length > 0) {
        await store
          .processEdits(manualBeforeOpen.map((p) => resolve(folder.root, p)))
          .catch(() => {});
      }
      // Commit whatever changed while the engine wasn't running, as `manual`.
      history.schedule();
      if (options.watch ?? true) {
        store.watcher = store.startWatcher();
        store.runtimeWatcher = store.startRuntimeWatcher();
        // Returned once both report events, so an edit made after it is seen.
        await store.watchersReady([store.watcher, store.runtimeWatcher]);
      }
      return store;
    } catch (error) {
      // Nothing may commit in a folder this process no longer holds.
      historyOpened?.stop();
      lock.release();
      throw error;
    }
  }

  /**
   * Stops watching, commits what is pending and releases the engine lock. The
   * store can't be used afterwards.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.watchRetryTimer) clearTimeout(this.watchRetryTimer);
    try {
      await this.watcher?.close();
      await this.runtimeWatcher?.close();
      await this.grants?.written();
      await this.chats?.written();
      await this.history.close();
    } finally {
      this.lock.release();
    }
  }

  get dataDir(): string {
    return this.folder.root;
  }

  /** This engine's id: random at each start, and in `runtime/engine.lock`. */
  get engineId(): string {
    return this.lock.id;
  }

  /**
   * What the start-up check of the data format did (§4.6): the format the
   * folder was at and is at now, and the commit before the first step if one ran.
   */
  migration: MigrationResult = { from: DATA_FORMAT, to: DATA_FORMAT, kept: [] };

  /** The global config (§12.1) in use: the one the store was opened with, or the last applied. */
  get global(): GlobalConfig | undefined {
    return this.loadOptions.global;
  }

  /**
   * Drops what lapsed from a ticket's grant (§7.12, `settledGrant`). A
   * ticket that can't be loaded keeps its grant.
   */
  private settleGrant(slug: string, key: string): void {
    const grant = this.grants?.get(slug, key);
    const project = this.project(slug);
    const ticket = grant && project && this.ticket(slug, key);
    if (!grant || !project || !ticket) return;
    const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
    const settled = settledGrant(grant, ticket, category);
    if (settled !== grant) void this.grants.set(slug, key, settled);
  }

  /** {@link settleGrant} for every grant, or those of one project. */
  private settleGrants(slug?: string): void {
    for (const { project, ticket } of this.grants.all()) {
      if (slug === undefined || project === slug) this.settleGrant(project, ticket);
    }
  }

  /**
   * Uses a changed global config (§12.5): profiles, limits and the commit
   * interval apply from now on. Settings that need a restart are the
   * caller's to keep as they were.
   */
  setGlobal(global: GlobalConfig): void {
    this.loadOptions.global = global;
    if (this.loadOptions.commitInterval === undefined) {
      this.history.setInterval(durationMs(global.commit_interval ?? DEFAULT_COMMIT_INTERVAL));
    }
  }

  /**
   * The problems the projects' workflows would have with `global`'s
   * profiles (§6.4): an effect's profile removed. Empty when every workflow
   * stays valid.
   */
  workflowProblemsWith(global: GlobalConfig): WriteProblem[] {
    const problems: WriteProblem[] = [];
    for (const loaded of this.loaded.values()) {
      const { slug, workflow: _, ...settings } = loaded.project;
      try {
        const workflow = this.checkWorkflow(settings, this.texts(slug).workflow, global);
        this.checkPoolProfiles(settings, workflow, global);
      } catch (error) {
        if (!(error instanceof StoreValidationError)) throw error;
        for (const p of error.problems) {
          problems.push({ ...p, message: `project ${slug}: ${p.message}` });
        }
      }
    }
    return problems;
  }

  /**
   * The problems the projects' permission sets would have with `global`
   * (§7.12): a pre-approved set removed or given keys the project can't
   * pre-approve, a profile left without a sandbox, a `read` or `write`
   * entry that opens a project's clone. Empty when every project stays valid.
   */
  permissionProblemsWith(global: GlobalConfig): WriteProblem[] {
    const problems: WriteProblem[] = [];
    for (const loaded of this.loaded.values()) {
      const { slug } = loaded.project;
      for (const p of projectPermissionProblems(slug, loaded.project, global).errors) {
        problems.push({ message: `project ${slug}: ${p.field ? `${p.field}: ` : ""}${p.message}` });
      }
    }
    return problems;
  }

  /** The warnings of the projects' permission sets (§7.12): those that run unsandboxed. */
  permissionWarnings(global: GlobalConfig | undefined = this.loadOptions.global): WriteProblem[] {
    return this.projects().flatMap(
      (project) => projectPermissionProblems(project.slug, project, global).warnings,
    );
  }

  /** The text of a project's `project.toml` and `workflow.toml` as last read or written. */
  private texts(slug: string): { settings: string | undefined; workflow: string | null } {
    return {
      settings: this.known.get(this.folder.projectFile(slug)),
      workflow: this.known.get(this.folder.workflowFile(slug)) ?? null,
    };
  }

  /**
   * Keeps the copy of `config.toml` at `config/config.toml` (§12.5), for
   * history only: written and committed as `author` when it differs from
   * `text`, removed when `config.toml` is gone (`null`).
   */
  async writeConfigCopy(text: string | null, author: Author): Promise<void> {
    this.check();
    await this.serial(async () => {
      const path = this.folder.configCopy;
      const onDisk = await readText(path);
      if (text === null) {
        if (onDisk === undefined) return;
        await rm(path, { force: true });
        this.known.delete(path);
        this.history.record({ path: this.rel(path), author });
        return;
      }
      if (onDisk === text) return;
      await mkdir(dirname(path), { recursive: true });
      await this.putFile(path, text, author);
    });
  }

  /** Whether the global `workflow.toml` (§6.4) replaces parts of the built-in workflow. */
  get hasGlobalWorkflow(): boolean {
    return this.loadOptions.globalWorkflow != null;
  }

  /** Whether a project has its own `workflow.toml` (§6.4). */
  hasProjectWorkflow(slug: string): boolean {
    return this.get(slug).hasWorkflowFile;
  }

  /** Files that couldn't be loaded, and why, and a failing auto-commit. */
  problems(): StoreProblem[] {
    const all = [...this.found.values()].flat();
    const error = this.history.lastError;
    if (error !== undefined) {
      all.push({ path: ".git", message: `auto-commit failed: ${messageOf(error)}` });
    }
    if (this.editError !== undefined) {
      all.push({
        path: PROJECTS_DIR,
        message: `reloading hand edits failed: ${messageOf(this.editError)}`,
      });
    }
    if (this.watchError !== undefined) {
      all.push({
        path: PROJECTS_DIR,
        message: `watching for hand edits failed: ${messageOf(this.watchError)}`,
      });
    }
    const prs = this.prs?.problem();
    if (prs !== undefined) all.push({ path: this.rel(this.folder.prs), message: prs });
    const accounts = this.accounts?.problem();
    if (accounts !== undefined) {
      all.push({ path: this.rel(this.folder.accounts), message: accounts });
    }
    const grants = this.grants?.problem();
    if (grants !== undefined) all.push({ path: this.rel(this.folder.grants), message: grants });
    for (const { path, message } of this.chats?.problems() ?? []) {
      all.push({ path: `${this.rel(this.folder.chats)}/${path}`, message });
    }
    const pauses = this.pauses?.problem();
    if (pauses !== undefined) all.push({ path: this.rel(this.folder.pauses), message: pauses });
    const removals = this.removals?.problem();
    if (removals !== undefined) {
      all.push({ path: this.rel(this.folder.removals), message: removals });
    }
    if (this.retired?.invalid !== undefined) {
      all.push({
        path: RETIRED_KEYS_FILE,
        message: `${this.retired.invalid}: a new project may use the ticket numbers of a deleted one again until it is fixed and the engine restarts`,
      });
    }
    if (this.enteredError !== undefined) {
      all.push({
        path: this.rel(this.folder.entered),
        message: `recording when tickets entered their states failed: ${messageOf(this.enteredError)}`,
      });
    }
    return all;
  }

  /** Problems with one file, by its path relative to the data folder (the error badge, §5.6). */
  problemsWith(path: string): readonly StoreProblem[] {
    return this.found.get(path) ?? [];
  }

  /** Commits pending changes now instead of at the end of the interval. */
  async commit(): Promise<void> {
    await this.history.flush();
  }

  /** The loaded projects, in slug order (a project loaded later goes in its place). */
  projects(): Project[] {
    return [...this.loaded.values()]
      .map((p) => p.project)
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  }

  project(slug: string): Project | undefined {
    return this.loaded.get(slug)?.project;
  }

  /** Whether nothing may start in the project (§7.1), and since when; one being deleted counts. */
  pauseOf(slug: string): ProjectPause | undefined {
    const pause = this.pauses?.of(slug);
    if (pause !== undefined || !this.removing.has(slug)) return pause;
    return { since: this.now().toISOString(), all: false };
  }

  isRemoving(slug: string): boolean {
    return this.removing.has(slug);
  }

  /**
   * Runs the deletion of a project, one at a time per project: until it is
   * over nothing starts in it, and nothing of its tickets is followed.
   */
  async whileRemoving<T>(slug: string, work: () => Promise<T>): Promise<T> {
    if (this.removing.has(slug)) {
      throw new StoreConflictError("project_removing", `${slug} is being deleted already`, {
        project: slug,
      });
    }
    this.removing.add(slug);
    this.changes.record({ kind: "project", project: slug });
    try {
      return await work();
    } finally {
      this.removing.delete(slug);
      // Goes on as before when it wasn't deleted after all.
      this.changes.record({ kind: "project", project: slug });
    }
  }

  tickets(slug: string): Ticket[] {
    return [...this.get(slug).tickets.values()];
  }

  ticket(slug: string, key: string): Ticket | undefined {
    return this.loaded.get(slug)?.tickets.get(key);
  }

  schedules(slug: string): Schedule[] {
    return [...this.get(slug).schedules.values()];
  }

  /** Finds a ticket by key in the project its prefix belongs to (§13.3). */
  findTicket(key: string): { project: Project; ticket: Ticket } | undefined {
    const project = this.projectOfKey(key);
    const ticket = project && this.ticket(project.slug, key);
    return project && ticket ? { project, ticket } : undefined;
  }

  /** The loaded project whose key prefix `key` has, if any. */
  projectOfKey(key: string): Project | undefined {
    for (const loaded of this.loaded.values()) {
      if (keyNumber(loaded.project.key_prefix, key) !== undefined) return loaded.project;
    }
    return undefined;
  }

  /** When the ticket entered its current state, if its history says (§11). */
  enteredAt(slug: string, key: string): string | undefined {
    return this.records.get(slug)?.entered.get(key);
  }

  /**
   * A ticket's state changes, newest first, from the data folder's git
   * history and its current state (§3.1 Ticket dialog, History). Undefined
   * for a ticket that isn't loaded.
   */
  async ticketHistory(slug: string, key: string): Promise<StatusChange[] | undefined> {
    const ticket = this.ticket(slug, key);
    if (ticket === undefined) return undefined;
    const path = `${PROJECTS_DIR}/${slug}/${TICKETS_DIR}/${key}.md`;
    const entry = this.stateEntries.get(slug)?.get(key);
    const entered = entry?.status === ticket.status ? entry.at : undefined;
    return statusHistory(this.folder, slug, ticket, this.history.pendingAuthors(path), entered);
  }

  /** The project's review rounds (§5.4), by ticket and round. */
  reviews(slug: string): Review[] {
    this.get(slug);
    return [...(this.records.get(slug)?.reviews ?? [])];
  }

  /**
   * Stores a ticket's next review round as `reviews/<KEY>/round-<n>.json`
   * (§5.4, §8.2) and commits it as `author`. The round is one after the
   * highest the ticket has, counting files on disk that aren't valid, so a
   * round is never written over; `build` makes the review for it, and
   * throws to refuse.
   */
  async addReview(
    slug: string,
    key: string,
    build: (round: number) => Review,
    author: Author,
  ): Promise<Review> {
    this.check();
    this.get(slug);
    return this.serial(async () => {
      const records = this.records.get(slug);
      if (!records) throw new UnknownProjectError(slug);
      const dir = this.folder.ticketReviews(slug, key);
      let round = 0;
      for (const r of records.reviews) if (r.ticket === key && r.round > round) round = r.round;
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const n = Number(ROUND_FILE.exec(name)?.[1] ?? 0);
        if (n > round) round = n;
      }
      const review = ReviewSchema.parse(build(round + 1));
      if (review.ticket !== key || review.round !== round + 1) {
        throw new Error(
          `a review of ${key} round ${round + 1} can't be ${review.ticket} round ${review.round}`,
        );
      }
      await mkdir(dir, { recursive: true });
      await this.putFile(
        this.folder.review(slug, key, review.round),
        `${JSON.stringify(review, null, 2)}\n`,
        author,
      );
      records.reviews = [...records.reviews, review].sort((a, b) =>
        a.ticket < b.ticket ? -1 : a.ticket > b.ticket ? 1 : a.round - b.round,
      );
      this.changes.record({ kind: "ticket", project: slug, key });
      return review;
    });
  }

  /** The project's human decisions (§5.4, §8.4), by ticket and number. */
  decisions(slug: string): Decision[] {
    this.get(slug);
    return [...(this.records.get(slug)?.decisions ?? [])];
  }

  /**
   * Moves a ticket by a person's decision and stores the decision as
   * `reviews/<KEY>/decision-<n>.json` (§5.4, §8.4), as one write committed as
   * `author`: `change` makes the ticket's new version from the current one
   * (a pending hand edit handled first, §5.6), or throws to refuse, and
   * `build` makes the decision from its number and the ticket before and
   * after. The decision file is written first, so a decision is never lost
   * while its move is kept. The number is one after the highest the ticket
   * has, counting files on disk that aren't valid, so a decision is never
   * written over. Throws as {@link updateTicket} does.
   */
  async decideTicket(
    slug: string,
    key: string,
    change: (current: Ticket) => Ticket,
    build: (number: number, before: Ticket, after: Ticket) => Decision,
    author: Author,
  ): Promise<{ ticket: Ticket; decision: Decision }> {
    this.check();
    this.get(slug);
    return this.serial(async () => {
      await this.handleTicketEdits(slug, key);
      const current = this.get(slug).tickets.get(key);
      if (!current) {
        const path = this.folder.ticket(slug, key);
        if (this.deletedByHand.has(path)) throw new DeletedTicketError(this.rel(path));
        throw new UnknownTicketError(slug, key);
      }
      const next = change(current);
      if (next.key !== key) throw new Error(`a ticket's key can't change (${key} → ${next.key})`);
      const records = this.records.get(slug);
      if (!records) throw new UnknownProjectError(slug);
      const dir = this.folder.ticketReviews(slug, key);
      let number = 0;
      for (const d of records.decisions)
        if (d.ticket === key && d.number > number) number = d.number;
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const n = Number(DECISION_FILE.exec(name)?.[1] ?? 0);
        if (n > number) number = n;
      }
      const decision = DecisionSchema.parse(build(number + 1, current, next));
      if (decision.ticket !== key || decision.number !== number + 1) {
        throw new Error(
          `decision ${number + 1} of ${key} can't be ${decision.ticket}'s decision ${decision.number}`,
        );
      }
      await mkdir(dir, { recursive: true });
      await this.putFile(
        this.folder.decision(slug, key, decision.number),
        `${JSON.stringify(decision, null, 2)}\n`,
        author,
      );
      records.decisions = [...records.decisions, decision].sort(byTicketAndNumber);
      await this.putTicket(slug, next, author);
      return { ticket: next, decision };
    });
  }

  /** The project's fix requests from pull requests (§5.4, §8.5), by ticket and number. */
  fixRequests(slug: string): FixRequest[] {
    this.get(slug);
    return [...(this.records.get(slug)?.fixes ?? [])];
  }

  /**
   * Stores a fix request from the ticket's pull request as
   * `reviews/<KEY>/fix-<n>.json` (§5.4, §8.5), committed as `author`:
   * `build` makes it from its number, one after the highest the ticket has,
   * counting files on disk that aren't valid, so none is written over.
   */
  async addFixRequest(
    slug: string,
    key: string,
    build: (number: number) => FixRequest,
    author: Author,
  ): Promise<FixRequest> {
    this.check();
    this.get(slug);
    return this.serial(async () => {
      const records = this.records.get(slug);
      if (!records) throw new UnknownProjectError(slug);
      const dir = this.folder.ticketReviews(slug, key);
      let number = 0;
      for (const f of records.fixes) if (f.ticket === key && f.number > number) number = f.number;
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const n = Number(FIX_FILE.exec(name)?.[1] ?? 0);
        if (n > number) number = n;
      }
      const fix = FixRequestSchema.parse(build(number + 1));
      if (fix.ticket !== key || fix.number !== number + 1) {
        throw new Error(
          `fix request ${number + 1} of ${key} can't be ${fix.ticket}'s fix request ${fix.number}`,
        );
      }
      await mkdir(dir, { recursive: true });
      await this.putFile(
        this.folder.fix(slug, key, fix.number),
        `${JSON.stringify(fix, null, 2)}\n`,
        author,
      );
      records.fixes = [...records.fixes, fix].sort(byTicketAndNumber);
      this.changes.record({ kind: "ticket", project: slug, key });
      return fix;
    });
  }

  /** The project's drafts (§9.1). */
  drafts(slug: string): Draft[] {
    this.get(slug);
    return [...(this.records.get(slug)?.drafts ?? [])];
  }

  /** A draft by id, in any project (§9.1, §13.3). */
  draft(id: string): Draft | undefined {
    for (const records of this.records.values()) {
      const draft = records.drafts.find((d) => d.id === id);
      if (draft) return draft;
    }
    return undefined;
  }

  /** Every run record (§7.8), of all projects. */
  runs(): Run[] {
    return [...this.runList];
  }

  /** A run record by id. */
  run(id: string): Run | undefined {
    return this.runList.find((r) => r.id === id);
  }

  /**
   * The unfinished run a run token belongs to (§13.2), or `undefined`: a
   * token is refused once its run ends, and accepted again if the run goes on
   * (§7.8).
   */
  runOfToken(token: string): Run | undefined {
    const id = this.tokenRuns.get(tokenHash(token));
    const run = id === undefined ? undefined : this.run(id);
    return run && isRunInProgress(run) ? run : undefined;
  }

  /**
   * Records a new run or a run's new version in `runtime/runs.jsonl` (§7.8),
   * appending one line. `token` grants a run token to an unfinished run; a
   * run that has ended loses its token (§13.2). An omac run gets a one-time
   * bridge code instead, from {@link grantBridgeCode}. Records a change of
   * the run's ticket, or its chat (§9.3), for the change feed: they show the run.
   */
  async writeRun(run: Run, options: { token?: string } = {}): Promise<Run> {
    this.check();
    const parsed = RunSchema.parse(withoutToken(run));
    return this.serial(async () => {
      await this.putRun(parsed, options.token);
      return parsed;
    });
  }

  /**
   * Gives an unfinished omac run its one-time bridge code (§7.9), spendable
   * until `expiresAt`, replacing any code it had; {@link exchangeBridgeCode}
   * turns it into the run's token. Kept as a hash, like run tokens. Does
   * nothing for a run that has ended or that the store doesn't know.
   */
  async grantBridgeCode(id: string, code: string, expiresAt: Date): Promise<void> {
    this.check();
    await this.serial(async () => {
      const run = this.run(id);
      if (!run || !isRunInProgress(run)) return;
      this.bridgeCodes.set(id, { hash: tokenHash(code), expiresAt: expiresAt.toISOString() });
      await this.putRun(run, undefined);
    });
  }

  /**
   * Spends an omac run's one-time bridge code (§7.9, `POST
   * /v1/runs/:id/bridge`): grants the run a new run token and returns it.
   * Throws {@link BridgeCodeRefusedError} for a run that isn't unfinished, a
   * wrong or spent code, or one that has expired, with the same message
   * every time: the caller isn't authenticated, so a refusal mustn't tell
   * whether the run exists or still holds a code (§13.2). A code works once,
   * also when two exchanges race. `check` runs once the code is found good
   * and unexpired, and before it is spent; whatever it throws refuses the exchange and
   * leaves the code as it was. What it returns is the sidecar's contract
   * (§4.6), which is kept on the run.
   */
  async exchangeBridgeCode(
    id: string,
    code: string,
    now: Date,
    token: string,
    check?: () => number | undefined,
  ): Promise<Run> {
    this.check();
    return this.serial(async () => {
      const run = this.run(id);
      const held = this.bridgeCodes.get(id);
      const given = Buffer.from(tokenHash(code), "hex");
      if (
        !run ||
        !isRunInProgress(run) ||
        held === undefined ||
        !timingSafeEqual(given, Buffer.from(held.hash, "hex"))
      ) {
        throw new BridgeCodeRefusedError();
      }
      if (now.getTime() > Date.parse(held.expiresAt)) {
        // An expired code is spent and refused like any other bad code,
        // before the contract is looked at (§4.6).
        this.bridgeCodes.delete(id);
        await this.putRun(run, undefined);
        throw new BridgeCodeRefusedError();
      }
      const contract = check?.();
      // Spent from here on, whatever comes next.
      this.bridgeCodes.delete(id);
      const connected = contract === undefined ? run : { ...run, bridge_contract: contract };
      await this.putRun(connected, token);
      return connected;
    });
  }

  /** Whether an omac run still has a bridge code to spend: its sidecar is starting (§7.9). */
  awaitsBridge(now: Date): boolean {
    for (const code of this.bridgeCodes.values()) {
      if (now.getTime() <= Date.parse(code.expiresAt)) return true;
    }
    return false;
  }

  /**
   * Changes a run in one turn of the store's queue, so changes made at the
   * same time (the dispatcher, a submission, the run tracker) don't undo each
   * other. `change` gets the current run and returns the new one, or
   * `undefined` to leave it. Throws for a run the store doesn't know.
   */
  async updateRun(id: string, change: (current: Run) => Run | undefined): Promise<Run> {
    this.check();
    return this.serial(async () => {
      const current = this.run(id);
      if (!current) throw new Error(`no run ${id}`);
      const next = change(current);
      if (next === undefined) return current;
      if (next.id !== id) throw new Error(`a run's id can't change (${id} → ${next.id})`);
      const parsed = RunSchema.parse(withoutToken(next));
      await this.putRun(parsed, undefined);
      return parsed;
    });
  }

  /** Inside the queue: appends the run to `runtime/runs.jsonl` and keeps its token. */
  private async putRun(run: Run, token: string | undefined): Promise<void> {
    const kept = keepsToken(run)
      ? token !== undefined
        ? tokenHash(token)
        : this.runTokens.get(run.id)
      : undefined;
    if (!isRunInProgress(run)) this.bridgeCodes.delete(run.id);
    const code = this.bridgeCodes.get(run.id);
    const line = `${JSON.stringify({
      ...run,
      ...(kept !== undefined ? { [TOKEN_HASH_FIELD]: kept } : {}),
      ...(code !== undefined
        ? { [BRIDGE_CODE_HASH_FIELD]: code.hash, [BRIDGE_CODE_EXPIRES_FIELD]: code.expiresAt }
        : {}),
    })}\n`;
    await appendFile(this.folder.runs, line, { mode: RUNS_FILE_MODE });
    const index = this.runList.findIndex((r) => r.id === run.id);
    const before = this.runList[index]?.state;
    if (index === -1) this.runList.push(run);
    else this.runList[index] = run;
    const previous = this.runTokens.get(run.id);
    if (previous !== undefined && previous !== kept) {
      this.runTokens.delete(run.id);
      this.tokenRuns.delete(previous);
    }
    if (kept !== undefined) this.grantHash(run.id, kept);
    if (run.ticket !== null) {
      this.changes.record({ kind: "ticket", project: run.project, key: run.ticket });
    } else if (run.chat !== undefined) {
      this.changes.record({ kind: "chat", project: run.project, id: run.chat });
      // Its `agent_blocked` item comes or goes (§11).
      if ((before === "blocked") !== (run.state === "blocked")) {
        this.changes.record({ kind: "inbox" });
      }
    } else if (raisesItem(before) || raisesItem(run.state)) {
      // A planning run has no ticket to name: its item comes or goes (§11).
      this.changes.record({ kind: "inbox" });
    }
  }

  private grantHash(id: string, hash: string): void {
    this.runTokens.set(id, hash);
    this.tokenRuns.set(hash, id);
  }

  /** Notices and dismissals from `runtime/inbox.json` (§11); empty if the file is invalid. */
  inbox(): InboxFile {
    return this.inboxFile ?? { notices: [], dismissed: [] };
  }

  /** Whether `runtime/inbox.json` could be read; an invalid one is never written. */
  get inboxReadable(): boolean {
    return this.inboxFile !== undefined;
  }

  /**
   * Replaces `runtime/inbox.json`. Refused while the file on disk is invalid,
   * so a hand-made mistake is reported instead of overwritten.
   */
  async writeInbox(inbox: InboxFile): Promise<void> {
    await this.updateInbox(() => inbox);
  }

  /**
   * Changes `runtime/inbox.json` in one turn of the store's queue, so changes
   * made at the same time don't undo each other. `change` gets the current
   * file and returns the new one, or `undefined` to leave it as it is.
   * Refused while the file on disk is invalid.
   */
  async updateInbox(
    change: (current: InboxFile) => InboxFile | undefined | Promise<InboxFile | undefined>,
  ): Promise<InboxFile> {
    this.check();
    return this.serial(async () => {
      if (this.inboxFile === undefined) {
        throw new StoreConflictError(
          "invalid_file",
          "runtime/inbox.json is invalid; fix or remove it first",
          { path: this.rel(this.folder.inbox) },
        );
      }
      const next = await change(this.inboxFile);
      if (next !== undefined) await this.putInbox(withoutProjects(next, this.removed));
      return this.inboxFile;
    });
  }

  /** Inside the queue: writes `runtime/inbox.json`. */
  private async putInbox(inbox: InboxFile): Promise<void> {
    await writeFileAtomic(this.folder.inbox, `${JSON.stringify(inbox, null, 2)}\n`);
    this.inboxFile = inbox;
    // Open views reload the inbox (§13.1): a dismissal, a notice or a prune.
    this.changes.record({ kind: "inbox" });
  }

  /**
   * Whether a notice's ticket was deleted: its file is gone. Keys are never
   * reused (§5.2), so such a notice can never hold again. A ticket whose file
   * exists but can't be loaded isn't deleted.
   */
  async isDeleted(notice: Pick<InboxNotice, "project" | "ticket">): Promise<boolean> {
    if (notice.ticket === null) return false;
    try {
      await access(this.folder.ticket(notice.project, notice.ticket));
      return false;
    } catch (error) {
      if (isNotFound(error)) return true;
      throw error;
    }
  }

  /** Assigns the project's next ticket key; it is never handed out again. */
  async nextKey(slug: string, author: Author): Promise<TicketKey> {
    this.check();
    this.get(slug);
    return this.serial(async () => {
      const project = this.get(slug);
      const key = await project.counter.next();
      this.counterWritten(project, key, author);
      return key;
    });
  }

  /**
   * Writes a ticket's file atomically. An existing file's comments and layout
   * are kept (§5.2): its current text on disk is the base for the new one.
   *
   * A hand edit of the file that hasn't been handled yet is handled first
   * (§5.6). Throws {@link InvalidFileError} if the file on disk is invalid,
   * and {@link DeletedTicketError} if it was deleted by hand.
   */
  async writeTicket(slug: string, ticket: Ticket, author: Author): Promise<void> {
    this.check();
    this.checkPrefix(slug, ticket.key);
    await this.serial(async () => {
      await this.handleTicketEdits(slug, ticket.key);
      await this.putTicket(slug, ticket, author);
    });
  }

  /**
   * Creates a ticket with the project's next key, in one turn of the queue.
   * `make` builds it from the key it will get, and may throw to refuse it
   * (for example, an invalid field); the key is then not used up.
   *
   * A ticket file already at the next key (made by hand, and not handled yet)
   * is handled first and keeps its key (§5.2, §5.6): the new ticket takes the
   * next free one, so a hand-made file is never overwritten.
   */
  async createTicket(
    slug: string,
    make: (key: TicketKey) => Ticket,
    author: Author,
  ): Promise<Ticket> {
    this.check();
    this.get(slug);
    return this.serial(async () => {
      const project = this.get(slug);
      await this.skipTakenKeys(project);
      const ticket = make(`${project.project.key_prefix}-${project.counter.current + 1}`);
      const key = await project.counter.next();
      this.counterWritten(project, key, author);
      if (ticket.key !== key) throw new Error(`the new ticket's key is ${key}, not ${ticket.key}`);
      await this.putTicket(slug, ticket, author);
      return ticket;
    });
  }

  /**
   * Inside the queue: raises the counter past ticket files that already exist
   * at the next key. Each is handled as a hand edit (§5.6), which raises the
   * counter for a valid file; an invalid one's key is taken as used, too.
   */
  private async skipTakenKeys(project: LoadedProject): Promise<void> {
    for (;;) {
      const key = `${project.project.key_prefix}-${project.counter.current + 1}`;
      const path = this.folder.ticket(project.project.slug, key);
      if (!(await exists(path))) return;
      await this.applyEdits([path]);
      await this.observeKey(project, key, "manual");
    }
  }

  /**
   * Changes a ticket in one turn of the queue: `change` gets the ticket as it
   * is now (a pending hand edit handled first, §5.6) and returns the new
   * version, or throws to refuse. Throws {@link DeletedTicketError} for a
   * ticket whose file was deleted by hand (the deletion handled first if it
   * is pending), {@link UnknownTicketError} for any other ticket that isn't
   * loaded, and the errors of {@link writeTicket}.
   */
  async updateTicket(
    slug: string,
    key: string,
    change: (current: Ticket) => Ticket,
    author: Author,
  ): Promise<Ticket> {
    this.check();
    this.get(slug);
    return this.serial(async () => {
      await this.handleTicketEdits(slug, key);
      const current = this.get(slug).tickets.get(key);
      if (!current) {
        const path = this.folder.ticket(slug, key);
        if (this.deletedByHand.has(path)) throw new DeletedTicketError(this.rel(path));
        throw new UnknownTicketError(slug, key);
      }
      const next = change(current);
      if (next.key !== key) throw new Error(`a ticket's key can't change (${key} → ${next.key})`);
      await this.putTicket(slug, next, author);
      return next;
    });
  }

  /**
   * Creates a project (§12.2): its folder and `project.toml`, then loads it.
   * Refused if the slug isn't an id, the folder exists, the settings are
   * invalid or another project uses the key prefix.
   */
  async createProject(slug: string, config: ProjectConfig, author: Author): Promise<Project> {
    this.check();
    if (!ID_PATTERN.test(slug)) {
      throw new StoreValidationError("invalid_project", "invalid project slug", [
        { field: "slug", message: "must be lower-case letters, digits, '-' or '_'" },
      ]);
    }
    return this.serial(async () => {
      const dir = this.folder.project(slug);
      if (this.loaded.has(slug) || (await exists(dir))) {
        throw new StoreConflictError("project_exists", `project ${slug} already exists`, {
          project: slug,
        });
      }
      const text = serialiseProjectConfig(this.checkSettings(slug, config, null));
      this.removed.delete(slug);
      await mkdir(dir, { recursive: true });
      await this.putFile(this.folder.projectFile(slug), text, author);
      await this.reloadProject(slug);
      const project = this.loaded.get(slug)?.project;
      if (!project) throw new Error(`project ${slug} was written but couldn't be loaded`);
      return project;
    });
  }

  /**
   * Inside the queue: a deleted project's ticket numbers aren't used again
   * by one with its key prefix (§5.2), whose tickets would else meet the
   * branches, pull requests and issues the old ones left.
   */
  private async skipRetiredKeys(project: LoadedProject): Promise<void> {
    const prefix = project.project.key_prefix;
    const last = this.retired.value[prefix];
    if (last) await this.observeKey(project, `${prefix}-${last}`, "system");
  }

  /** Throws unless every file a deletion changes can be written (§5.6). */
  requireRemovable(): void {
    const unusable = [
      [this.folder.inbox, this.inboxFile === undefined],
      [this.folder.entered, !this.enteredReadable],
      [this.folder.prs, !this.prs.readable],
      [this.folder.grants, !this.grants.readable],
      [this.folder.pauses, this.pauses.problem() !== undefined],
      [this.folder.removals, this.removals.problem() !== undefined],
      [this.folder.retiredKeys, this.retired.invalid !== undefined],
    ] as const;
    for (const [path, isUnusable] of unusable) {
      if (!isUnusable) continue;
      const file = this.rel(path);
      throw new StoreConflictError(
        "invalid_file",
        `${file} is invalid, so the project can't be taken out of it; fix or remove it first`,
        { path: file },
      );
    }
  }

  /**
   * Deletes a project (§7.1): its folder, in one commit, and its records in
   * `runtime/`. What was changed before is committed first, so the record's
   * `before` has the project as it was; the record is in
   * `runtime/removals.json` before anything goes. `describe` says what of a
   * run is to be cleaned up on its node.
   */
  async removeProject(
    slug: string,
    describe: (run: Run) => RemovalRecord["runs"][number],
  ): Promise<RemovalRecord> {
    this.check();
    this.requireRemovable();
    return this.finishRemoval(await this.recordRemoval(slug, describe));
  }

  /** Goes on with a deletion that is written down, also one an engine stop cut short. */
  async finishRemoval(record: RemovalRecord): Promise<RemovalRecord> {
    this.check();
    const slug = record.project;
    await this.serial(async () => {
      const loaded = this.loaded.get(slug);
      if (loaded) await this.retireKeys(loaded);
      const dir = this.folder.project(slug);
      const files = await filesIn(dir);
      await rm(dir, { recursive: true, force: true });
      for (const path of files) this.history.record({ path: this.rel(path), author: "human" });
      await this.forgetProject(slug);
    });
    const cleaning: RemovalRecord = { ...record, stage: "cleaning" };
    await this.removals.put(cleaning);
    this.changes.record({ kind: "project", project: slug });
    // A commit that fails is tried again with the next one; the files are gone already.
    await this.history
      .flush({ subject: `Delete project ${slug}`, folder: `${PROJECTS_DIR}/${slug}` })
      .catch(() => {});
    return cleaning;
  }

  /** Commits the project as it is, and writes down that it is about to go. */
  private async recordRemoval(
    slug: string,
    describe: (run: Run) => RemovalRecord["runs"][number],
  ): Promise<RemovalRecord> {
    const folder = `${PROJECTS_DIR}/${slug}`;
    for (let tries = 0; ; tries++) {
      // Not in the store's queue: what it finds edited by hand is handled there.
      await this.history.flush();
      const record = await this.serial(async () => {
        const project = this.get(slug).project;
        const changed = await git(this.folder.root, [
          "status",
          "--porcelain",
          "--untracked-files=all",
          "--",
          folder,
        ]);
        const before = changed.trim() === "" ? await headCommit(this.folder.root) : null;
        if (before === null) return undefined;
        const entry: RemovalRecord = {
          project: slug,
          key_prefix: project.key_prefix,
          at: this.now().toISOString(),
          stage: "removing",
          before,
          runs: this.runList.filter((r) => r.project === slug).map(describe),
        };
        await this.removals.put(entry);
        return entry;
      });
      if (record !== undefined) return record;
      if (tries >= 5) {
        throw new StoreConflictError(
          "project_changing",
          `${folder} keeps changing, so it can't be kept in the history; try again`,
          { project: slug },
        );
      }
    }
  }

  /** Inside the queue: writes down the highest number of the project's key prefix. */
  private async retireKeys({ project, counter }: LoadedProject): Promise<void> {
    const changed = await this.retired.change((keys) => ({
      ...keys,
      [project.key_prefix]: Math.max(keys[project.key_prefix] ?? 0, counter.current),
    }));
    if (changed) this.history.record({ path: RETIRED_KEYS_FILE, author: "human" });
  }

  /** Inside the queue: takes a project whose folder is gone out of memory and `runtime/`. */
  private async forgetProject(slug: string): Promise<void> {
    this.loaded.delete(slug);
    this.records.delete(slug);
    this.removed.add(slug);
    const dir = this.folder.project(slug);
    const isInside = (path: string) => path === dir || path.startsWith(`${dir}${sep}`);
    for (const path of [...this.known.keys()]) if (isInside(path)) this.known.delete(path);
    for (const path of [...this.deletedByHand]) if (isInside(path)) this.deletedByHand.delete(path);
    this.found.delete(this.rel(dir));
    this.clearProblems(`${this.rel(dir)}/`);

    await this.forgetRuns(slug);
    if (this.stateEntries.delete(slug)) await this.writeEntered();
    if (this.inboxFile) {
      const left = withoutProjects(this.inboxFile, new Set([slug]));
      if (left !== this.inboxFile) await this.putInbox(left);
    }
    await this.prs.forget(slug);
    await this.grants.forget(slug);
    await this.chats.removeProject(slug);
    this.accounts.forget(slug);
    await this.pauses.resume(slug);
  }

  /** Inside the queue: drops a project's runs and their tokens, here and in `runtime/runs.jsonl`. */
  private async forgetRuns(slug: string): Promise<void> {
    const text = await readText(this.folder.runs);
    if (text !== undefined) {
      const left = text.split("\n").filter((line) => projectOfRunLine(line) !== slug);
      await writeFileAtomic(this.folder.runs, left.join("\n"), RUNS_FILE_MODE);
    }
    for (const run of this.runList.filter((r) => r.project === slug)) {
      this.runList.splice(this.runList.indexOf(run), 1);
      const token = this.runTokens.get(run.id);
      if (token !== undefined) this.tokenRuns.delete(token);
      this.runTokens.delete(run.id);
      this.bridgeCodes.delete(run.id);
    }
  }

  /**
   * Changes a project's settings (§12.2, §12.5) to what `change` makes of
   * the current ones, given with the file's text. Only the settings that
   * differ are written: the rest of `project.toml` keeps its comments, order
   * and layout. Refused if they are invalid, would make the workflow invalid
   * (an effect's profile removed), or change the key prefix, which names
   * every ticket file; `change` may refuse too (a stale version, a missing
   * confirmation). With `dryRun`, nothing is written.
   */
  async writeProjectSettings(
    slug: string,
    change: (current: ProjectConfig, text: string) => ProjectConfig,
    author: Author,
    options: { dryRun?: boolean } = {},
  ): Promise<ProjectSettingsWrite> {
    this.check();
    this.get(slug);
    return this.serial(async () => {
      const path = this.folder.projectFile(slug);
      await this.handleProjectEdits(slug);
      const { slug: _, workflow: __, ...current } = this.get(slug).project;
      const before = this.known.get(path) ?? (await readText(path)) ?? "";
      const next = change(current, before);
      if (next.key_prefix !== current.key_prefix) {
        throw new StoreValidationError("invalid_settings", "the key prefix can't change", [
          { field: "key_prefix", message: "the key prefix names every ticket and can't change" },
        ]);
      }
      const valid = this.checkSettings(slug, next, this.texts(slug).workflow);
      const { text, rewritten } = editTomlReport(before, valid as Record<string, unknown>);
      if (options.dryRun || text === before) {
        return { project: this.get(slug).project, before, text, rewritten, previous: current };
      }
      await this.putFile(path, text, author);
      await this.reloadProject(slug);
      return { project: this.get(slug).project, before, text, rewritten, previous: current };
    });
  }

  /**
   * The text of a project's `project.toml` (§12.5), after reading a hand
   * edit of it not yet seen, so its version is the file's. While the file is
   * invalid on disk, the text of the settings in use.
   */
  async projectText(slug: string): Promise<string | undefined> {
    this.check();
    this.get(slug);
    await this.serial(async () => {
      try {
        await this.handleProjectEdits(slug);
      } catch (error) {
        if (!(error instanceof InvalidFileError)) throw error;
      }
    });
    return this.texts(slug).settings;
  }

  /**
   * Replaces a project's `workflow.toml` (§6.4) after validating the
   * effective workflow it makes. Tickets in states the new workflow doesn't
   * have move where `chosen` says for their state (the workflow editor's
   * choice, §3.1), else to its first `todo` state, as `system`, each with a
   * `state_removed` notice raised at `now`; the moves are returned. A chosen
   * move from a state the workflow still has, or to one it doesn't, is an
   * `invalid_workflow`. When `chosen` is given, every state taken away that
   * tickets are in must have a move: a ticket that got into one after the
   * editor last looked isn't moved where nobody chose, the write is refused
   * with an `unplaced_tickets` conflict naming the states and their tickets.
   * Refused while `runtime/inbox.json` is invalid if tickets would move,
   * since their notices couldn't be written (§5.6).
   */
  async writeWorkflow(
    slug: string,
    file: WorkflowFile,
    author: Author,
    now: Date,
    chosen?: ChosenMoves,
  ): Promise<StateMove[]> {
    const picked = chosen ?? {};
    this.check();
    this.get(slug);
    return this.serial(async () => {
      await this.handleProjectEdits(slug);
      const { slug: _, workflow: __, ...settings } = this.get(slug).project;
      const text = serialiseWorkflowFile(file);
      const workflow = this.checkWorkflow(settings, text);
      // A workflow's effects decide which profiles run the project's code, so a
      // write can leave it unsandboxed and break a pre-approval (§7.12, D130).
      const permissions = projectPermissionProblems(
        slug,
        { ...settings, workflow },
        this.loadOptions.global,
      );
      if (permissions.errors.length > 0) {
        throw new StoreValidationError(
          "invalid_workflow",
          "the project's permission sets can't be used with this workflow",
          permissions.errors,
        );
      }
      // The workflow names the profiles that implement and review (§7.11).
      this.checkPoolProfiles(settings, workflow);
      const wrong = checkChosenMoves(picked, workflow);
      if (wrong.length > 0) {
        throw new StoreValidationError(
          "invalid_workflow",
          "the ticket moves are invalid",
          wrong.map((p) => ({ field: p.path, message: p.message })),
        );
      }
      // The check below sees the tickets as they are: pending hand edits first.
      if (chosen !== undefined) await this.applyEdits([this.folder.tickets(slug)]);
      const tickets = [...this.get(slug).tickets.values()];
      if (chosen !== undefined) {
        const unplaced = new Map<string, string[]>();
        for (const move of remapTickets(tickets, workflow, picked)) {
          if (Object.hasOwn(picked, move.from)) continue;
          unplaced.set(move.from, [...(unplaced.get(move.from) ?? []), move.key]);
        }
        if (unplaced.size > 0) {
          const states = Object.fromEntries(unplaced);
          throw new StoreConflictError(
            "unplaced_tickets",
            `tickets are in states the workflow takes away, with no place chosen for them: ${[
              ...unplaced.keys(),
            ].join(", ")}`,
            {
              states,
              problems: [...unplaced].map(([state, keys]) => ({
                field: `moves.${state}`,
                message: `${keys.join(", ")} ${keys.length === 1 ? "is" : "are"} in ${state}: choose where ${keys.length === 1 ? "it goes" : "they go"}`,
              })),
            },
          );
        }
      }
      if (this.inboxFile === undefined && remapTickets(tickets, workflow, picked).length > 0) {
        throw new StoreConflictError(
          "invalid_file",
          "runtime/inbox.json is invalid, so the notices of the tickets this moves can't be written; fix or remove it first",
          { path: this.rel(this.folder.inbox) },
        );
      }
      await this.putFile(this.folder.workflowFile(slug), text, author);
      await this.reloadProject(slug);
      return this.remapProject(slug, now, picked);
    });
  }

  /**
   * Moves every loaded ticket whose state its project's workflow no longer
   * has to the first `todo` state, as `system`, with a `state_removed`
   * notice raised at `now` (§6.4). The engine calls it at start-up, for
   * workflow files changed while it was stopped; hand edits of a workflow
   * while it runs are remapped as they are reloaded. Nothing moves while
   * `runtime/inbox.json` is invalid, since the notices couldn't be written;
   * the tickets stay in their unknown state until a later start or edit.
   */
  async remapRemovedStates(now: Date): Promise<StateMove[]> {
    this.check();
    return this.serial(async () => {
      const moved: StateMove[] = [];
      for (const slug of [...this.loaded.keys()])
        moved.push(...(await this.remapProject(slug, now)));
      return moved;
    });
  }

  /**
   * Inside the queue: moves a project's tickets in states its workflow
   * doesn't have (§6.4) and writes their notices. Tickets whose file is
   * invalid or deleted by hand stay as they are. Does nothing while
   * `runtime/inbox.json` is invalid.
   */
  private async remapProject(
    slug: string,
    now: Date,
    chosen: ChosenMoves = {},
  ): Promise<StateMove[]> {
    const project = this.loaded.get(slug);
    if (!project || this.inboxFile === undefined) return [];
    const moves = remapTickets([...project.tickets.values()], project.project.workflow, chosen);
    if (moves.length === 0) return [];
    const at = now.toISOString();
    const done: StateMove[] = [];
    for (const candidate of moves) {
      try {
        // A pending hand edit comes first, and the move is decided from what
        // it left: it may have moved the ticket into a state the new
        // workflow has, or deleted it.
        await this.handleTicketEdits(slug, candidate.key);
        const ticket = this.get(slug).tickets.get(candidate.key);
        if (!ticket) continue;
        const move = remapTickets([ticket], project.project.workflow, chosen)[0];
        if (!move) continue;
        await this.putTicket(slug, { ...ticket, status: move.to, updated: at }, "system");
        done.push(move);
      } catch (error) {
        // A ticket whose file is invalid or was deleted by hand stays as it is.
        if (error instanceof InvalidFileError || error instanceof DeletedTicketError) continue;
        throw error;
      }
    }
    if (done.length > 0 && this.inboxFile !== undefined) {
      const notices: InboxNotice[] = done.map((move) => ({
        kind: move.kind,
        project: slug,
        ticket: move.key,
        status: move.to,
        reason: move.reason,
        since: at,
      }));
      const inbox = this.inboxFile;
      await this.putInbox({ ...inbox, notices: [...(inbox.notices ?? []), ...notices] });
    }
    return done;
  }

  /**
   * Writes a new draft (§9.1), `drafts/<id>.json`. Refused with a 409
   * `draft_exists` if a draft with its id exists in any project, or a file
   * at its path (a hand edit is handled first, §5.6).
   */
  async createDraft(draft: Draft, author: Author): Promise<Draft> {
    this.check();
    const slug = draft.project;
    this.get(slug);
    checkDraftId(draft.id);
    return this.serial(async () => {
      const path = this.folder.draft(slug, draft.id);
      await this.applyEdits([path]);
      if (this.draft(draft.id) || (await exists(path))) {
        throw new StoreConflictError("draft_exists", `draft ${draft.id} already exists`, {
          draft: draft.id,
        });
      }
      await mkdir(this.folder.drafts(slug), { recursive: true });
      await this.putFile(path, `${JSON.stringify(draft, null, 2)}\n`, author);
      const records = this.records.get(slug);
      if (records)
        records.drafts = [...records.drafts, draft].sort((a, b) => (a.id < b.id ? -1 : 1));
      this.changes.record({ kind: "draft", project: slug, id: draft.id });
      return draft;
    });
  }

  /**
   * Deletes a draft's file, even one that is invalid on disk (Discard, §9.1).
   * Throws {@link UnknownDraftError} if there is neither a loaded draft nor a
   * file.
   */
  async deleteDraft(slug: string, id: string, author: Author): Promise<void> {
    this.check();
    this.get(slug);
    checkDraftId(id);
    await this.serial(async () => {
      const path = this.folder.draft(slug, id);
      await this.applyEdits([path]);
      const records = this.records.get(slug);
      if (!records?.drafts.some((d) => d.id === id) && !(await exists(path))) {
        throw new UnknownDraftError(id);
      }
      await this.removeDraft(slug, id, author);
    });
  }

  /**
   * Accepts a draft (§9.1) in one turn of the queue: `accept` gets the draft
   * as it is now (a pending hand edit handled first, §5.6) and says how many
   * tickets it makes; `make` builds them from the keys they will get, and
   * may throw to refuse (no key is then used up). The tickets are written
   * in order, then the draft's file is deleted. A write that fails takes
   * back the tickets written before it, and the draft stays, so a retry
   * can't make them twice. Throws
   * {@link UnknownDraftError} for a draft that isn't loaded and
   * {@link InvalidFileError} for one whose file is invalid on disk.
   */
  async acceptDraft(
    slug: string,
    id: string,
    accept: (draft: Draft) => { count: number; make: (keys: TicketKey[]) => Ticket[] },
    author: Author,
  ): Promise<Ticket[]> {
    this.check();
    this.get(slug);
    checkDraftId(id);
    return this.serial(async () => {
      const path = this.folder.draft(slug, id);
      await this.applyEdits([path]);
      if (this.found.has(this.rel(path))) throw new InvalidFileError(this.rel(path));
      const draft = this.records.get(slug)?.drafts.find((d) => d.id === id);
      if (!draft) throw new UnknownDraftError(id);
      const { count, make } = accept(draft);
      const project = this.get(slug);
      const keys = await this.freeKeys(project, count);
      const tickets = make(keys);
      if (tickets.map((t) => t.key).join() !== keys.join()) {
        throw new Error(`the new tickets' keys are ${keys.join(", ")}`);
      }
      const tried: TicketKey[] = [];
      try {
        for (const ticket of tickets) {
          const key = await project.counter.next();
          this.counterWritten(project, key, author);
          if (key !== ticket.key)
            throw new Error(`the new ticket's key is ${key}, not ${ticket.key}`);
          tried.push(key);
          await this.putTicket(slug, ticket, author);
        }
      } catch (error) {
        // Take back what was written, so a retried accept can't make the
        // tickets twice (their keys stay used up). If that fails too, the
        // draft goes instead: some of its tickets exist.
        try {
          await this.unwriteTickets(slug, tried, author);
        } catch (rollback) {
          await this.removeDraft(slug, id, author).catch(() => {});
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}; taking back the ` +
              `tickets written failed too (${rollback instanceof Error ? rollback.message : String(rollback)}), ` +
              `so draft ${id} is deleted`,
            { cause: error },
          );
        }
        throw error;
      }
      await this.removeDraft(slug, id, author);
      return tickets;
    });
  }

  /**
   * Inside the queue: deletes tickets just written by a draft's accept that
   * failed partway, last first, and forgets them. Their keys stay used up.
   */
  private async unwriteTickets(slug: string, keys: readonly TicketKey[], author: Author) {
    const project = this.get(slug);
    const entered = this.records.get(slug)?.entered;
    for (const key of [...keys].reverse()) {
      const path = this.folder.ticket(slug, key);
      await rm(path, { force: true });
      this.known.delete(path);
      const had = project.tickets.delete(key);
      entered?.delete(key);
      await this.recordEntry(slug, key, undefined);
      this.history.record({ path: this.rel(path), author });
      if (had) this.changes.record({ kind: "ticket", project: slug, key });
    }
  }

  /**
   * Inside the queue: the next `count` keys, none of them a ticket file
   * already (each one found is handled as a hand edit and keeps its key, as
   * in {@link skipTakenKeys}). The counter doesn't move.
   */
  private async freeKeys(project: LoadedProject, count: number): Promise<TicketKey[]> {
    const prefix = project.project.key_prefix;
    for (;;) {
      await this.skipTakenKeys(project);
      const first = project.counter.current + 1;
      const keys: TicketKey[] = [];
      let taken: TicketKey | undefined;
      for (let n = first; n < first + count; n++) {
        const key = `${prefix}-${n}`;
        if (await exists(this.folder.ticket(project.project.slug, key))) {
          taken = key;
          break;
        }
        keys.push(key);
      }
      if (taken === undefined) return keys;
      await this.applyEdits([this.folder.ticket(project.project.slug, taken)]);
      await this.observeKey(project, taken, "manual");
    }
  }

  /** Inside the queue: deletes a draft's file and forgets it. */
  private async removeDraft(slug: string, id: string, author: Author): Promise<void> {
    const path = this.folder.draft(slug, id);
    await rm(path, { force: true });
    this.known.delete(path);
    this.found.delete(this.rel(path));
    this.history.record({ path: this.rel(path), author });
    const records = this.records.get(slug);
    if (records) records.drafts = records.drafts.filter((d) => d.id !== id);
    this.changes.record({ kind: "draft", project: slug, id });
  }

  /**
   * Creates a schedule file (§5.5). Refused with a 409 `schedule_exists` if
   * the project has a schedule with that id, or a file at its path (a hand
   * edit is handled first, §5.6). The schedule itself is validated by the
   * caller.
   */
  async createSchedule(slug: string, schedule: Schedule, author: Author): Promise<Schedule> {
    this.check();
    this.get(slug);
    checkScheduleId(schedule.id);
    return this.serial(async () => {
      const path = this.folder.schedule(slug, schedule.id);
      await this.applyEdits([path]);
      if (this.get(slug).schedules.has(schedule.id) || (await exists(path))) {
        throw new StoreConflictError("schedule_exists", `schedule ${schedule.id} already exists`, {
          project: slug,
          schedule: schedule.id,
        });
      }
      await this.putSchedule(slug, schedule, author);
      return schedule;
    });
  }

  /**
   * Changes a schedule in one turn of the queue: `change` gets it as it is
   * now (a pending hand edit handled first, §5.6) and returns the new
   * version, or throws to refuse. Throws {@link UnknownScheduleError} for a
   * schedule that isn't loaded and {@link InvalidFileError} for one whose
   * file is invalid on disk.
   */
  async updateSchedule(
    slug: string,
    id: string,
    change: (current: Schedule) => Schedule,
    author: Author,
  ): Promise<Schedule> {
    this.check();
    this.get(slug);
    checkScheduleId(id);
    return this.serial(async () => {
      const path = this.folder.schedule(slug, id);
      await this.applyEdits([path]);
      const current = this.get(slug).schedules.get(id);
      if (!current) throw new UnknownScheduleError(slug, id);
      if (this.found.has(this.rel(path))) throw new InvalidFileError(this.rel(path));
      const next = change(current);
      if (next.id !== id) throw new Error(`a schedule's id can't change (${id} → ${next.id})`);
      await this.putSchedule(slug, next, author);
      return next;
    });
  }

  /**
   * Deletes a schedule's file, even one that is invalid on disk. Tickets it
   * created stay. Throws {@link UnknownScheduleError} if there is neither a
   * loaded schedule nor a file. `check` gets the loaded schedule and may
   * throw to refuse.
   */
  async deleteSchedule(
    slug: string,
    id: string,
    author: Author,
    check?: (current: Schedule) => void,
  ): Promise<void> {
    this.check();
    this.get(slug);
    checkScheduleId(id);
    await this.serial(async () => {
      const path = this.folder.schedule(slug, id);
      await this.applyEdits([path]);
      const project = this.get(slug);
      if (!project.schedules.has(id) && !(await exists(path))) {
        throw new UnknownScheduleError(slug, id);
      }
      const current = project.schedules.get(id);
      if (current) check?.(current);
      await rm(path, { force: true });
      this.known.delete(path);
      this.found.delete(this.rel(path));
      this.history.record({ path: this.rel(path), author });
      project.schedules.delete(id);
      this.changes.record({ kind: "schedule", project: slug, id });
    });
  }

  /** Inside the queue: writes a schedule's file, keeping its comments and layout. */
  private async putSchedule(slug: string, schedule: Schedule, author: Author): Promise<void> {
    const path = this.folder.schedule(slug, schedule.id);
    const previous = await readText(path);
    if (previous === undefined) await mkdir(this.folder.schedules(slug), { recursive: true });
    await this.putFile(path, serialiseSchedule(schedule, previous), author);
    this.get(slug).schedules.set(schedule.id, schedule);
    this.changes.record({ kind: "schedule", project: slug, id: schedule.id });
  }

  /** Inside the queue: `config` as `project.toml` holds it, if it is valid with the workflow. */
  private checkSettings(
    slug: string,
    config: ProjectConfig,
    workflowText: string | null | undefined,
  ) {
    const parsed = ProjectConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new StoreValidationError(
        "invalid_settings",
        "the project settings are invalid",
        parsed.error.issues.map((issue) => ({
          ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
          message: issue.message,
        })),
      );
    }
    const other = [...this.loaded.values()].find(
      (p) => p.project.slug !== slug && p.project.key_prefix === parsed.data.key_prefix,
    );
    if (other) {
      throw new StoreConflictError(
        "key_prefix_taken",
        `key prefix ${parsed.data.key_prefix} is already used by project ${other.project.slug}`,
        { key_prefix: parsed.data.key_prefix, project: other.project.slug },
      );
    }
    const workflow = this.checkWorkflow(parsed.data, workflowText ?? null);
    const permissions = projectPermissionProblems(
      slug,
      { ...parsed.data, workflow },
      this.loadOptions.global,
    );
    if (permissions.errors.length > 0) {
      throw new StoreValidationError(
        "invalid_settings",
        "the project's permission sets are invalid",
        permissions.errors,
      );
    }
    this.checkPoolProfiles(parsed.data, workflow);
    return parsed.data;
  }

  /**
   * Checks the project's settings against the global account pool (§7.11),
   * as the global config's are: its own profiles (a routed profile with
   * `--model` or `--effort` in `argv`, one no account fits, or an `effort`
   * an account it could be routed to refuses), and its effective `[review]
   * model_family`, which the pool must be able to meet for every review of
   * `workflow`'s profiles. Throws a {@link StoreValidationError}.
   */
  private checkPoolProfiles(
    settings: ProjectConfig,
    workflow: Workflow,
    global: GlobalConfig | undefined = this.loadOptions.global,
  ): void {
    const problems = projectPoolIssues(settings, global, workflow).map((p) => ({
      field: p.path,
      message: p.message,
    }));
    if (problems.length > 0) {
      throw new StoreValidationError(
        "invalid_settings",
        "the project settings are invalid",
        problems,
      );
    }
  }

  /**
   * The effective workflow `settings` and `projectWorkflow` make; throws a
   * {@link StoreValidationError} if it would be invalid (§6.4).
   */
  private checkWorkflow(
    settings: ProjectConfig,
    projectWorkflow: string | null,
    global: GlobalConfig | undefined = this.loadOptions.global,
  ): Workflow {
    const profiles = new Set<string>([
      ...BUILTIN_PROFILES,
      ...Object.keys(global?.agents ?? {}),
      ...Object.keys(settings.agents ?? {}),
    ]);
    const result = loadWorkflow({
      global: this.loadOptions.globalWorkflow ?? null,
      project: projectWorkflow,
      profiles: [...profiles],
      prMode: (settings.integrate?.mode ?? CONFIG_DEFAULTS.integrate.mode) === "pr",
    });
    if (result.ok) return result.value;
    throw new StoreValidationError(
      "invalid_workflow",
      "the workflow is invalid",
      result.problems.map((p) => ({
        ...(p.path !== "" ? { field: p.path } : {}),
        message: p.source === "global" ? `global workflow: ${p.message}` : p.message,
      })),
    );
  }

  /** Inside the queue: writes a file the store owns and records it. */
  private async putFile(path: string, text: string, author: Author): Promise<void> {
    await writeFileAtomic(path, text);
    this.known.set(path, text);
    this.history.record({ path: this.rel(path), author });
  }

  /**
   * Inside the queue: handles pending hand edits of a project's settings and
   * workflow (§5.6). Throws {@link InvalidFileError} if either is invalid on
   * disk, and {@link UnknownProjectError} if the project is gone.
   */
  private async handleProjectEdits(slug: string): Promise<void> {
    const files = [this.folder.projectFile(slug), this.folder.workflowFile(slug)];
    // A workflow file that isn't there and never was is no edit.
    const present: string[] = [];
    for (const path of files) if (this.known.has(path) || (await exists(path))) present.push(path);
    await this.applyEdits(present);
    this.get(slug);
    for (const path of files) {
      if (this.found.has(this.rel(path))) throw new InvalidFileError(this.rel(path));
    }
  }

  private checkPrefix(slug: string, key: string): void {
    const prefix = this.get(slug).project.key_prefix;
    if (keyNumber(prefix, key) === undefined) {
      throw new Error(`ticket ${key} doesn't belong to project ${slug} (prefix ${prefix})`);
    }
  }

  /**
   * Inside the queue: handles a pending hand edit of a ticket's file (§5.6).
   * Throws {@link InvalidFileError} if it is invalid on disk.
   */
  private async handleTicketEdits(slug: string, key: string): Promise<void> {
    const path = this.folder.ticket(slug, key);
    await this.applyEdits([path]);
    if (this.found.has(this.rel(path))) throw new InvalidFileError(this.rel(path));
  }

  /**
   * Inside the queue, after {@link handleTicketEdits}: writes a ticket's file
   * atomically, keeping an existing file's comments and layout (§5.2). Throws
   * {@link DeletedTicketError} if it was deleted by hand.
   */
  private async putTicket(slug: string, ticket: Ticket, author: Author): Promise<void> {
    this.checkPrefix(slug, ticket.key);
    const path = this.folder.ticket(slug, ticket.key);
    const project = this.get(slug);
    const previous = await readText(path);
    if (previous === undefined && this.deletedByHand.has(path)) {
      throw new DeletedTicketError(this.rel(path));
    }
    if (previous === undefined) await mkdir(this.folder.tickets(slug), { recursive: true });
    const text = serialiseTicket(ticket, previous);
    await writeFileAtomic(path, text);
    this.known.set(path, text);
    this.history.record({ path: this.rel(path), author });
    const previousTicket = project.tickets.get(ticket.key);
    project.tickets.set(ticket.key, ticket);
    const records = this.records.get(slug);
    if (records && previousTicket?.status !== ticket.status) {
      // The engine sets `updated` with every change, so it is when the state changed.
      records.entered.set(ticket.key, ticket.updated);
      await this.recordEntry(slug, ticket.key, { status: ticket.status, at: ticket.updated });
    }
    await this.observeKey(project, ticket.key, author);
    this.onTicketWritten?.({ project: slug, previous: previousTicket, ticket, author });
    this.changes.record({ kind: "ticket", project: slug, key: ticket.key });
  }

  /**
   * Inside the queue: records (or, with `undefined`, forgets) when a ticket
   * entered its state, in `runtime/entered.json` (§11), so the time survives
   * a restart even if the ticket left the state and came back before a
   * commit. A failure is reported in the status, not thrown: the ticket was
   * written, and its history still gives a time. While the file on disk is
   * invalid, the entry is kept in memory only and the file isn't written.
   */
  private async recordEntry(slug: string, key: string, entry: StateEntry | undefined) {
    let entries = this.stateEntries.get(slug);
    if (entry === undefined && !entries?.has(key)) return;
    if (!entries) {
      entries = new Map();
      this.stateEntries.set(slug, entries);
    }
    if (entry) entries.set(key, entry);
    else entries.delete(key);
    await this.writeEntered();
  }

  /** Inside the queue: writes `runtime/entered.json`, without entries that no longer hold. */
  private async writeEntered(): Promise<void> {
    const file: EnteredFile = {};
    for (const [s, map] of [...this.stateEntries.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const tickets = this.loaded.get(s)?.tickets;
      const kept: Record<string, StateEntry> = {};
      for (const [k, e] of [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        // Only entries that still hold; a project that isn't loaded keeps its own.
        if (!tickets || tickets.get(k)?.status === e.status) kept[k] = e;
        else map.delete(k);
      }
      if (Object.keys(kept).length > 0) file[s] = kept;
    }
    if (!this.enteredReadable) return;
    try {
      await writeFileAtomic(this.folder.entered, `${JSON.stringify(file, null, 2)}\n`);
      this.enteredError = undefined;
      this.found.delete(this.rel(this.folder.entered));
    } catch (error) {
      this.enteredError = error;
    }
  }

  /**
   * Handles files that may have been edited by hand (absolute paths): each
   * whose text on disk isn't what the store last read or wrote is recorded as
   * `manual` and reloaded (§5.6). The watcher calls this; it is public so a
   * caller can have a path looked at now.
   */
  async processEdits(paths: readonly string[]): Promise<void> {
    try {
      await this.serial(() => this.applyEdits(paths));
      this.editError = undefined;
    } catch (error) {
      this.editFailed(error);
      throw error;
    }
  }

  private editFailed(error: unknown): void {
    this.editError = error;
  }

  private now(): Date {
    return this.loadOptions.now?.() ?? new Date();
  }

  /**
   * Reads `runtime/inbox.json` again while it is invalid (the watcher calls
   * this when the file changes). Once it is valid (or gone, which is an empty
   * inbox), the moves that waited for it run (§6.4): tickets in states their
   * workflow no longer has go to the first `todo` state with their notices,
   * and {@link StoreOptions.onRemapped} is called. Returns those moves.
   */
  async reloadInbox(): Promise<StateMove[]> {
    if (this.closed) return [];
    const now = this.now();
    const moved = await this.serial(async () => {
      if (this.closed || this.inboxFile !== undefined) return [];
      const reported: StoreProblem[] = [];
      const inbox = await loadInboxFile(this.folder, (p) => reported.push(p));
      this.clearProblems(this.rel(this.folder.inbox));
      for (const p of reported) this.addProblem(p);
      if (inbox === undefined) return [];
      this.inboxFile = inbox;
      this.changes.record({ kind: "inbox" });
      const done: StateMove[] = [];
      for (const slug of [...this.loaded.keys()])
        done.push(...(await this.remapProject(slug, now)));
      return done;
    });
    if (moved.length > 0) await this.loadOptions.onRemapped?.(this, now);
    return moved;
  }

  private startRuntimeWatcher(): FolderWatcher | undefined {
    try {
      return new FolderWatcher({
        dir: this.folder.runtime,
        debounce: this.loadOptions.watchDebounce ?? DEFAULT_WATCH_DEBOUNCE,
        onChange: async (paths) => {
          if (!paths.includes(this.folder.inbox) || this.inboxFile !== undefined) return;
          await this.reloadInbox().catch((error: unknown) =>
            console.error("runtime/inbox.json:", error),
          );
        },
        onError: (error) => console.error("watching runtime/:", error),
      });
    } catch (error) {
      // Without it, a fixed inbox.json is read at the next start.
      console.error("watching runtime/:", error);
      return undefined;
    }
  }

  /**
   * Starts watching `projects/` for hand edits. If watching fails, the failure
   * is a problem until a new watcher starts, which is tried every
   * `watchRetry` milliseconds; then git is asked for what changed meanwhile.
   */
  private startWatcher(): FolderWatcher {
    const watcher = new FolderWatcher({
      dir: this.folder.projects,
      debounce: this.loadOptions.watchDebounce ?? DEFAULT_WATCH_DEBOUNCE,
      onChange: async (paths) => {
        await this.processEdits(paths).catch(() => {});
      },
      onError: (error) => this.watcherFailed(watcher, error),
    });
    return watcher;
  }

  /**
   * Waits until watchers started together report events (see
   * {@link FolderWatcher.ready}). One that doesn't in time is logged: edits it
   * misses are still found by git at the next commit.
   */
  private async watchersReady(watchers: (FolderWatcher | undefined)[]): Promise<void> {
    const ready = await Promise.all(watchers.map((w) => w?.ready() ?? true));
    if (ready.includes(false)) {
      console.error("the folder watcher reported no events yet; hand edits may be seen late");
    }
  }

  private watcherFailed(watcher: FolderWatcher, error: unknown): void {
    if (this.closed || this.watcher !== watcher) return;
    this.watchError = error;
    this.watcher = undefined;
    watcher.close().catch(() => {});
    this.retryWatcher();
  }

  private retryWatcher(): void {
    if (this.closed || this.watchRetryTimer) return;
    this.watchRetryTimer = setTimeout(() => {
      this.watchRetryTimer = undefined;
      if (this.closed) return;
      let watcher: FolderWatcher;
      try {
        watcher = this.startWatcher();
      } catch (error) {
        this.watchError = error;
        this.retryWatcher();
        return;
      }
      this.watcher = watcher;
      // The failure is reported until the new watcher sees edits, or until
      // its wait times out (logged; git still finds what it missed).
      this.watchersReady([watcher]).then(() => {
        if (this.closed || this.watcher !== watcher) return;
        this.watchError = undefined;
        // Edits made while nothing watched are found by git and reloaded as `manual`.
        this.history.schedule();
      });
    }, this.loadOptions.watchRetry ?? DEFAULT_WATCH_RETRY);
  }

  /**
   * Runs `fn` after every mutation queued before it, as one write of the
   * history, so a commit never stages a mutation half done.
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.history.write(() => [], fn));
    this.queue = run.catch(() => {});
    return run;
  }

  /** Remembers file texts the store has read. */
  private learn(texts: ReadonlyMap<string, string>): void {
    for (const [path, text] of texts) this.known.set(path, text);
  }

  /** Inside the queue: finds the hand edits among `paths` and reloads them. */
  private async applyEdits(paths: readonly string[]): Promise<void> {
    const edited: string[] = [];
    const queue = [...paths];
    const seen = new Set<string>();
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      if (seen.has(path)) continue;
      seen.add(path);
      const text = await readFileOrDir(path);
      if (text === DIRECTORY) {
        const where = this.locate(path);
        if (where?.kind === "project") {
          // A new project folder is loaded whole.
          if (!this.loaded.has(where.slug)) edited.push(path);
        } else if (this.rel(path).split("/").length > 2) {
          // A folder inside a project: its files may have been written before
          // the watcher saw the folder, so look at each now.
          queue.push(...(await filesIn(path)));
        }
        continue;
      }
      if (text !== undefined && text === this.known.get(path)) continue;
      if (text === undefined && !this.known.has(path)) {
        // Every ticket and schedule file is known, so one that is unknown and
        // missing never existed: nothing changed (a ticket about to be created).
        const kind = this.locate(path)?.kind;
        if (kind === undefined || kind === "ticket" || kind === "schedule") continue;
      }
      this.history.record({ path: this.rel(path), author: "manual" });
      edited.push(path);
    }
    await this.reloadPaths(edited);
  }

  /** The counter moved to `key` because of a change by `author`; recorded with that ticket. */
  private counterWritten(project: LoadedProject, key: string, author: Author): void {
    const path = this.folder.keyCounter(project.project.slug);
    this.known.set(path, `${project.counter.current}\n`);
    this.history.record({ path: this.rel(path), author, ticket: key });
  }

  /** Raises the counter to `key` if it is behind (§5.2), as a change by `author`. */
  private async observeKey(project: LoadedProject, key: string, author: Author): Promise<void> {
    const before = project.counter.current;
    await project.counter.observe(key);
    if (project.counter.current !== before) this.counterWritten(project, key, author);
  }

  /** Reloads changed files (absolute paths), validating each (§5.6). */
  private async reloadPaths(paths: readonly string[]): Promise<void> {
    if (this.closed) return;
    const projects = new Set<string>();
    const workflows = new Set<string>();
    const files: { slug: string; kind: string; path: string }[] = [];
    for (const path of paths) {
      const where = this.locate(path);
      if (!where) continue;
      if (where.kind === "project") projects.add(where.slug);
      else files.push({ ...where, path });
      if (this.rel(path) === `${PROJECTS_DIR}/${where.slug}/workflow.toml`)
        workflows.add(where.slug);
    }
    for (const slug of projects) await this.reloadProject(slug);
    const reviews = new Set<string>();
    const drafts = new Set<string>();
    for (const file of files) {
      if (projects.has(file.slug)) continue;
      const project = this.loaded.get(file.slug);
      if (!project) {
        // A file in a project that isn't loaded: maybe now it can be.
        await this.reloadProject(file.slug);
        projects.add(file.slug);
        continue;
      }
      if (file.kind === "ticket") await this.reloadTicket(project, file.path);
      else if (file.kind === "schedule") await this.reloadSchedule(project, file.path);
      else if (file.kind === "counter") await this.reloadCounter(project, file.path);
      else if (file.kind === "review") reviews.add(file.slug);
      else if (file.kind === "draft") drafts.add(file.slug);
    }
    for (const slug of reviews) if (!projects.has(slug)) await this.reloadReviews(slug);
    for (const slug of drafts) if (!projects.has(slug)) await this.reloadDrafts(slug);
    // A workflow edited by hand may have removed states that tickets are in (§6.4).
    const now = this.now();
    let moved = 0;
    for (const slug of workflows) moved += (await this.remapProject(slug, now)).length;
    const onRemapped = this.loadOptions.onRemapped;
    if (moved > 0 && onRemapped) {
      // Queued behind this turn: awaiting it here would wait for itself.
      void Promise.resolve()
        .then(() => onRemapped(this, now))
        .catch((error: unknown) => console.error("inbox after a workflow edit:", error));
    }
  }

  /**
   * Inside the queue: reads a project's review rounds and human decisions
   * again; each ticket whose rounds or decisions changed goes to the feed.
   * Everything is read first and then swapped in at once, with the changes
   * recorded, so no reader sees new reviews before the feed names them, or
   * their problems gone while the files are read. Being inside the queue is
   * what keeps two reloads (and a reload and a write) from overlapping, so an
   * older read is never swapped in over a newer one.
   */
  private async reloadReviews(slug: string): Promise<void> {
    const records = this.records.get(slug);
    if (!records) return;
    const problems: StoreProblem[] = [];
    const report = (p: StoreProblem) => problems.push(p);
    const reviews = await loadReviews(this.folder, slug, report);
    const decisions = await loadDecisions(this.folder, slug, report);
    const fixes = await loadFixRequests(this.folder, slug, report);
    this.clearProblems(`${PROJECTS_DIR}/${slug}/${REVIEWS_DIR}/`);
    for (const p of problems) this.addProblem(p);
    const byTicket = (list: readonly { ticket: string }[]) => {
      const map = new Map<string, string>();
      for (const r of list) map.set(r.ticket, `${map.get(r.ticket) ?? ""}${JSON.stringify(r)}`);
      return map;
    };
    const before = byTicket([...records.reviews, ...records.decisions, ...records.fixes]);
    records.reviews = reviews;
    records.decisions = decisions;
    records.fixes = fixes;
    const after = byTicket([...records.reviews, ...records.decisions, ...records.fixes]);
    const keys = new Set([...before.keys(), ...after.keys()]);
    for (const key of [...keys].sort()) {
      if (before.get(key) !== after.get(key)) {
        this.changes.record({ kind: "ticket", project: slug, key });
      }
    }
  }

  /**
   * Inside the queue: reads a project's drafts again; swapped in at once, as
   * {@link reloadReviews} does.
   */
  private async reloadDrafts(slug: string): Promise<void> {
    const records = this.records.get(slug);
    if (!records) return;
    const problems: StoreProblem[] = [];
    const drafts = await loadDrafts(this.folder, slug, (p) => problems.push(p));
    this.clearProblems(`${PROJECTS_DIR}/${slug}/${DRAFTS_DIR}/`);
    for (const p of problems) this.addProblem(p);
    const before = new Map(records.drafts.map((d) => [d.id, JSON.stringify(d)]));
    records.drafts = drafts;
    const after = new Map(records.drafts.map((d) => [d.id, JSON.stringify(d)]));
    for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      if (before.get(id) !== after.get(id))
        this.changes.record({ kind: "draft", project: slug, id });
    }
    // Its problems may have changed (§13.3 health).
    this.changes.record({ kind: "project", project: slug });
  }

  private clearProblems(prefix: string): void {
    for (const path of [...this.found.keys()]) if (path.startsWith(prefix)) this.found.delete(path);
  }

  /** Where a path is in the data folder, if it is something the store loads. */
  private locate(path: string): { slug: string; kind: string } | undefined {
    const parts = this.rel(path).split("/");
    if (parts[0] !== PROJECTS_DIR || parts.length < 2) return undefined;
    const slug = parts[1] as string;
    const rest = parts.slice(2).join("/");
    if (rest === "" || rest === "project.toml" || rest === "workflow.toml") {
      return { slug, kind: "project" };
    }
    if (rest === KEY_COUNTER_FILE) return { slug, kind: "counter" };
    if (/^tickets\/[^/]+\.md$/.test(rest)) return { slug, kind: "ticket" };
    if (/^schedules\/[^/]+\.md$/.test(rest)) return { slug, kind: "schedule" };
    if (rest.startsWith(`${REVIEWS_DIR}/`)) return { slug, kind: "review" };
    if (rest.startsWith(`${DRAFTS_DIR}/`)) return { slug, kind: "draft" };
    return undefined;
  }

  private async reloadTicket(project: LoadedProject, path: string): Promise<void> {
    const rel = this.rel(path);
    const key = rel.slice(rel.lastIndexOf("/") + 1, -".md".length);
    this.found.delete(rel);
    const slug = project.project.slug;
    const entered = this.records.get(slug)?.entered;
    if (!(await isFile(path))) {
      if (project.tickets.delete(key) || this.known.has(path)) this.deletedByHand.add(path);
      entered?.delete(key);
      await this.recordEntry(slug, key, undefined);
      this.known.delete(path);
    } else {
      this.deletedByHand.delete(path);
      const loaded = await loadTicketFile(path, project.project.key_prefix);
      this.known.set(path, loaded.text);
      if (loaded.ok) {
        // A state changed by hand has no known entry time until it is committed;
        // its `updated` time stands in (§11).
        if (project.tickets.get(key)?.status !== loaded.value.status) {
          entered?.delete(key);
          await this.recordEntry(slug, key, undefined);
        }
        const previous = project.tickets.get(key);
        project.tickets.set(key, loaded.value);
        await this.observeKey(project, key, "manual");
        this.onTicketWritten?.({
          project: slug,
          previous,
          ticket: loaded.value,
          author: "manual",
        });
      } else {
        // The last valid version stays, shown with an error badge.
        this.report(path, loaded.issues);
      }
    }
    this.changes.record({ kind: "ticket", project: slug, key });
  }

  private async reloadSchedule(project: LoadedProject, path: string): Promise<void> {
    const rel = this.rel(path);
    const id = rel.slice(rel.lastIndexOf("/") + 1, -".md".length);
    this.found.delete(rel);
    if (!(await isFile(path))) {
      project.schedules.delete(id);
      this.known.delete(path);
    } else {
      const loaded = await loadScheduleFile(path);
      this.known.set(path, loaded.text);
      if (loaded.ok) project.schedules.set(id, loaded.value);
      else this.report(path, loaded.issues);
    }
    this.changes.record({ kind: "schedule", project: project.project.slug, id });
  }

  /** A hand-raised counter is taken; a lowered or broken one can't lower it. */
  private async reloadCounter(project: LoadedProject, path: string): Promise<void> {
    const rel = this.rel(path);
    this.found.delete(rel);
    const raw = await readText(path);
    if (raw === undefined) {
      this.known.delete(path);
      return;
    }
    this.known.set(path, raw);
    const text = raw.trim();
    if (!/^(0|[1-9][0-9]*)$/.test(text) || !Number.isSafeInteger(Number(text))) {
      this.report(path, [
        {
          path: "",
          message: "the key counter must be a whole number; using the highest key in use",
        },
      ]);
      return;
    }
    await this.observeKey(project, `${project.project.key_prefix}-${Number(text)}`, "manual");
  }

  /**
   * Reloads a whole project after its settings or workflow changed. If they
   * are now invalid, the version already loaded stays and the problems are
   * reported.
   */
  private async reloadProject(slug: string): Promise<void> {
    const projectDir = `${PROJECTS_DIR}/${slug}`;
    const inProject = (path: string) => path === projectDir || path.startsWith(`${projectDir}/`);
    if (!(await isDirectory(this.folder.project(slug)))) {
      // Deleted by hand: unloaded, and reported until it comes back (§5.6).
      const wasLoaded = this.loaded.delete(slug);
      this.records.delete(slug);
      const dir = `${this.folder.project(slug)}${sep}`;
      for (const path of [...this.known.keys()]) if (path.startsWith(dir)) this.known.delete(path);
      const wasReported = this.found.has(projectDir);
      for (const path of [...this.found.keys()]) if (inProject(path)) this.found.delete(path);
      if (wasLoaded || wasReported) {
        this.addProblem({
          path: projectDir,
          message: "the project folder was deleted; the project is unloaded",
        });
        this.changes.record({ kind: "project", project: slug });
      }
      return;
    }
    const reported: StoreProblem[] = [];
    const loaded = await loadProject(
      this.folder,
      slug,
      this.loadOptions,
      (path, issues, outside) => {
        for (const issue of issues) reported.push(problem(this.folder, path, issue, outside));
      },
    );
    const prefix = loaded?.project.key_prefix;
    const other = [...this.loaded.entries()].find(
      ([s, p]) => s !== slug && p.project.key_prefix === prefix,
    );
    const before = this.loaded.get(slug)?.project.key_prefix;
    // The prefix begins every ticket's key and file name (§12.5).
    const renamed = loaded !== undefined && before !== undefined && prefix !== before;
    const ok = loaded !== undefined && other === undefined && !renamed;
    if (renamed) {
      reported.push(
        problem(this.folder, this.folder.projectFile(slug), {
          path: "key_prefix",
          message: `key_prefix can't change: it is ${before}, which begins every ticket's key; put it back`,
        }),
      );
    }
    if (loaded && other) {
      reported.push(
        problem(this.folder, this.folder.projectFile(slug), {
          path: "key_prefix",
          message: `key prefix ${prefix} is already used by project ${other[0]}; this project is not loaded`,
        }),
      );
    }
    if (ok) {
      // Everything in the project was read again, so its old problems go.
      for (const path of [...this.found.keys()]) if (inProject(path)) this.found.delete(path);
      const previous = this.loaded.get(slug);
      if (previous) this.keepLastValid(slug, previous, loaded, reported);
      for (const key of previous?.tickets.keys() ?? []) {
        const path = this.folder.ticket(slug, key);
        if (!loaded.tickets.has(key) && !(await isFile(path))) this.deletedByHand.add(path);
      }
      for (const key of loaded.tickets.keys())
        this.deletedByHand.delete(this.folder.ticket(slug, key));
      // Everything is read before anything is swapped in, so readers never see
      // a half-reloaded project.
      const records = await loadRecords(
        this.folder,
        slug,
        loaded,
        this.stateEntries.get(slug) ?? new Map(),
        (p) => reported.push(p),
      );
      if (previous && previous.project.key_prefix === loaded.project.key_prefix) {
        // An entry time already known stays while its ticket is still in that
        // state: git only learns it at the next commit.
        for (const [key, at] of this.records.get(slug)?.entered ?? []) {
          const status = loaded.tickets.get(key)?.status;
          if (status !== undefined && status === previous.tickets.get(key)?.status) {
            if (!records.entered.has(key)) records.entered.set(key, at);
          }
        }
        // Updated in place, so a write holding the project keeps a live one; the
        // counter in use stays, raised to what is on disk.
        await this.observeKey(previous, `${prefix}-${loaded.counter.current}`, "manual");
        previous.project = loaded.project;
        previous.tickets = loaded.tickets;
        previous.schedules = loaded.schedules;
        previous.hasWorkflowFile = loaded.hasWorkflowFile;
      } else {
        this.loaded.set(slug, loaded);
        this.removed.delete(slug);
        await this.skipRetiredKeys(loaded);
      }
      this.records.set(slug, records);
      this.learn(loaded.texts);
    } else {
      // The loaded version (if any) stays; the files read again report afresh.
      this.found.delete(this.rel(this.folder.projectFile(slug)));
      this.found.delete(this.rel(this.folder.workflowFile(slug)));
      for (const p of reported) this.found.delete(slashPath(p.path));
    }
    for (const p of reported) this.addProblem(p);
    this.changes.record({ kind: "project", project: slug });
  }

  private report(path: string, issues: readonly FileIssue[]): void {
    for (const issue of issues) this.addProblem(problem(this.folder, path, issue));
  }

  private addProblem(p: StoreProblem): void {
    const path = slashPath(p.path);
    const list = this.found.get(path) ?? [];
    const entry = { ...p, path };
    if (list.some((q) => JSON.stringify(q) === JSON.stringify(entry))) return;
    list.push(entry);
    this.found.set(path, list);
  }

  private rel(path: string): string {
    return slashPath(relative(this.folder.root, path));
  }

  /**
   * A ticket or schedule whose file is invalid on disk keeps its last valid
   * version through a reload, as it does when that file alone changes (§5.6).
   */
  private keepLastValid(
    slug: string,
    previous: LoadedProject,
    loaded: LoadedProject,
    reported: readonly StoreProblem[],
  ): void {
    const tickets = `${PROJECTS_DIR}/${slug}/tickets/`;
    const schedules = `${PROJECTS_DIR}/${slug}/schedules/`;
    for (const { path } of reported) {
      const p = slashPath(path);
      if (!p.endsWith(".md")) continue;
      const name = p.slice(p.lastIndexOf("/") + 1, -".md".length);
      if (p === `${tickets}${name}.md`) {
        const ticket = previous.tickets.get(name);
        if (ticket && !loaded.tickets.has(name)) loaded.tickets.set(name, ticket);
      } else if (p === `${schedules}${name}.md`) {
        const schedule = previous.schedules.get(name);
        if (schedule && !loaded.schedules.has(name)) loaded.schedules.set(name, schedule);
      }
    }
  }

  private get(slug: string): LoadedProject {
    const project = this.loaded.get(slug);
    if (!project) throw new UnknownProjectError(slug);
    return project;
  }

  private check(): void {
    if (this.closed) throw new Error("the store is closed");
  }
}

/** Mode of `runtime/runs.jsonl`, which holds run tokens (§13.2). */
export const RUNS_FILE_MODE = 0o600;

/** The field of a run's line in `runtime/runs.jsonl` with its token's SHA-256 (§13.2). */
export const TOKEN_HASH_FIELD = "token_sha256";
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * A token's SHA-256, hex. Only the hash is stored, and lookups go by it, so
 * they take no time that depends on the token's text.
 */
function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The fields of a run's line with its unspent bridge code's SHA-256 and expiry (§7.9). */
export const BRIDGE_CODE_HASH_FIELD = "bridge_code_sha256";
export const BRIDGE_CODE_EXPIRES_FIELD = "bridge_code_expires_at";

interface BridgeCode {
  hash: string;
  /** ISO 8601. */
  expiresAt: string;
}

/**
 * The one message of every bridge code refusal (§13.2, §13.3): it says
 * nothing about whether the run exists, finished, or holds a code.
 */
export const BRIDGE_CODE_REFUSED =
  "the bridge code was refused: it is wrong, spent or expired, or the run has finished";

/**
 * A bridge code that can't be spent (§13.3, 403 `bridge_code_refused`),
 * always with {@link BRIDGE_CODE_REFUSED}.
 */
export class BridgeCodeRefusedError extends Error {
  constructor() {
    super(BRIDGE_CODE_REFUSED);
    this.name = "BridgeCodeRefusedError";
  }
}

/**
 * Whether a run's record keeps its token's hash (§13.2): while it is
 * unfinished, and while it is stopped only because its agent rested, as it
 * may go on with the same token (§7.8). The token opens nothing until then.
 */
function keepsToken(run: Run): boolean {
  return isRunInProgress(run) || isRunResting(run);
}

/** Whether a run in this state has an inbox item (§11). */
function raisesItem(state: Run["state"] | undefined): boolean {
  return state === "blocked" || state === "stopped" || state === "failed";
}

/** The project a line of `runtime/runs.jsonl` is about; `undefined` when it can't be read. */
function projectOfRunLine(line: string): string | undefined {
  try {
    return (JSON.parse(line) as { project?: string } | null)?.project;
  } catch {
    return undefined;
  }
}

/** The inbox file without these projects' notices, and the dismissals that were of them. */
function withoutProjects(inbox: InboxFile, slugs: ReadonlySet<string>): InboxFile {
  const gone = (inbox.notices ?? []).filter((n) => slugs.has(n.project));
  if (gone.length === 0) return inbox;
  const ids = new Set(gone.map(noticeItemId));
  return {
    ...inbox,
    notices: (inbox.notices ?? []).filter((n) => !slugs.has(n.project)),
    dismissed: inbox.dismissed.filter((d) => !ids.has(d.id)),
  };
}

/** A run without token fields: a plain `token` is never kept, the hashes only by the store. */
function withoutToken(run: Run): Run {
  const {
    token: _,
    [TOKEN_HASH_FIELD]: __,
    [BRIDGE_CODE_HASH_FIELD]: ___,
    [BRIDGE_CODE_EXPIRES_FIELD]: ____,
    ...rest
  } = run as Run & {
    token?: unknown;
    [TOKEN_HASH_FIELD]?: unknown;
    [BRIDGE_CODE_HASH_FIELD]?: unknown;
    [BRIDGE_CODE_EXPIRES_FIELD]?: unknown;
  };
  return rest;
}

/** A schedule id names its file, so it must be an id (no `/` or `..`). */
function checkDraftId(id: string): void {
  if (!ID_PATTERN.test(id)) throw new UnknownDraftError(id);
}

function checkScheduleId(id: string): void {
  if (!ID_PATTERN.test(id)) {
    throw new StoreValidationError("invalid_schedule", "invalid schedule id", [
      { field: "id", message: "must be lower-case letters, digits, '-' or '_'" },
    ]);
  }
}

/**
 * Makes sure `.gitignore` ignores `runtime/` and temporary files, keeping
 * whatever else it says.
 */
async function ensureGitignore(folder: DataFolder): Promise<boolean> {
  const text = (await readText(folder.gitignore)) ?? "";
  const lines = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((g) => !g.same.some((s) => lines.has(s))).map(
    (g) => g.line,
  );
  if (missing.length === 0) return false;
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  await writeFileAtomic(folder.gitignore, `${text}${separator}${missing.join("\n")}\n`);
  return true;
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

const DIRECTORY = Symbol("directory");

/** Every file under `dir` (absolute paths), without temporary and editor files. */
async function filesIn(dir: string): Promise<string[]> {
  const files: string[] = [];
  let entries: { name: string; isDirectory(): boolean }[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return files;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await filesIn(path)));
    else if (!isTempFile(entry.name) && !isEditorFile(entry.name)) files.push(path);
  }
  return files;
}

/** A file's text, {@link DIRECTORY} for a folder, `undefined` if it is gone. */
async function readFileOrDir(path: string): Promise<string | typeof DIRECTORY | undefined> {
  try {
    if ((await stat(path)).isDirectory()) return DIRECTORY;
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A project's reviews, drafts and state-entry times (§11). A ticket's entry
 * time is the later of what its git history says and what the engine
 * recorded when it moved the ticket into that state (`recorded`): history
 * alone takes a ticket that left and came back within one commit batch for
 * one that stayed, and the record alone misses a return made by hand.
 */
async function loadRecords(
  folder: DataFolder,
  slug: string,
  loaded: LoadedProject,
  recorded: ReadonlyMap<string, StateEntry>,
  report: (p: StoreProblem) => void,
): Promise<ProjectRecords> {
  const entered = await enteredTimes(folder, slug, loaded.tickets.values());
  for (const [key, entry] of recorded) {
    if (loaded.tickets.get(key)?.status !== entry.status) continue;
    const fromHistory = entered.get(key);
    if (fromHistory === undefined || Date.parse(entry.at) > Date.parse(fromHistory)) {
      entered.set(key, entry.at);
    }
  }
  return {
    reviews: await loadReviews(folder, slug, report),
    decisions: await loadDecisions(folder, slug, report),
    fixes: await loadFixRequests(folder, slug, report),
    drafts: await loadDrafts(folder, slug, report),
    entered,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}
