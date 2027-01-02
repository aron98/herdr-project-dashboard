/**
 * The data folder's git history (§5.6): changes are committed in batches, at
 * most one commit per interval. Each commit's message lists the tickets (and
 * other files) that changed and who changed them.
 *
 * The store records every write it makes with its author. Whatever git finds
 * changed that nobody recorded was edited by hand, so it is committed as
 * `manual`, even if the folder watcher missed it.
 */
import { commitStaged, ensureRepository, stageAll } from "./git.ts";

/**
 * Who changed a file (§5.6). `agent:<run>` names the run; `github:<login>`
 * is a change the issue sync brought from GitHub (§14.5).
 */
export type Author = "human" | "system" | "manual" | `agent:${string}` | `github:${string}`;

const AUTHOR_PATTERN =
  /^(human|system|manual|agent:[A-Za-z0-9][A-Za-z0-9._-]*|github:[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?)$/;

export function isAuthor(value: string): value is Author {
  return AUTHOR_PATTERN.test(value);
}

/** One recorded change: a path relative to the data folder, with `/` separators. */
export interface RecordedChange {
  path: string;
  author: Author;
  /** The ticket the change belongs to; derived from the path when absent. */
  ticket?: string | undefined;
}

export interface HistoryOptions {
  /** The data folder. */
  root: string;
  /** Milliseconds between commits (§12.1 `commit_interval`). */
  interval: number;
  /** Called with paths that changed without being recorded: manual edits. */
  onManual?: ((paths: string[]) => void | Promise<void>) | undefined;
  /** Called when a commit fails; the changes stay pending and are tried again. */
  onError?: ((error: unknown) => void) | undefined;
}

/** What a commit is for: its subject, and the folder whose files it changes together. */
export interface CommitAbout {
  subject: string;
  /** Relative to the data folder. */
  folder: string;
}

/** What one commit contained, for callers and tests. */
export interface CommitSummary {
  message: string;
  paths: string[];
}

interface Pending {
  /** Who changed it, for which ticket, in the order they did. */
  changes: { author: Author; ticket: string | undefined }[];
  /** The flush number at which it was last recorded. */
  seq: number;
  /** When it was first recorded, so the message lists authors in the order they acted. */
  order: number;
}

export class History {
  private readonly pending = new Map<string, Pending>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<CommitSummary | undefined> | undefined;
  private seq = 0;
  private recorded = 0;
  private closed = false;
  /** Writes in progress; staging waits for them, and new ones wait for staging. */
  private writers = 0;
  private idle: (() => void) | undefined;
  private gate: Promise<void> | undefined;
  /** Why the last commit failed, until one succeeds. */
  lastError: unknown;

  private constructor(private readonly options: HistoryOptions) {}

  /** Makes the folder a git repository if it isn't one. */
  static async open(options: HistoryOptions): Promise<History> {
    await ensureRepository(options.root);
    return new History(options);
  }

  /**
   * Runs a write and records its changes, so a commit never stages a file
   * between the write and its record.
   */
  async write<T>(
    changes: (result: T) => readonly RecordedChange[],
    fn: () => Promise<T>,
  ): Promise<T> {
    while (this.gate) await this.gate;
    this.writers += 1;
    try {
      const result = await fn();
      for (const change of changes(result)) this.record(change);
      return result;
    } finally {
      this.writers -= 1;
      if (this.writers === 0) this.idle?.();
    }
  }

  /**
   * Runs `fn` while no write is in progress: it waits for the writes under way,
   * and writes started meanwhile wait for it. Used to stage a commit, and to
   * look at files without catching an engine write half done.
   */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    while (this.gate) await this.gate;
    let open!: () => void;
    this.gate = new Promise((resolve) => {
      open = resolve;
    });
    try {
      if (this.writers > 0) {
        await new Promise<void>((resolve) => {
          this.idle = resolve;
        });
        this.idle = undefined;
      }
      return await fn();
    } finally {
      this.gate = undefined;
      open();
    }
  }

  /** Records a change made by `author`; it is committed with the next batch. */
  record(change: RecordedChange): void {
    const entry = this.pending.get(change.path);
    const ticket = change.ticket ?? ticketOfPath(change.path);
    if (entry) {
      if (!entry.changes.some((c) => c.author === change.author && c.ticket === ticket)) {
        entry.changes.push({ author: change.author, ticket });
      }
      entry.seq = this.seq;
    } else {
      this.pending.set(change.path, {
        changes: [{ author: change.author, ticket }],
        seq: this.seq,
        order: this.recorded++,
      });
    }
    this.schedule();
  }

  /** Who has changed `path` since the last commit, in the order they did; empty if nobody. */
  pendingAuthors(path: string): Author[] {
    const authors: Author[] = [];
    for (const { author } of this.pending.get(path)?.changes ?? []) {
      if (!authors.includes(author)) authors.push(author);
    }
    return authors;
  }

  /** Changes the time between commits (`commit_interval`, §12.5); the next commit uses it. */
  setInterval(ms: number): void {
    this.options.interval = ms;
  }

  /** Makes sure a commit happens within the interval, even with nothing recorded. */
  schedule(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush().catch(() => {});
    }, this.options.interval);
    this.timer.unref?.();
  }

  /**
   * Commits everything changed so far now; `about` names what the commit is
   * mostly for. Resolves to what was committed, if anything.
   */
  async flush(about?: CommitAbout): Promise<CommitSummary | undefined> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    while (this.flushing) await this.flushing.catch(() => {});
    this.flushing = this.commit(about);
    try {
      return await this.flushing;
    } finally {
      this.flushing = undefined;
    }
  }

  /** Stops the timer without committing, for a store that failed to open. */
  stop(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Commits what is pending and stops the timer. */
  async close(): Promise<void> {
    await this.flush().catch((error) => this.options.onError?.(error));
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async commit(about?: CommitAbout): Promise<CommitSummary | undefined> {
    const seq = this.seq++;
    let staged: readonly string[];
    let taken: Map<string, Pending>;
    try {
      // Stage while no write is half done; writes started later wait.
      [staged, taken] = await this.exclusive(async () => {
        const staged = await stageAll(this.options.root);
        const stagedSet = new Set(staged);
        const taken = new Map<string, Pending>();
        for (const [path, entry] of this.pending) {
          if (entry.seq <= seq || stagedSet.has(path)) taken.set(path, entry);
        }
        for (const path of taken.keys()) this.pending.delete(path);
        return [staged, taken] as const;
      });
    } catch (error) {
      this.retry(error);
      throw error;
    }
    if (staged.length === 0) {
      this.lastError = undefined;
      return undefined;
    }

    const manual = staged.filter((p) => !taken.has(p));
    const order = (path: string) => taken.get(path)?.order ?? Number.MAX_SAFE_INTEGER;
    const changes = [...staged]
      .sort((a, b) => order(a) - order(b))
      .flatMap((path) =>
        (
          taken.get(path)?.changes ?? [{ author: "manual" as Author, ticket: ticketOfPath(path) }]
        ).map((c) => ({ path, authors: [c.author], ticket: c.ticket })),
      );
    const message = commitMessage(changes, about);
    try {
      await commitStaged(this.options.root, message);
    } catch (error) {
      const stagedSet = new Set(staged);
      for (const [path, entry] of taken) {
        if (stagedSet.has(path)) this.mergeBack(path, entry);
      }
      this.retry(error);
      throw error;
    }
    this.lastError = undefined;
    if (manual.length > 0) await this.options.onManual?.(manual);
    return { message, paths: [...staged] };
  }

  private mergeBack(path: string, entry: Pending): void {
    for (const { author, ticket } of entry.changes) this.record({ path, author, ticket });
  }

  private retry(error: unknown): void {
    this.lastError = error;
    this.options.onError?.(error);
    this.schedule();
  }
}

/** The ticket a data-folder path belongs to: its ticket file or its review folder. */
export function ticketOfPath(path: string): string | undefined {
  const match = /^projects\/[^/]+\/(?:tickets\/([^/]+)\.md|reviews\/([^/]+)\/.+)$/.exec(path);
  return match ? (match[1] ?? match[2]) : undefined;
}

/** Most tickets the subject names; beyond this it gives a count. */
const SUBJECT_TICKETS = 5;

/**
 * The commit message: a subject naming the tickets, then one line per ticket
 * (or other file) with who changed it, e.g. `DASH-42: agent:r-12, manual`.
 */
export function commitMessage(
  given: readonly { path: string; authors: readonly Author[]; ticket?: string | undefined }[],
  about?: CommitAbout,
): string {
  // A whole folder's change is one line, not one per file in it.
  const inFolder = (path: string) => about !== undefined && path.startsWith(`${about.folder}/`);
  const changes = given.map((c) =>
    inFolder(c.path) ? { path: about?.folder as string, authors: c.authors } : c,
  );
  const tickets = new Map<string, Author[]>();
  const files = new Map<string, Author[]>();
  for (const change of changes) {
    const [target, label] = change.ticket ? [tickets, change.ticket] : [files, change.path];
    const authors = target.get(label) ?? [];
    for (const a of change.authors) if (!authors.includes(a)) authors.push(a);
    target.set(label, authors);
  }
  const ticketNames = [...tickets.keys()].sort(compareKeys);
  const fileNames = [...files.keys()].sort();

  let subject: string;
  if (about !== undefined) subject = about.subject;
  else if (ticketNames.length > SUBJECT_TICKETS) subject = `Update ${ticketNames.length} tickets`;
  else if (ticketNames.length > 0) subject = `Update ${ticketNames.join(", ")}`;
  else if (fileNames.length === 1) subject = `Update ${fileNames[0]}`;
  else subject = `Update ${fileNames.length} files`;

  const lines = [
    ...ticketNames.map((t) => `${t}: ${(tickets.get(t) ?? []).join(", ")}`),
    ...fileNames.map((f) => `${f}: ${(files.get(f) ?? []).join(", ")}`),
  ];
  return `${subject}\n\n${lines.join("\n")}\n`;
}

/** Orders `DASH-7` before `DASH-42`. */
function compareKeys(a: string, b: string): number {
  const [pa, na] = splitKey(a);
  const [pb, nb] = splitKey(b);
  return pa < pb ? -1 : pa > pb ? 1 : na - nb;
}

function splitKey(key: string): [string, number] {
  const i = key.lastIndexOf("-");
  return i < 0 ? [key, 0] : [key.slice(0, i), Number(key.slice(i + 1)) || 0];
}
