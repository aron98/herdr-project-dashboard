/**
 * The store: the engine's hold on its data folder (§5.1, §5.6). Opening it lays
 * out the folder, takes the engine lock, removes what an interrupted write left
 * behind and loads every project. All writes go through it and are atomic.
 */
import { mkdir, readFile } from "node:fs/promises";
import {
  type Project,
  type Schedule,
  serialiseTicket,
  type Ticket,
  type TicketKey,
} from "@herdr-board/core";
import { removeTempFiles, writeFileAtomic } from "./atomic.ts";
import { ChangeLog } from "./changes.ts";
import { isNotFound, keyNumber } from "./keys.ts";
import { DataFolder, GITIGNORE_RUNTIME } from "./layout.ts";
import { type LoadedProject, type LoadOptions, loadProjects, type StoreProblem } from "./load.ts";
import { acquireEngineLock, type EngineLock } from "./lock.ts";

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
    private readonly found: StoreProblem[],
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
      return new Store(folder, lock, projects, problems);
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
    project.tickets.set(ticket.key, ticket);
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

/** Makes sure `.gitignore` ignores `runtime/`, keeping whatever else it says. */
async function ensureGitignore(folder: DataFolder): Promise<void> {
  const text = (await readText(folder.gitignore)) ?? "";
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(GITIGNORE_RUNTIME) || lines.includes("/runtime/")) return;
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  await writeFileAtomic(folder.gitignore, `${text}${separator}${GITIGNORE_RUNTIME}\n`);
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}
