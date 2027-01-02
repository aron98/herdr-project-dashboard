/**
 * `runtime/grants.json` (§5.1, §7.12): the elevations the person approved,
 * by project slug and ticket key, each until the run it is for starts.
 *
 * The grants change in memory at once and are written in turn, so a run that
 * takes one leaves none for another. An invalid file is reported and never
 * written over: the grants are then kept in memory only, and the person
 * signs off again after a restart.
 */
import { readFile } from "node:fs/promises";
import { type Grant, type GrantsFile, GrantsFileSchema } from "@herdr-board/core";
import { writeFileAtomic } from "./atomic.ts";

export class Grants {
  private file: GrantsFile = {};
  /** Why the file can't be used; it is then never written. */
  private invalid: string | undefined;
  /** Why the last write failed, until one succeeds. */
  private writeError: unknown;
  private queue: Promise<void> = Promise.resolve();

  private constructor(
    readonly path: string,
    /** Called with the ticket after each change of its grant, for the change feed. */
    private readonly onChange: (project: string, ticket: string) => void,
  ) {}

  /** Reads the file; a missing one is empty, an invalid one is kept in memory only. */
  static async load(
    path: string,
    onChange: (project: string, ticket: string) => void = () => {},
  ): Promise<Grants> {
    const grants = new Grants(path, onChange);
    try {
      const parsed = GrantsFileSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
      if (parsed.success) grants.file = parsed.data;
      else grants.invalid = parsed.error.issues[0]?.message ?? "not a list of grants";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        grants.invalid = (error as Error).message;
      }
    }
    return grants;
  }

  /** What's wrong with the file, for the store's problems; `undefined` when nothing is. */
  problem(): string | undefined {
    if (this.invalid !== undefined) {
      return `runtime/grants.json can't be used (${this.invalid}): approved permission sets are kept in memory only until it is fixed or removed and the engine restarts`;
    }
    if (this.writeError !== undefined) {
      return `writing runtime/grants.json failed: ${(this.writeError as Error).message ?? this.writeError}`;
    }
    return undefined;
  }

  /** Whether the file could be read. */
  get readable(): boolean {
    return this.invalid === undefined;
  }

  get(project: string, ticket: string): Grant | undefined {
    return this.file[project]?.[ticket];
  }

  /** Every grant, with its project and ticket. */
  all(): { project: string; ticket: string; grant: Grant }[] {
    return Object.entries(this.file).flatMap(([project, tickets]) =>
      Object.entries(tickets).map(([ticket, grant]) => ({ project, ticket, grant })),
    );
  }

  /**
   * Sets a ticket's grant (`undefined` removes it). It holds at once;
   * resolves when it is written.
   */
  set(project: string, ticket: string, grant: Grant | undefined): Promise<void> {
    if (JSON.stringify(grant) === JSON.stringify(this.get(project, ticket))) return this.queue;
    const tickets = { ...(this.file[project] ?? {}) };
    if (grant === undefined) delete tickets[ticket];
    else tickets[ticket] = grant;
    this.file = { ...this.file, [project]: tickets };
    if (Object.keys(tickets).length === 0) delete this.file[project];
    this.queue = this.queue.then(() => this.write());
    this.onChange(project, ticket);
    return this.queue;
  }

  /** Drops a deleted project's grants. */
  forget(project: string): Promise<void> {
    if (!(project in this.file)) return this.queue;
    const { [project]: _, ...rest } = this.file;
    this.file = rest;
    this.queue = this.queue.then(() => this.write());
    return this.queue;
  }

  /** Resolves once every change so far is written. */
  written(): Promise<void> {
    return this.queue;
  }

  private async write(): Promise<void> {
    if (this.invalid !== undefined) return;
    try {
      await writeFileAtomic(this.path, `${JSON.stringify(this.file, null, 2)}\n`);
      this.writeError = undefined;
    } catch (error) {
      this.writeError = error;
    }
  }
}
