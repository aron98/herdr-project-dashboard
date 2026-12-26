/**
 * Linked projects' sync records, `runtime/sync/<slug>.json` (§5.1, §14.5).
 * The engine's own files: one that is invalid is reported, never written
 * over, and its project's sync waits until it is fixed or removed.
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { type SyncRecord, SyncRecordSchema } from "@herdr-board/core";
import { writeFileAtomic } from "../store/atomic.ts";
import { isNotFound } from "../store/keys.ts";
import type { StoreProblem } from "../store/load.ts";

/** The folder of the sync records, under the data folder's `runtime/`. */
export const SYNC_DIR = "sync";

/** A record that can't be used: it stays as it is until the person fixes or removes it. */
export class InvalidSyncRecordError extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path} is invalid (${reason}): fix or remove it; the project's sync waits until then`);
    this.name = "InvalidSyncRecordError";
  }
}

export class SyncRecords {
  /** Invalid records, by slug. */
  private readonly invalid = new Map<string, StoreProblem>();
  /** Each project's writes, one at a time, so an earlier one never lands last. */
  private readonly writing = new Map<string, Promise<void>>();

  constructor(
    private readonly dataDir: string,
    private readonly runtimeDir: string,
  ) {}

  path(slug: string): string {
    return join(this.runtimeDir, SYNC_DIR, `${slug}.json`);
  }

  private rel(path: string): string {
    return relative(this.dataDir, path).split("\\").join("/");
  }

  /** A project's record; `undefined` without one. Throws {@link InvalidSyncRecordError}. */
  async read(slug: string): Promise<SyncRecord | undefined> {
    const path = this.path(slug);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        this.invalid.delete(slug);
        return undefined;
      }
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw this.refuse(slug, "not valid JSON");
    }
    const parsed = SyncRecordSchema.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path.map(String).join(".");
      throw this.refuse(slug, `${field ? `${field}: ` : ""}${issue?.message ?? "invalid"}`);
    }
    this.invalid.delete(slug);
    return parsed.data;
  }

  private refuse(slug: string, reason: string): InvalidSyncRecordError {
    const path = this.rel(this.path(slug));
    this.invalid.set(slug, { path, message: `${reason}; the project's issue sync waits` });
    return new InvalidSyncRecordError(path, reason);
  }

  /** Writes a record atomically; never over one that is invalid on disk. */
  async write(slug: string, record: SyncRecord): Promise<void> {
    if (this.invalid.has(slug)) {
      const problem = this.invalid.get(slug) as StoreProblem;
      throw new InvalidSyncRecordError(problem.path, problem.message);
    }
    await this.inTurn(slug, async () => {
      await mkdir(join(this.runtimeDir, SYNC_DIR), { recursive: true });
      // As the record is now, not when its turn was asked for.
      await writeFileAtomic(this.path(slug), `${JSON.stringify(record, null, 2)}\n`);
    });
  }

  private inTurn(slug: string, work: () => Promise<void>): Promise<void> {
    const turn = (this.writing.get(slug) ?? Promise.resolve()).then(work);
    const settled = turn.catch(() => {});
    this.writing.set(slug, settled);
    void settled.then(() => {
      if (this.writing.get(slug) === settled) this.writing.delete(slug);
    });
    return turn;
  }

  /** Waits for the writes under way. */
  async settled(): Promise<void> {
    await Promise.all(this.writing.values());
  }

  /** Removes a project's record (unlinking, §14.1), an invalid one included. */
  async remove(slug: string): Promise<void> {
    await this.inTurn(slug, () => rm(this.path(slug), { force: true }));
    this.invalid.delete(slug);
  }

  /** The invalid records, for `/v1/health`. */
  problems(): StoreProblem[] {
    return [...this.invalid.values()];
  }
}
