/**
 * The store: the engine's hold on its data folder (§5.1, §5.6). Opening it lays
 * out the folder, takes the engine lock, removes what an interrupted write left
 * behind and loads every project. All writes go through it and are atomic.
 */
import { access, mkdir, readFile } from "node:fs/promises";
import {
  type Draft,
  type GlobalConfig,
  type InboxFile,
  type InboxNotice,
  type Project,
  type Review,
  type Run,
  type Schedule,
  serialiseTicket,
  type Ticket,
  type TicketKey,
} from "@herdr-board/core";
import { removeTempFiles, writeFileAtomic } from "./atomic.ts";
import { ChangeLog } from "./changes.ts";
import { enteredTimes } from "./history.ts";
import { isNotFound, keyNumber } from "./keys.ts";
import { DataFolder, GITIGNORE_LINES } from "./layout.ts";
import { type LoadedProject, type LoadOptions, loadProjects, type StoreProblem } from "./load.ts";
import { acquireEngineLock, type EngineLock } from "./lock.ts";
import { loadDrafts, loadInboxFile, loadReviews, loadRuns } from "./records.ts";

/** What the store keeps per project besides {@link LoadedProject}. */
interface ProjectRecords {
  reviews: Review[];
  drafts: Draft[];
  /** When each ticket entered its current state, where known (§11). */
  entered: Map<string, string>;
}

export interface StoreOptions extends LoadOptions {
  /** The data folder (§5.1); created if it doesn't exist. `~` is not expanded here. */
  dataDir: string;
}

export class UnknownProjectError extends Error {
  constructor(readonly slug: string) {
    super(`unknown project: ${slug}`);
    this.name = "UnknownProjectError";
  }
}

export class Store {
  private closed = false;
  /** Every change made through the store (§13.1), for the change feed. */
  readonly changes = new ChangeLog();

  private constructor(
    readonly folder: DataFolder,
    private readonly lock: EngineLock,
    private readonly loaded: Map<string, LoadedProject>,
    private readonly records: Map<string, ProjectRecords>,
    private readonly runList: Run[],
    /** `undefined` when `runtime/inbox.json` is invalid: it is then never written. */
    private inboxFile: InboxFile | undefined,
    private readonly found: StoreProblem[],
    private readonly options: LoadOptions,
  ) {}

