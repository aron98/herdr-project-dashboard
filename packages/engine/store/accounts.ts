/**
 * `runtime/accounts.json` (§5.1, §7.11): the accounts marked unavailable
 * after a usage limit, until when, why, and the run that saw it. Marks
 * survive a restart of the engine; one whose time has passed is dropped.
 *
 * An invalid file goes to the engine's status and is never written over: the
 * router then reads it as holding no marks, so every account counts as
 * available (an account still out only shows its limit message again).
 * Marks and clears made meanwhile are kept in memory only, used by the
 * router as any mark, and lost when the engine restarts.
 *
 * It also keeps, in memory, what waits for an account as the dispatcher
 * last found it, for the `accounts_exhausted` inbox item (§11).
 */
import { readFile } from "node:fs/promises";
import {
  type AccountMark,
  type AccountMarkRecord,
  type AccountsFile,
  AccountsFileSchema,
  type AccountWait,
} from "@herdr-board/core";
import { writeFileAtomic } from "./atomic.ts";

export class AccountMarks {
  private file: AccountsFile = { marks: [] };
  /** Why the file can't be used; it is then never written. */
  private invalid: string | undefined;
  /** Why the last write failed, until one succeeds. */
  private writeError: unknown;
  private queue: Promise<unknown> = Promise.resolve();
  private waits: AccountWait[] = [];

  private constructor(
    readonly path: string,
    /** Called after the marks changed, for the change feed. */
    private readonly onChange: () => void,
    /** Called after what waits for an account changed, for the change feed. */
    private readonly onWaiting: () => void,
  ) {}

  /** Reads `runtime/accounts.json`; a missing file holds no marks, an invalid one none either. */
  static async load(
    path: string,
    onChange: () => void = () => {},
    onWaiting: () => void = () => {},
  ): Promise<AccountMarks> {
    const marks = new AccountMarks(path, onChange, onWaiting);
    let text: string | undefined;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        marks.invalid = `can't be read (${(error as Error).message})`;
      }
    }
    if (text !== undefined) {
      try {
        const parsed = AccountsFileSchema.safeParse(JSON.parse(text));
        if (parsed.success) marks.file = parsed.data;
        else marks.invalid = `is invalid: ${parsed.error.issues[0]?.message ?? "not a record"}`;
      } catch (error) {
        marks.invalid = `isn't JSON (${(error as Error).message})`;
      }
    }
    return marks;
  }

  /** What's wrong with the file, for the store's problems; `undefined` when nothing is. */
  problem(): string | undefined {
    if (this.invalid !== undefined) {
      return `runtime/accounts.json ${this.invalid}: every account counts as available, and new usage-limit marks are kept in memory only until it is fixed or removed and the engine restarts`;
    }
    if (this.writeError !== undefined) {
      return `writing runtime/accounts.json failed: ${(this.writeError as Error).message ?? this.writeError}`;
    }
    return undefined;
  }

  /** Whether the file could be read. */
  get readable(): boolean {
    return this.invalid === undefined;
  }

  /** The marks whose time hasn't passed at `now`, one per account (the latest). */
  records(now: Date): AccountMarkRecord[] {
    return this.file.marks.filter((m) => Date.parse(m.until) > now.getTime());
  }

  /** The marks as the router reads them (§7.11). */
  marks(now: Date = new Date()): AccountMark[] {
    return this.records(now).map(({ account, until }) => ({ account, until }));
  }

  /** The mark of one account at `now`, if any. */
  markOf(account: string, now: Date): AccountMarkRecord | undefined {
    return this.records(now).find((m) => m.account === account);
  }

  /**
   * Marks an account unavailable until `record.until` (§7.11). An earlier mark
   * that lasts longer stays instead: two runs on one account may hit its
   * weekly limit and then a 429, and it is out until the later of the two.
   * Marks whose time has passed are dropped as it is written.
   */
  mark(record: AccountMarkRecord, now: Date): Promise<void> {
    return this.change((all) => {
      const marks = all.filter((m) => Date.parse(m.until) > now.getTime());
      const until = Date.parse(record.until);
      if (marks.some((m) => m.account === record.account && Date.parse(m.until) > until)) {
        return marks;
      }
      return [...marks.filter((m) => m.account !== record.account), record];
    });
  }

  /** Clears an account's mark (§7.11); returns whether it had one. */
  async clear(account: string, now: Date): Promise<boolean> {
    const had = this.markOf(account, now) !== undefined;
    await this.change((marks) =>
      marks.filter((m) => m.account !== account && Date.parse(m.until) > now.getTime()),
    );
    return had;
  }

  /** Drops the marks of accounts no longer in the config (§12.5): `names` are those that are. */
  keepOnly(names: ReadonlySet<string>): Promise<void> {
    return this.change((marks) =>
      marks.every((m) => names.has(m.account)) ? marks : marks.filter((m) => names.has(m.account)),
    );
  }

  /** What waits for an account, as the dispatcher last found it (§7.11, §11). */
  waiting(): readonly AccountWait[] {
    return this.waits;
  }

  /**
   * Replaces what waits for an account. Each keeps the `since` of the same
   * wait found before (same project, ticket, run kind and run), so the item
   * is as old as the longest wait (§11). For the projects in `cutShort`,
   * where a pass stopped at its cap and didn't see every wait, the waits
   * before that it didn't find again are kept. Tells the change feed only
   * when the list changed.
   */
  setWaiting(
    waits: readonly Omit<AccountWait, "since">[],
    now: Date,
    cutShort: ReadonlySet<string> = new Set(),
  ): void {
    const keyOf = (w: Omit<AccountWait, "since">) =>
      `${w.project}/${w.ticket ?? ""}/${w.run_kind}/${w.run ?? ""}/${w.handoff}`;
    const before = new Map(this.waits.map((w) => [keyOf(w), w]));
    const next: AccountWait[] = waits.map((w) => ({
      ...w,
      since: before.get(keyOf(w))?.since ?? now.toISOString(),
    }));
    // A pass cut short didn't see all of these projects' waits: merge, don't replace.
    const seen = new Set(next.map(keyOf));
    for (const w of this.waits) {
      if (cutShort.has(w.project) && !seen.has(keyOf(w))) next.push(w);
    }
    if (JSON.stringify(next) === JSON.stringify(this.waits)) return;
    this.waits = next;
    this.onWaiting();
  }

  /** Drops what waited in a deleted project. */
  forget(project: string): void {
    this.waits = this.waits.filter((w) => w.project !== project);
  }

  private change(next: (marks: AccountMarkRecord[]) => AccountMarkRecord[]): Promise<void> {
    const work = async () => {
      const marks = next(this.file.marks);
      if (JSON.stringify(marks) === JSON.stringify(this.file.marks)) return;
      this.file = { marks };
      await this.write();
      this.onChange();
    };
    const result = this.queue.catch(() => {}).then(work);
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
