/**
 * `runtime/prs.json` (§5.1, §8.5): each ticket's pull request as the engine
 * last saw it, by project slug and ticket key: its number and address, the
 * commit the engine pushed last, what it has posted on it, and the state the
 * last poll saw. Without a record the engine looks the pull request up by
 * its head branch (§8.5).
 *
 * An invalid file is reported and never written over: the records are then
 * kept in memory only, and lost when the engine restarts (§8.5).
 */
import { readFile } from "node:fs/promises";
import { type PrRecord, type PrsFile, PrsFileSchema } from "@herdr-board/core";
import { writeFileAtomic } from "./atomic.ts";

export class PrRecords {
  private file: PrsFile = {};
  /** Why the file can't be used; it is then never written. */
  private invalid: string | undefined;
  /** Why the last write failed, until one succeeds. */
  private writeError: unknown;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly path: string,
    /** Called with the ticket after each change of its record, for the change feed. */
    private readonly onChange: (project: string, ticket: string) => void,
    /** Whether the project is there: nothing is kept of one that was deleted meanwhile. */
    private readonly isThere: (project: string) => boolean,
  ) {}

  /** Reads `runtime/prs.json`; a missing file is empty, an invalid one is kept in memory only. */
  static async load(
    path: string,
    onChange: (project: string, ticket: string) => void = () => {},
    isThere: (project: string) => boolean = () => true,
  ): Promise<PrRecords> {
    const records = new PrRecords(path, onChange, isThere);
    let text: string | undefined;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        records.invalid = `can't be read (${(error as Error).message})`;
      }
    }
    if (text !== undefined) {
      try {
        const parsed = PrsFileSchema.safeParse(JSON.parse(text));
        if (parsed.success) records.file = parsed.data;
        else records.invalid = `is invalid: ${parsed.error.issues[0]?.message ?? "not a record"}`;
      } catch (error) {
        records.invalid = `isn't JSON (${(error as Error).message})`;
      }
    }
    return records;
  }

  /** What's wrong with the file, for the store's problems; `undefined` when nothing is. */
  problem(): string | undefined {
    if (this.invalid !== undefined) {
      return `runtime/prs.json ${this.invalid}: the pull requests are kept in memory only until it is fixed or removed and the engine restarts`;
    }
    if (this.writeError !== undefined) {
      return `writing runtime/prs.json failed: ${(this.writeError as Error).message ?? this.writeError}`;
    }
    return undefined;
  }

  /** Whether the file could be read. */
  get readable(): boolean {
    return this.invalid === undefined;
  }

  get(project: string, ticket: string): PrRecord | undefined {
    return this.file[project]?.[ticket];
  }

  /** Every record, with its project and ticket. */
  all(): { project: string; ticket: string; record: PrRecord }[] {
    return Object.entries(this.file).flatMap(([project, tickets]) =>
      Object.entries(tickets).map(([ticket, record]) => ({ project, ticket, record })),
    );
  }

  /**
   * Changes a ticket's record (`undefined` removes it; a result equal to
   * what it was writes nothing). Writes take turns.
   */
  update(
    project: string,
    ticket: string,
    change: (current: PrRecord | undefined) => PrRecord | undefined,
  ): Promise<PrRecord | undefined> {
    const work = async () => {
      const current = this.get(project, ticket);
      const next = change(current);
      if (JSON.stringify(next) === JSON.stringify(current)) return current;
      if (!this.isThere(project)) return next;
      const tickets = { ...(this.file[project] ?? {}) };
      if (next === undefined) delete tickets[ticket];
      else tickets[ticket] = next;
      this.file = { ...this.file, [project]: tickets };
      if (Object.keys(tickets).length === 0) delete this.file[project];
      await this.write();
      this.onChange(project, ticket);
      return next;
    };
    const result = this.queue.catch(() => {}).then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  /** Drops a deleted project's records. */
  forget(project: string): Promise<void> {
    const result = this.queue.then(async () => {
      if (!(project in this.file)) return;
      const { [project]: _, ...rest } = this.file;
      this.file = rest;
      await this.write();
    });
    this.queue = result.catch(() => {});
    return result;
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