  /**
   * Opens the data folder. Throws `EngineLockedError` if another engine holds
   * `runtime/engine.lock`.
   */
  static async open(options: StoreOptions): Promise<Store> {
    const folder = new DataFolder(options.dataDir);
    await mkdir(folder.runtime, { recursive: true });
    const lock = acquireEngineLock(folder.lock);
    try {
      await mkdir(folder.projects, { recursive: true });
      await ensureGitignore(folder);
      await removeTempFiles(folder.root);
      const { projects, problems } = await loadProjects(folder, options);
      const report = (p: StoreProblem) => problems.push(p);
      const records = new Map<string, ProjectRecords>();
      for (const [slug, loaded] of projects) {
        records.set(slug, {
          reviews: await loadReviews(folder, slug, report),
          drafts: await loadDrafts(folder, slug, report),
          entered: await enteredTimes(folder, slug, loaded.tickets.values()),
        });
      }
      const runs = await loadRuns(folder, report);
      const inbox = await loadInboxFile(folder, report);
      return new Store(folder, lock, projects, records, runs, inbox, problems, options);
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  /** Releases the engine lock. The store can't be used afterwards. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lock.release();
  }

  get dataDir(): string {
    return this.folder.root;
  }

  /** The global config (§12.1) the store was opened with, if any. */
  get global(): GlobalConfig | undefined {
    return this.options.global;
  }

  /** Whether the global `workflow.toml` (§6.4) replaces parts of the built-in workflow. */
  get hasGlobalWorkflow(): boolean {
    return this.options.globalWorkflow != null;
  }

  /** Whether a project has its own `workflow.toml` (§6.4). */
  hasProjectWorkflow(slug: string): boolean {
    return this.get(slug).hasWorkflowFile;
  }

  /** Files that couldn't be loaded, and why. */
  problems(): readonly StoreProblem[] {
    return this.found;
  }

  projects(): Project[] {
    return [...this.loaded.values()].map((p) => p.project);
  }

  project(slug: string): Project | undefined {
    return this.loaded.get(slug)?.project;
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

  /** The project's review rounds (§5.4), by ticket and round. */
  reviews(slug: string): Review[] {
    this.get(slug);
    return [...(this.records.get(slug)?.reviews ?? [])];
  }

  /** The project's drafts (§9.1). */
  drafts(slug: string): Draft[] {
    this.get(slug);
    return [...(this.records.get(slug)?.drafts ?? [])];
  }

  /** Every run record (§7.8), of all projects. */
  runs(): Run[] {
    return [...this.runList];
  }

  /** Notices and dismissals from `runtime/inbox.json` (§11); empty if the file is invalid. */
  inbox(): InboxFile {
    return this.inboxFile ?? { notices: [], dismissed: [] };
  }

  /**
   * Replaces `runtime/inbox.json`. Refused while the file on disk is invalid,
   * so a hand-made mistake is reported instead of overwritten.
   */
  async writeInbox(inbox: InboxFile): Promise<void> {
    this.check();
    if (this.inboxFile === undefined) {
      throw new Error("runtime/inbox.json is invalid; fix or remove it first");
    }
    await writeFileAtomic(this.folder.inbox, `${JSON.stringify(inbox, null, 2)}\n`);
    this.inboxFile = inbox;
  }

  /**
   * Whether a notice's ticket was deleted: its file is gone. Keys are never
   * reused (§5.2), so such a notice can never hold again. A ticket whose file
   * exists but can't be loaded isn't deleted.
   */
  async isDeleted(notice: Pick<InboxNotice, "project" | "ticket">): Promise<boolean> {
    try {
      await access(this.folder.ticket(notice.project, notice.ticket));
      return false;
    } catch (error) {
      if (isNotFound(error)) return true;
      throw error;
    }
  }

  /** Assigns the project's next ticket key; it is never handed out again. */
  async nextKey(slug: string): Promise<TicketKey> {
    this.check();
    return this.get(slug).counter.next();
  }

  /**
   * Writes a ticket's file atomically. An existing file's comments and layout
   * are kept (§5.2): its current text on disk is the base for the new one.
   */
  async writeTicket(slug: string, ticket: Ticket): Promise<void> {
    this.check();
    const project = this.get(slug);
    const prefix = project.project.key_prefix;
    if (keyNumber(prefix, ticket.key) === undefined) {
      throw new Error(`ticket ${ticket.key} doesn't belong to project ${slug} (prefix ${prefix})`);
    }
    const path = this.folder.ticket(slug, ticket.key);
    const previous = await readText(path);
    if (previous === undefined) await mkdir(this.folder.tickets(slug), { recursive: true });
    await writeFileAtomic(path, serialiseTicket(ticket, previous));
    const before = project.tickets.get(ticket.key);
    project.tickets.set(ticket.key, ticket);
    const records = this.records.get(slug);
    if (records && before?.status !== ticket.status) {
      // The engine sets `updated` with every change, so it is when the state changed.
      records.entered.set(ticket.key, ticket.updated);
    }
    await project.counter.observe(ticket.key);
    this.changes.record({ kind: "ticket", project: slug, key: ticket.key });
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

/**
 * Makes sure `.gitignore` ignores `runtime/` and temporary files, keeping
 * whatever else it says.
 */
async function ensureGitignore(folder: DataFolder): Promise<void> {
  const text = (await readText(folder.gitignore)) ?? "";
  const lines = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((g) => !g.same.some((s) => lines.has(s))).map(
    (g) => g.line,
  );
  if (missing.length === 0) return;
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  await writeFileAtomic(folder.gitignore, `${text}${separator}${missing.join("\n")}\n`);
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}
