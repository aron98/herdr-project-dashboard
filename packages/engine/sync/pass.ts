/**
 * One pass of a linked project's sync (§14.5, §14.6): what changed on GitHub
 * since the cursor, new issues, new and deleted tickets, each changed
 * ticket field by field, and the comments. A pass that finds nothing changed
 * writes nothing, and one cut short is made again from the record.
 */
import {
  answeredEntry,
  bodyFromOutside,
  type CommentEntry,
  commentEntries,
  deletedComment,
  discoveryState,
  entriesToPost,
  hiddenLineTrusted,
  type ImportedRead,
  type IssueValues,
  isSyncedLabel,
  issueValues,
  issueValuesOf,
  type Project,
  postedComment,
  postedHash,
  postedId,
  prefixedField,
  readPostedComment,
  type SeenEntry,
  SYNCED_FIELDS,
  type SyncRecord,
  sameField,
  sameValue,
  seeEntries,
  splitHiddenLine,
  splitStatus,
  type Ticket,
  TicketSchema,
  takenFields,
  withGitHubComment,
  withHiddenLine,
  withPostedMarks,
} from "@herdr-board/core";
import { ApiError } from "../api/errors.ts";
import { GitHubError, unreadable } from "../forge/github/app.ts";
import {
  agrees,
  commentIssue,
  type GitHubIssues,
  IssueChanged,
  type IssueDetails,
  type IssueWrite,
  type Login,
  labelNames,
  type RestComment,
  type RestIssue,
} from "../forge/github/issues.ts";
import type { WritePacer } from "../forge/github/limits.ts";
import type { Author } from "../store/commits.ts";
import { DeletedTicketError, type Store, UnknownTicketError } from "../store/store.ts";
import { type IssueChange, older, unsettle, type Written, writeIssue } from "./issue-writer.ts";
import {
  boardBase,
  compareKeys,
  emptyBase,
  exportable,
  exportTicket,
  externalOf,
  githubAuthor,
  ifThere,
  importState,
  type LinkTarget,
  matchedBase,
  relationshipBase,
  setExternal,
  snapshotFor,
} from "./link.ts";
import { type FullSyncConfig, linkedNumber, sameRepoName } from "./linked.ts";
import {
  type Choice,
  definedSides,
  mappedRelations,
  type SyncContext,
  syncRelations,
  syncTicket,
} from "./ticket-sync.ts";

/** The cursor is this much before the newest change read (§14.6). */
const CURSOR_OVERLAP_MS = 60_000;
/** Tickets exported in one pass: the rest go in the next, with a poll in between. */
const EXPORTS_PER_PASS = 30;
/** Issues whose details are read in one request (§14.6). */
const BATCH = 50;

/** GitHub asked for nothing until then, or the budget is the pull requests' (§14.6). */
export class SyncWaits extends Error {
  constructor(readonly until: Date) {
    super(`waiting for GitHub's rate limit until ${until.toISOString()}`);
    this.name = "SyncWaits";
  }
}

/** A ticket whose sync GitHub or the ticket's file refused: tried again later. */
export interface TicketFailure {
  error: string;
  failures: number;
  retryAt: number;
}

/** What the passes of a project keep in memory between them. */
export class PassMemory {
  etags = new Map<string, string>();
  ids = new Map<number, number>();
  failures = new Map<string, TicketFailure>();
  /** Tickets waiting on an invalid file (§14.5). */
  invalid = new Set<string>();
  /** What the last poll of the project's items cost (§14.6). */
  projectCost: number | undefined;
  /** The cursor the last poll's lists ask for, taken once another has read them too (§14.6). */
  nextCursor: string | undefined;
  /** What a pass cut short had refused already, by ticket: the next one says it again. */
  refusals = new Map<string, string[]>();
}

export interface PassRequest {
  /** Read what changed on GitHub. */
  poll: boolean;
  /** Look every linked issue up (§14.5). */
  sweep: boolean;
  /** Tickets whose issue is gone, to be exported again. */
  exports: readonly string[];
}

export interface PassOptions {
  store: Store;
  project: Project;
  sync: FullSyncConfig;
  target: LinkTarget;
  /** Its writes paced, and called off when the project is unlinked. */
  issues: GitHubIssues;
  pacer: WritePacer;
  record: SyncRecord;
  memory: PassMemory;
  now: () => Date;
  save: () => Promise<void>;
  move: (key: string, to: string, author: Author) => Promise<Ticket>;
  notice: (kind: "sync_refused" | "sync_unlinked", key: string, reason: string) => Promise<void>;
  /** Throws when the pass is called off, or when the budget has no room for `kind`. */
  gate: (kind: "read" | "write") => void;
  /** How long a ticket that failed `failures` times waits. */
  retryAfterMs: (failures: number) => number;
}

/** What a pass leaves to the next. */
export interface PassResult {
  /** More is to be done at once: the exports of a large batch. */
  more: boolean;
  /** The next issue or comment may be made only then (§14.6). */
  createAt?: Date;
  /** Reads wait until then; the writes were made. */
  readAt?: Date;
}

export class SyncPass {
  private readonly slug: string;
  private readonly exportOnly: boolean;
  private readonly numberOf = new Map<string, number>();
  private readonly keyOf = new Map<number, string>();
  private readonly queue = new Set<string>();
  private readonly again = new Set<number>();
  /** Something the poll read couldn't be taken yet: the next one reads it again. */
  private readAgain = false;
  private readonly context: SyncContext;
  private readonly ours: (login: Login) => boolean;

  constructor(private readonly o: PassOptions) {
    this.slug = o.project.slug;
    this.exportOnly = o.sync.direction === "export";
    const app = o.target.appSlug.toLowerCase();
    const people = new Set(o.sync.people.map((p) => p.toLowerCase()));
    const isApp = (login: Login) =>
      login !== null && [app, `${app}[bot]`].includes(login.toLowerCase());
    const isPerson = (login: Login) => login !== null && people.has(login.toLowerCase());
    this.ours = (login) => isApp(login) || isPerson(login);
    for (const [key, base] of Object.entries(o.record.tickets)) this.know(key, base.issue);
    this.context = {
      store: o.store,
      slug: this.slug,
      project: o.project,
      sync: o.sync,
      target: o.target,
      issues: o.issues,
      record: o.record,
      now: o.now,
      save: o.save,
      isApp,
      isPerson,
      numberOf: this.numberOf,
      keyOf: this.keyOf,
      idOf: (n) => this.idOf(n),
      ticketFor: (n) => this.ticketFor(n),
      move: o.move,
      refused: (key, reasons) => this.refused(key, reasons),
      reread: async (n) => (await this.readIssues([n])).get(n),
      also: (key) => {
        this.queue.add(key);
      },
    };
  }

  async run(request: PassRequest): Promise<PassResult> {
    const { record, memory } = this.o;
    const result: PassResult = { more: false };
    memory.invalid.clear();
    for (const key of memory.failures.keys()) {
      if (!this.o.store.ticket(this.slug, key)) memory.failures.delete(key);
    }
    await this.reconcile();
    this.o.gate("write");
    await this.finishExports();
    await this.deletedTickets();

    let poll: Awaited<ReturnType<SyncPass["poll"]>> | undefined;
    if (request.poll) {
      try {
        this.o.gate("read");
        poll = await this.poll();
        if (request.sweep) await this.sweep();
      } catch (error) {
        // Reads go last under rate pressure: the board's writes still go out.
        if (!(error instanceof SyncWaits)) throw error;
        poll = undefined;
        result.readAt = error.until;
      }
    }
    const again = record.again ?? [];
    if (poll) await this.unlinkedIssues(poll.issues.filter((i) => !this.keyOf.has(i.number)));
    for (const n of again) {
      const key = this.keyOf.get(n);
      if (key !== undefined) this.queue.add(key);
    }
    if (poll) {
      // Imported before tickets recorded it: whose text they are is read now (§14.7).
      for (const key of Object.keys(record.tickets)) {
        if (this.o.store.ticket(this.slug, key)?.from_outside === "unknown") this.queue.add(key);
      }
    }

    await this.syncQueue();
    const exported = await this.exportTickets(request.exports);
    result.more = exported.more;
    if (exported.createAt) result.createAt = exported.createAt;
    // Again: new issues let pending relationships go, and a sync may ask for another.
    await this.syncQueue();

    if (this.o.sync.comments) {
      for (const key of this.numberOf.keys()) {
        // A comment is told from a new one by its id on the ticket's entry.
        if (!this.isInvalid(key)) await this.markEntries(key);
      }
      if (!this.exportOnly && !result.readAt) {
        await this.commentsDue();
        await this.commentsIn(poll?.comments ?? []);
      }
      const createAt = await this.commentsOut();
      if (createAt) result.createAt = createAt;
    }

    // Only now: a pass cut short reads the same changes again.
    const left = [...this.again];
    if (!sameValue(left, again)) {
      if (left.length > 0) record.again = left;
      else delete record.again;
      await this.o.save();
    }
    if (poll && this.readAgain) memory.etags.clear();
    else if (poll) await this.moveCursor(poll);
    memory.refusals.clear();
    return result;
  }

  /**
   * Takes what a poll read as seen (§14.6), but moves the cursor only as far
   * as the poll before read too: a list that lacked something, as GitHub's
   * copies may for a moment, is made good by the next one.
   */
  private async moveCursor(poll: { cursor: string | null; etags: Map<string, string> }) {
    const { record, memory } = this.o;
    const { nextCursor } = memory;
    const read = poll.cursor === record.cursor ? undefined : (poll.cursor ?? undefined);
    memory.nextCursor = read;
    // With another list to come, that one is to be read whole, not as unchanged.
    memory.etags = read === undefined ? poll.etags : new Map();
    if (read === undefined || nextCursor === undefined || read < nextCursor) return;
    if (read === nextCursor) memory.nextCursor = undefined;
    record.cursor = nextCursor;
    await this.o.save();
  }

  /**
   * Settles one waiting field as the person chose (§14.5), or throws why it
   * can't: it never leaves the field waiting without saying so (§13.3).
   */
  async resolve(key: string, choice: Choice): Promise<void> {
    await this.reconcile();
    this.o.gate("write");
    const number = this.numberOf.get(key);
    const gone = () => new ApiError(409, "no_conflict", `${key} has no issue any more`);
    if (number === undefined) throw gone();
    if (this.exportOnly && choice.take === "github") {
      throw new ApiError(
        409,
        "no_conflict",
        `${this.slug} is a mirror (direction = "export"): the board's values are written`,
      );
    }
    const read = await this.readIssues([number]);
    const found = read.get(number);
    const base = this.o.record.tickets[key];
    if (!base) throw gone();
    if (
      !found ||
      (base.updated_at !== null && older(found.issue, { updated_at: base.updated_at }))
    ) {
      throw new ApiError(503, "unavailable", `GitHub's answer about #${number} is out of date`);
    }
    await syncTicket(this.context, key, found.issue, found.details, choice);
    const after = this.o.record.tickets[key];
    if (!after) throw gone();
    if (after.conflicts.includes(choice.field)) {
      throw new ApiError(409, "conflict_changed", `${key}'s ${choice.field} still waits`, {
        ticket: key,
        field: choice.field,
      });
    }
  }

  // ── The record and the tickets ─────────────────────────────────────────────

  private know(key: string, number: number): void {
    this.numberOf.set(key, number);
    this.keyOf.set(number, key);
  }

  private forget(key: string): void {
    const number = this.numberOf.get(key);
    this.numberOf.delete(key);
    if (number !== undefined) this.keyOf.delete(number);
    this.o.memory.failures.delete(key);
    delete this.o.record.tickets[key];
  }

  /**
   * What changed outside the sync: `external` taken off or changed by hand,
   * and another `[sync] status`, which reads and writes a state elsewhere.
   */
  private async reconcile(): Promise<void> {
    const { store, record, target } = this.o;
    let changed = false;
    for (const [key, base] of Object.entries(record.tickets)) {
      const ticket = store.ticket(this.slug, key);
      if (!ticket || linkedNumber(ticket, target.repo) === base.issue) continue;
      this.forget(key);
      changed = true;
      if (linkedNumber(ticket, target.repo) === undefined) {
        record.unlinked = [...new Set([...(record.unlinked ?? []), key])];
      }
    }
    if (record.status !== target.status) {
      if (record.status !== undefined) {
        for (const base of Object.values(record.tickets)) base.github.status = [];
      }
      record.status = target.status;
      changed = true;
    }
    if (this.exportOnly) {
      // Waiting since the project was `two_way`: the board's values go out (§12.5).
      for (const [key, base] of Object.entries(record.tickets)) {
        if (base.conflicts.length > 0) this.queue.add(key);
      }
    }
    for (const ticket of store.tickets(this.slug)) {
      if (record.entries?.[ticket.key]) continue;
      record.entries ??= {};
      // Seen for the first time: nobody knows who wrote these, so they stay local.
      record.entries[ticket.key] = [...seeEntries([], ticket.body, "system")];
      changed = true;
    }
    if (changed) await this.o.save();
  }

  private ticketPath(key: string): string {
    return `projects/${this.slug}/tickets/${key}.md`;
  }

  /** Whether a ticket's file is invalid: its sync waits until it is fixed (§14.5). */
  private isInvalid(key: string): boolean {
    if (this.o.store.problemsWith(this.ticketPath(key)).length === 0) return false;
    this.o.memory.invalid.add(key);
    return true;
  }

  /** Whether the board changed a ticket since its base. */
  private changed(ticket: Ticket): boolean {
    const { record, project, target } = this.o;
    const base = record.tickets[ticket.key];
    if (!base) return false;
    const { parent: _, depends_on: __, body, ...now } = boardBase(ticket);
    const { parent, depends_on, body: was, ...then } = base.board;
    if (!sameValue(now, { ...then }) || !sameField("body", body, was)) return true;
    const mapped = mappedRelations(ticket, this.numberOf);
    if (mapped.parent !== parent) return true;
    if (!sameValue([...mapped.depends_on].sort(), [...depends_on].sort())) return true;
    const status = base.github.status;
    if (status === undefined) return false;
    if (status.length === 0) return true;
    const waits = base.left.includes("status") || base.conflicts.includes("status");
    const shows = issueValuesOf(ticket, project.workflow, target).status;
    return !waits && !sameField("status", shows, status);
  }

  private async refused(key: string, more: readonly string[]): Promise<void> {
    // A sync worked out again says the same again.
    const { refusals } = this.o.memory;
    const reasons = [...new Set([...(refusals.get(key) ?? []), ...more])];
    refusals.set(key, reasons);
    await this.o.notice("sync_refused", key, reasons.join("\n"));
  }

  // ── Reading GitHub ─────────────────────────────────────────────────────────

  private async idOf(number: number): Promise<number> {
    const known = this.o.memory.ids.get(number);
    if (known !== undefined) return known;
    const issue = await this.o.issues.get(number);
    this.o.memory.ids.set(number, issue.id);
    return issue.id;
  }

  private async poll() {
    const { issues, record, memory, sync, target } = this.o;
    const since = record.cursor ?? before(record.link.at);
    const etag = (list: string) => memory.etags.get(`${list} ${since}`);
    const changed = await issues.changed(since, etag("issues"));
    const wantsComments = sync.comments && !this.exportOnly;
    const comments = wantsComments
      ? await issues.changedComments(record.cursor === null ? undefined : since, etag("comments"))
      : { items: [], etag: undefined };
    let newest = record.cursor === null ? undefined : Date.parse(record.cursor);
    for (const { updated_at } of [...(changed.items ?? []), ...(comments.items ?? [])]) {
      const cursor = Date.parse(updated_at) - CURSOR_OVERLAP_MS;
      if (newest === undefined || cursor > newest) newest = cursor;
    }
    const cursor = newest === undefined ? null : new Date(newest).toISOString();
    // A cursor that moves asks another question, whose first answer is whole.
    const etags = new Map<string, string>();
    if (cursor === record.cursor) {
      if (changed.etag) etags.set(`issues ${since}`, changed.etag);
      if (comments.etag) etags.set(`comments ${since}`, comments.etag);
    }

    for (const issue of changed.items ?? []) {
      memory.ids.set(issue.number, issue.id);
      const key = this.keyOf.get(issue.number);
      const base = key !== undefined ? record.tickets[key] : undefined;
      if (key !== undefined && base && issue.updated_at !== base.updated_at) this.queue.add(key);
    }
    // Written, or read as it changed: the same `updated_at` may hide a change.
    for (const [key, base] of Object.entries(record.tickets)) {
      if (base.unsettled !== undefined) this.queue.add(key);
    }
    if (target.status === "project" && target.project) {
      const { options, cost } = await issues.projectItems(target.project);
      memory.projectCost = cost;
      for (const [key, base] of Object.entries(record.tickets)) {
        const known =
          base.github.status ?? issueValuesOf(base.board, this.o.project.workflow, target).status;
        const option = known.find((s) => s.startsWith("project:"))?.slice("project:".length);
        const now = options.get(base.issue) ?? undefined;
        if (now?.toLowerCase() !== option?.toLowerCase()) this.queue.add(key);
      }
    } else memory.projectCost = undefined;
    return { issues: changed.items ?? [], comments: comments.items ?? [], cursor, etags };
  }

  /**
   * Issues as they are now, with their details; one that is gone from the
   * repository unlinks its ticket (§14.5) and is left out. So is one that is
   * changing just now, or that GitHub's two APIs disagree about: it is in
   * `again` then.
   */
  private async readIssues(
    numbers: readonly number[],
  ): Promise<Map<number, { issue: RestIssue; details: IssueDetails }>> {
    const { issues, target, memory } = this.o;
    const found = new Map<number, RestIssue>();
    const read = async (n: number) => {
      this.o.gate("write");
      found.delete(n);
      const issue = await this.lookUp(n);
      if (issue === "gone") await this.lose(n);
      else if (issue === "unsure") this.unsure(n);
      else {
        found.set(n, issue);
        memory.ids.set(n, issue.id);
      }
    };
    for (const n of numbers) await read(n);
    const details = await issues.details([...found.keys()], target.project?.field?.name);
    // Changed between the two reads: what one says of the other may be wrong.
    const changed = (issue: RestIssue) => {
      const d = details.get(issue.number);
      return d !== undefined && !agrees(issue, d);
    };
    const moved = [...found.values()].filter(changed);
    for (const { number } of moved) await read(number);
    if (moved.length > 0) {
      const numbers = moved.map((i) => i.number).filter((n) => found.has(n));
      for (const [n, d] of await issues.details(numbers, target.project?.field?.name)) {
        details.set(n, d);
      }
    }
    const result = new Map<number, { issue: RestIssue; details: IssueDetails }>();
    for (const [n, issue] of found) {
      const d = details.get(n);
      if (d && !changed(issue)) result.set(n, { issue, details: d });
      else if (d) this.again.add(n);
      else this.unsure(n);
    }
    return result;
  }

  /** Whether an issue read is the linked repository's: a transferred one redirects. */
  private isHere(issue: RestIssue): boolean {
    const match = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(issue.html_url);
    if (!match) return true;
    const { repo, fullName } = this.o.target;
    const name = match[1] as string;
    return sameRepoName(name, repo) || sameRepoName(name, fullName ?? repo);
  }

  // ── Issues that are gone (§14.5) ───────────────────────────────────────────

  /**
   * An issue as it is now. One answer isn't enough to call it gone: GitHub's
   * other API must agree, or it is `unsure`.
   */
  private async lookUp(number: number): Promise<RestIssue | "gone" | "unsure"> {
    const { issues, target } = this.o;
    try {
      const issue = await issues.get(number);
      if (this.isHere(issue)) return issue;
    } catch (error) {
      if (!isGone(error)) throw error;
    }
    const info = await issues.info();
    if (!info.hasIssues) throw new Error(`${target.repo} has its issues turned off`);
    return (await issues.present([number], info.fullName)).has(number) ? "unsure" : "gone";
  }

  /**
   * GitHub both has an issue and hasn't: nothing follows from that. It is a
   * failure of its ticket, tried again later, or, without one, of the pass.
   */
  private unsure(number: number): void {
    const message = `GitHub's answers about #${number} don't agree`;
    const key = this.keyOf.get(number);
    if (key === undefined) throw new GitHubError(message, 0);
    this.again.add(number);
    this.fails(key, message);
  }

  private async lose(number: number): Promise<void> {
    const { store, record, now } = this.o;
    const key =
      this.keyOf.get(number) ?? (record.missing ?? []).find((m) => m.issue === number)?.ticket;
    if (key === undefined) return;
    this.queue.delete(key);
    if (store.ticket(this.slug, key)) {
      const unlink = (current: Ticket): Ticket => {
        // Another issue's by now, by hand: that link is the person's.
        if (linkedNumber(current, this.o.target.repo) !== number) return current;
        const { external: _, ...ticket } = current;
        return TicketSchema.parse({ ...ticket, updated: now().toISOString() });
      };
      await ifThere(() => store.updateTicket(this.slug, key, unlink, "system"));
    }
    this.forget(key);
    record.unlinked = [...new Set([...(record.unlinked ?? []), key])];
    if (record.missing) record.missing = record.missing.filter((m) => m.ticket !== key);
    await this.o.save();
    await this.o.notice(
      "sync_unlinked",
      key,
      `its issue #${number} was deleted or transferred to another repository; the ticket stays, unlinked (board sync now ${this.slug} --export ${key} makes it a new issue)`,
    );
  }

  private async sweep(): Promise<void> {
    const { issues, record, now, target } = this.o;
    const missing = (record.missing ?? []).map((m) => m.issue);
    const numbers = [...this.keyOf.keys(), ...missing];
    if (numbers.length > 0) {
      const info = await issues.info();
      if (!info.hasIssues) throw new Error(`${target.repo} has its issues turned off`);
      const present = await issues.present(numbers, info.fullName);
      for (const n of numbers) {
        if (!present.has(n) && (await this.lookUp(n)) === "gone") await this.lose(n);
      }
    }
    record.swept_at = now().toISOString();
    await this.o.save();
  }

  // ── Deleted tickets (§14.5) ────────────────────────────────────────────────

  private async deletedTickets(): Promise<void> {
    const { store, record } = this.o;
    for (const [key, base] of Object.entries(record.tickets)) {
      if (store.ticket(this.slug, key)) continue;
      if (!(await store.isDeleted({ project: this.slug, ticket: key }))) {
        // A file that can't be read isn't a deleted ticket: it waits.
        this.o.memory.invalid.add(key);
        continue;
      }
      const number = this.numberOf.get(key) as number;
      if (!(await this.closeDeleted(key, number))) {
        // Its file is back: the issue is opened again by its next sync.
        unsettle(base, "written");
        await this.o.save();
        this.queue.add(key);
        continue;
      }
      // Relationships to it stay on GitHub: the board has nothing to say of them.
      for (const base of Object.values(record.tickets)) {
        if (base.board.parent === key && base.github.parent === undefined) {
          base.github.parent = number;
          if (!base.left.includes("parent")) base.left.push("parent");
        }
        if (base.board.depends_on.includes(key) && base.github.depends_on === undefined) {
          base.github.depends_on = base.board.depends_on
            .map((k) => this.numberOf.get(k))
            .filter((n) => n !== undefined);
          if (!base.left.includes("depends_on")) base.left.push("depends_on");
        }
      }
      this.forget(key);
      if (record.entries) delete record.entries[key];
      await this.o.save();
    }
  }

  /** Closes a deleted ticket's issue, unless the ticket's file is back meanwhile: then `false`. */
  private async closeDeleted(key: string, number: number): Promise<boolean> {
    const { store, issues } = this.o;
    const back = () => store.ticket(this.slug, key) !== undefined;
    this.o.gate("write");
    try {
      const issue = await this.lookUp(number);
      if (issue === "unsure") throw new GitHubError(`GitHub's answers about #${number} differ`, 0);
      if (issue !== "gone") {
        // Made by an earlier try that failed after it, or whose answer was lost.
        const id = postedId({ at: "deleted", text: key });
        if (!(await this.postedOn(number)).some((c) => c.posted === id)) {
          await issues.postComment(number, () => {
            if (back()) throw new NothingToSend();
            return deletedComment(key, id);
          });
        }
        await issues.change(number, (fresh) => {
          if (back()) throw new NothingToSend();
          return fresh.state === "open"
            ? { state: "closed", state_reason: "not_planned" }
            : undefined;
        });
      }
    } catch (error) {
      if (error instanceof NothingToSend) return false;
      // Deleted just now, or an answer about one of its parts only.
      if (!isGone(error) || (await this.lookUp(number)) !== "gone") throw error;
    }
    return !back();
  }

  // ── Issues without a ticket (§14.5, §14.3) ─────────────────────────────────

  private async unlinkedIssues(changed: readonly RestIssue[]): Promise<void> {
    const { record, store, target } = this.o;
    if (this.exportOnly || changed.length === 0) return;
    const before = record.refused;
    // A change of one of several issues with a ticket's line may free the others.
    const lines = new Set(changed.map((i) => splitHiddenLine(i.body).key));
    const touched = before.filter(
      (r) => lines.has(r.ticket) || r.issues.some((n) => changed.some((i) => i.number === n)),
    );
    const found = new Map(changed.map((i) => [i.number, i]));
    for (const n of touched.flatMap((r) => r.issues)) {
      if (found.has(n) || this.keyOf.has(n)) continue;
      const issue = await this.lookUp(n);
      if (issue === "unsure") this.unsure(n);
      else if (issue !== "gone") found.set(n, issue);
    }
    const wasRefused = new Set(touched.flatMap((r) => r.issues));
    const newest = record.link.newest;
    const isNew = (i: RestIssue) =>
      newest !== undefined
        ? i.number > newest
        : Date.parse(i.created_at) >= Date.parse(record.link.at);
    const candidates = [...found.values()]
      .filter(
        (i) => splitHiddenLine(i.body).key !== undefined || wasRefused.has(i.number) || isNew(i),
      )
      .sort((a, b) => a.number - b.number);
    if (candidates.length === 0) return;
    // Read again with their details: both of one moment (§14.5).
    const read = await this.readIssues(candidates.map((i) => i.number));
    const byLine = new Map<string, RestIssue[]>();
    const fresh: RestIssue[] = [];
    for (const { number } of candidates) {
      const now = read.get(number);
      if (!now) {
        this.readAgain = true;
        continue;
      }
      const { issue, details: d } = now;
      const key = splitHiddenLine(issue.body).key;
      const trusted = key !== undefined && hiddenLineTrusted(d.author, d.lastEditor, this.ours);
      if (trusted && store.ticket(this.slug, key)) {
        byLine.set(key, [...(byLine.get(key) ?? []), issue]);
      } else if (issue.state === "open" && (isNew(issue) || wasRefused.has(issue.number))) {
        fresh.push(issue);
      }
    }
    const refused = before.filter((r) => !touched.includes(r));
    for (const [key, list] of byLine) {
      const ticket = store.ticket(this.slug, key) as Ticket;
      const linked = linkedNumber(ticket, target.repo);
      const numbers = list.map((i) => i.number);
      if (linked === undefined && record.unlinked?.includes(key)) continue;
      // Also a deleted ticket's whose file is back: it has the issue still.
      if (list.length === 1 && (linked === undefined || linked === numbers[0])) {
        const issue = list[0] as RestIssue;
        await this.match(key, issue, read.get(issue.number)?.details as IssueDetails);
        continue;
      }
      const reason =
        linked !== undefined
          ? `they carry ${key}'s hidden line, but ${key} is linked to #${linked}`
          : `they all carry ${key}'s hidden line`;
      refused.push({ ticket: key, issues: numbers, reason });
      if (!before.some((r) => r.ticket === key && sameValue(r.issues, numbers))) {
        await this.refused(key, [
          `issues ${numbers.map((n) => `#${n}`).join(", ")} match nothing: ${reason}; take the line out of the wrong one on GitHub`,
        ]);
      }
    }
    if (!sameValue(refused, before)) {
      record.refused = refused;
      await this.o.save();
    }
    for (const issue of fresh) {
      this.o.gate("write");
      await this.importIssue(issue, read.get(issue.number)?.details as IssueDetails, false);
    }
  }

  /** Links an issue to the ticket its trusted hidden line names, as after a lost base (§14.5). */
  private async match(key: string, issue: RestIssue, details: IssueDetails): Promise<void> {
    const { store, project, sync, target, record, now, issues } = this.o;
    const external = externalOf(target.repo, issue);
    const ticket = await ifThere(() => setExternal(store, this.slug, key, external, now));
    if (!ticket) return;
    this.know(key, issue.number);
    const base = matchedBase(
      project,
      { sync, import: "open", into: this.triage() },
      target,
      { details: new Map([[issue.number, details]]) },
      ticket,
      issue,
      now,
    );
    // The board's own last word, as of a ticket that was deleted and is back:
    // nobody changed the state on GitHub, so the ticket's goes to it.
    const { status } = base.github;
    const board = issueValuesOf(ticket, project.workflow, target).status;
    if (
      status !== undefined &&
      splitStatus(status).state !== splitStatus(board).state &&
      this.context.isApp(details.history.state?.actor ?? null)
    ) {
      base.conflicts = base.conflicts.filter((f) => f !== "status");
      base.left = base.left.filter((f) => f !== "status");
    }
    if (base.conflicts.length > 0) base.conflicts_since = now().toISOString();
    base.github.status ??= issueValues(snapshotFor(issue, details, target), target).status;
    await relationshipBase({
      issues,
      target,
      ticket,
      issue: issue.number,
      details,
      numberOf: this.numberOf,
      idOf: this.o.memory.ids,
      canWrite: () => false,
      base,
    });
    unsettle(base, "read");
    record.tickets[key] = base;
    if (record.missing) record.missing = record.missing.filter((m) => m.ticket !== key);
    this.commentsAreDue(issue.number);
    await this.o.save();
    this.queue.add(key);
  }

  private triage(): string {
    const { workflow } = this.o.project;
    return discoveryState(workflow) ?? this.o.record.link.into;
  }

  /**
   * Makes a ticket of an issue (§14.5). A new one starts in triage with the
   * labels and type `people` gave it, and loses the others; an `old` one,
   * there before the link, is taken as at the first import: what the board
   * doesn't take is left on GitHub.
   */
  private async importIssue(
    issue: RestIssue,
    details: IssueDetails,
    old: boolean,
  ): Promise<string> {
    const { store, project, target, record, now } = this.o;
    const snapshot = snapshotFor(issue, details, target);
    const taken = takenFields(snapshot, details, this.ours);
    const at = now().toISOString();
    const status = importState(project, { into: this.triage() }, issue);
    const ticket = await store.createTicket(
      this.slug,
      (key) =>
        TicketSchema.parse({
          key,
          type: taken.type ?? "task",
          title: taken.title.trim() || `Issue #${issue.number}`,
          status,
          ...(taken.labels.length > 0 ? { labels: taken.labels } : {}),
          ...(taken.priority !== 3 ? { priority: taken.priority } : {}),
          ...(taken.risk ? { risk: taken.risk } : {}),
          external: externalOf(target.repo, issue),
          ...(bodyFromOutside(details, this.ours) ? { from_outside: "waiting" } : {}),
          created: at,
          updated: at,
          body: taken.body,
        }),
      githubAuthor(details.author ?? issue.user?.login ?? null),
    );
    const key = ticket.key;
    this.know(key, issue.number);
    const theirs = issueValues(snapshot, target);
    const base = emptyBase(issue, ticket, now, details);
    // Before it is written: a pass may be cut short in between.
    unsettle(base, "line");
    const { project: board } = target;
    base.importing = {
      old,
      read: {
        updated_at: issue.updated_at,
        labels: Object.fromEntries(
          labelNames(issue).map((l) => [l, details.labelActors[l] ?? null]),
        ),
        type: issue.type?.name ?? null,
        type_by: details.issueTypeActor,
        option: board ? (details.projectStatus[board.id] ?? null) : null,
      },
    };
    base.board.parent = null;
    base.board.depends_on = [];
    let shown = theirs;
    const mine = issueValuesOf(ticket, project.workflow, target);
    if (!old) {
      // The board's values, but for a type nobody gave it (§14.5).
      shown = { ...mine, type: taken.type === null ? [] : theirs.type };
      const kept = new Set(shown.labels);
      const removed = snapshot.labels.filter((l) => {
        const field = prefixedField(l);
        if (field === undefined) return isSyncedLabel(l) && !kept.has(l);
        if (field === "status") return false;
        return !(shown[field] as readonly string[]).includes(l) && l !== "priority:3";
      });
      const type = shown.type.find((t) => !t.startsWith("type:")) ?? null;
      if (issue.type?.name && type === null) removed.push(`issue type ${issue.type.name}`);
      if (removed.length > 0) base.removed = removed;
    }
    for (const field of ["title", "body", "type", "labels", "priority", "risk"] as const) {
      if (sameField(field, shown[field], mine[field])) continue;
      (base.github as Record<string, unknown>)[field] = shown[field];
      base.left.push(field);
    }
    base.github.status = shown.status;
    if (!sameField("status", shown.status, mine.status)) base.left.push("status");
    record.tickets[key] = base;
    // With the base: a pass cut short from here on still reads them (§14.4).
    this.commentsAreDue(issue.number);
    await this.o.save();

    try {
      await this.finishImport(key, issue, details);
    } catch (error) {
      if (!(error instanceof IssueChanged)) throw error;
      // It doesn't hold still: the next sync does the rest.
      this.again.add(issue.number);
    }
    return key;
  }

  /**
   * The writes that end an import, at once or after a pass that was cut short:
   * they go by what the import read, so nothing of the new issue counts as a
   * change someone made to the ticket.
   */
  private async finishImport(key: string, issue: RestIssue, details: IssueDetails): Promise<void> {
    const { record, project, target } = this.o;
    const base = record.tickets[key];
    if (!base?.importing) return;
    const { old, read } = base.importing;
    if (read) {
      const shown = {
        ...issueValuesOf(base.board, project.workflow, target),
        ...definedSides(base),
      };
      const written = await this.writeImported(issue.number, read, key, old ? undefined : shown);
      // What was read stays the base: a change made since is the next poll's.
      if (written) unsettle(base, "line", written.updatedAt);
      base.importing = { old };
      await this.o.save();
    }
    await syncRelations(this.context, key, issue, details, { adopt: old });
    delete base.importing;
    await this.o.save();
  }

  /**
   * Writes an imported issue's hidden line and, for a new one, takes off what
   * its ticket doesn't have of it as it was `read` (`shown` is what it is to have),
   * but nothing that anyone changed since.
   */
  private async writeImported(
    n: number,
    read: ImportedRead,
    key: string,
    shown: IssueValues | undefined,
  ): Promise<Written | undefined> {
    const { target, issues } = this.o;
    for (let attempt = 1; ; attempt++) {
      const found = await this.context.reread(n);
      if (!found) return undefined;
      const { issue } = found;
      if (older(issue, read)) throw new IssueChanged(n);
      const write: IssueWrite = { body: withHiddenLine(issue.body ?? "", key) };
      let labels = labelNames(issue);
      let option: IssueChange["option"];
      if (shown) {
        const has = [
          ...shown.labels,
          ...shown.type.filter((t) => t.startsWith("type:")),
          ...shown.priority,
          ...shown.risk,
          ...shown.status.filter((s) => s.startsWith("status:")),
        ];
        // One of the person's own by now is theirs, whoever set it first.
        const theirs = (now: Login | undefined, was: Login | undefined) =>
          this.ours(now ?? null) && !this.ours(was ?? null);
        const off = Object.keys(read.labels).filter((l) => {
          const field = prefixedField(l);
          if (has.includes(l) || (field === undefined && !isSyncedLabel(l))) return false;
          if (field === "status") return target.status === "label";
          return !theirs(found.details.labelActors[l], read.labels[l]);
        });
        const status = has.filter((l) => l.startsWith("status:"));
        labels = [...labels.filter((l) => !off.includes(l)), ...status];
        const type = shown.type.find((t) => !t.startsWith("type:")) ?? null;
        const was = read.type;
        if (
          type !== was &&
          was === (issue.type?.name ?? null) &&
          !theirs(found.details.issueTypeActor, read.type_by)
        ) {
          write.type = type;
        }
        const { project } = target;
        const to = shown.status.find((s) => s.startsWith("project:"))?.slice("project:".length);
        const known = project?.field?.options.find(
          (o) => o.name.toLowerCase() === to?.toLowerCase(),
        );
        if (target.status === "project" && project && known) {
          const from = read.option;
          const now = found.details.projectStatus[project.id] ?? null;
          if (from === now && from !== known.name) {
            option = { project, from, to: known.name, id: known.id };
          }
        }
      }
      try {
        return await writeIssue(issues, issue, { write, labels, option });
      } catch (error) {
        if (!(error instanceof IssueChanged) || attempt >= 3) throw error;
      }
    }
  }

  /** An issue linked now: the comments it has come in, by this pass or a later one (§14.4). */
  private commentsAreDue(number: number): void {
    const { record, sync } = this.o;
    if (!sync.comments || this.exportOnly) return;
    record.comments_due = [...new Set([...(record.comments_due ?? []), number])];
  }

  private async ticketFor(number: number): Promise<{ key: string } | { reason: string }> {
    const known = this.keyOf.get(number);
    if (known !== undefined) return { key: known };
    const { target, record, store } = this.o;
    if (record.refused.some((r) => r.issues.includes(number))) {
      return { reason: `#${number} matches no ticket: its hidden line clashes` };
    }
    const read = (await this.readIssues([number])).get(number);
    // Changing, or not told of: the relationship waits for a real answer.
    if (!read && this.again.has(number)) throw new IssueChanged(number);
    if (!read) return { reason: `#${number} is gone` };
    const { issue, details } = read;
    const key = splitHiddenLine(issue.body).key;
    const ticket = key !== undefined ? store.ticket(this.slug, key) : undefined;
    if (
      ticket &&
      linkedNumber(ticket, target.repo) === undefined &&
      !record.unlinked?.includes(ticket.key) &&
      hiddenLineTrusted(details.author, details.lastEditor, this.ours)
    ) {
      await this.match(ticket.key, issue, details);
      return { key: ticket.key };
    }
    const newest = record.link.newest;
    const old = newest !== undefined && number <= newest;
    return { key: await this.importIssue(issue, details, old) };
  }

  // ── New tickets (§14.5) ────────────────────────────────────────────────────

  /**
   * Exports cut short, or whose answer never came, after their issue was
   * made: the issue is found by the App's line, and gets what it lacks. One
   * that can't be finished yet stays listed, so no second issue is made.
   */
  private async finishExports(): Promise<void> {
    const { record, store, issues, memory, now } = this.o;
    const cut = record.exporting ?? [];
    if (cut.length === 0) return;
    const listed = cut.some((k) => !record.tickets[k]) ? await issues.list() : [];
    const waiting: string[] = [];
    for (const key of cut) {
      if (!record.tickets[key]) {
        const made = listed.find(
          (i) =>
            splitHiddenLine(i.body).key === key &&
            !this.keyOf.has(i.number) &&
            this.context.isApp(i.user?.login ?? null),
        );
        if (!made) continue;
        if (!store.ticket(this.slug, key)) {
          // Deleted as its issue was made: closed like any deleted ticket's (§14.5).
          // A file that can't be read isn't a deleted ticket: it waits.
          const deleted = await store.isDeleted({ project: this.slug, ticket: key });
          if (!deleted || !(await this.closeDeleted(key, made.number))) waiting.push(key);
          continue;
        }
        const read = (await this.readIssues([made.number])).get(made.number);
        if (!read) {
          if (this.again.has(made.number)) waiting.push(key);
          continue;
        }
        await this.match(key, read.issue, read.details);
        if (!record.tickets[key]) {
          waiting.push(key);
          continue;
        }
      }
      if ((memory.failures.get(key)?.retryAt ?? 0) > now().getTime()) {
        waiting.push(key);
        continue;
      }
      if (!(await this.finishExport(key))) waiting.push(key);
    }
    this.exporting(waiting);
    await this.o.save();
  }

  /**
   * Gives an issue the board made the ticket's values, as nothing on it is
   * anyone's choice; `false` when it is to be tried again.
   */
  private async finishExport(key: string): Promise<boolean> {
    const { record, memory } = this.o;
    const base = record.tickets[key];
    if (!base) return true;
    // Its relationships are still to be written.
    base.board.parent = null;
    base.board.depends_on = [];
    delete base.github.parent;
    delete base.github.depends_on;
    // A set never waits: the labels its issue was made with are the board's of
    // then, and the ones it lacks or has too many the board's change since.
    if (base.github.labels) base.board.labels = base.github.labels;
    delete base.github.labels;
    this.queue.add(key);
    const fields = SYNCED_FIELDS.filter(
      (f) => f !== "labels" && (base.left.includes(f) || base.conflicts.includes(f)),
    );
    base.left = [];
    base.conflicts = [...fields];
    await this.o.save();
    for (const field of fields) {
      // For each: the one before may have written the issue.
      const read = (await this.readIssues([base.issue])).get(base.issue);
      // Gone, and unlinked by that, or changing just now.
      if (!read) return record.tickets[key] === undefined;
      await this.guarded(key, base.issue, () =>
        syncTicket(this.context, key, read.issue, read.details, { field, take: "board" }),
      );
      if (memory.failures.has(key)) return false;
    }
    return true;
  }

  private exporting(keys: readonly string[]): void {
    if (keys.length > 0) this.o.record.exporting = [...keys];
    else delete this.o.record.exporting;
  }

  private async exportTickets(
    asked: readonly string[],
  ): Promise<{ more: boolean; createAt?: Date }> {
    const { store, project, sync, target, record, issues, pacer, now } = this.o;
    const refused = new Set(record.refused.map((r) => r.ticket));
    const wanted = new Set(asked);
    if (record.unlinked?.some((k) => wanted.has(k))) {
      record.unlinked = record.unlinked.filter((k) => !wanted.has(k));
      await this.o.save();
    }
    const unlinked = new Set(record.unlinked ?? []);
    const closedToo = (key: string) => ({
      ...sync,
      export_closed: sync.export_closed || wanted.has(key),
    });
    const keys: string[] = [];
    for (const ticket of store.tickets(this.slug)) {
      const { key } = ticket;
      if (record.tickets[key] || unlinked.has(key) || refused.has(key)) continue;
      // Its issue may be there already: the next pass looks for it first.
      if (record.exporting?.includes(key)) continue;
      const number = linkedNumber(ticket, target.repo);
      if (number !== undefined) {
        await this.lostBase(ticket, number);
        continue;
      }
      if (exportable(ticket, project, closedToo(key)) && !this.isInvalid(key)) keys.push(key);
    }
    keys.sort(compareKeys);
    let made = 0;
    for (const key of keys) {
      if (made >= EXPORTS_PER_PASS) return { more: true };
      this.o.gate("write");
      const wait = pacer.createWaitMs();
      if (wait > 0) return { more: false, createAt: new Date(now().getTime() + wait) };
      const failure = this.o.memory.failures.get(key);
      if (failure && failure.retryAt > now().getTime()) continue;
      await this.guarded(key, undefined, async () => {
        // Listed before the issue is made, and until it is recorded: a stop, or
        // a failure once it was made, makes no second one.
        this.exporting([...(record.exporting ?? []), key]);
        await this.o.save();
        const exported = await exportTicket(
          issues,
          project,
          target,
          () => {
            const current = store.ticket(this.slug, key);
            return current && exportable(current, project, closedToo(key)) ? current : undefined;
          },
          now,
        );
        if (!exported) {
          this.exporting((record.exporting ?? []).filter((k) => k !== key));
          await this.o.save();
          return;
        }
        const { issue, base } = exported;
        base.github.status = issueValuesOf(base.board, project.workflow, target).status;
        this.o.memory.ids.set(issue.number, issue.id);
        const external = externalOf(target.repo, issue);
        // Deleted meanwhile: its base stays, and the issue is closed for it (§14.5).
        await ifThere(() => setExternal(store, this.slug, key, external, now));
        record.tickets[key] = base;
        this.exporting((record.exporting ?? []).filter((k) => k !== key));
        this.know(key, issue.number);
        await this.o.save();
        made++;
      });
    }
    return { more: false };
  }

  /** A linked ticket without a base (§14.5): equal fields agree, the others wait or are left. */
  private async lostBase(ticket: Ticket, number: number): Promise<void> {
    const { record } = this.o;
    if ((record.missing ?? []).some((m) => m.ticket === ticket.key)) return;
    const other = this.keyOf.get(number);
    if (other !== undefined) return;
    this.know(ticket.key, number);
    const found = (await this.readIssues([number])).get(number);
    if (found) await this.match(ticket.key, found.issue, found.details);
    else if (!record.tickets[ticket.key]) this.forget(ticket.key);
  }

  // ── Changed tickets ────────────────────────────────────────────────────────

  private async syncQueue(): Promise<void> {
    const { store, record, memory, now } = this.o;
    const synced = new Map<string, number>();
    for (;;) {
      for (const ticket of store.tickets(this.slug)) {
        if (!synced.has(ticket.key) && this.changed(ticket)) this.queue.add(ticket.key);
      }
      const keys = [...this.queue].sort(compareKeys).slice(0, BATCH);
      if (keys.length === 0) return;
      const ready: string[] = [];
      for (const key of keys) {
        this.queue.delete(key);
        const base = record.tickets[key];
        // Asked for by one ticket and then another: twice is enough for a pass.
        const times = synced.get(key) ?? 0;
        if (!base || times >= 2) continue;
        synced.set(key, times + 1);
        const failure = memory.failures.get(key);
        if (this.isInvalid(key) || (failure && failure.retryAt > now().getTime())) {
          this.again.add(base.issue);
          continue;
        }
        ready.push(key);
      }
      const read = await this.readIssues(
        ready.map((k) => (record.tickets[k] as { issue: number }).issue),
      );
      for (const key of ready) {
        const base = record.tickets[key];
        const found = base ? read.get(base.issue) : undefined;
        if (!base || !found) continue;
        // An answer older than what the board wrote: GitHub's copy lags behind.
        if (base.updated_at !== null && older(found.issue, { updated_at: base.updated_at })) {
          this.again.add(base.issue);
          continue;
        }
        this.o.gate("write");
        await this.guarded(key, base.issue, async () => {
          if (!base.importing) return syncTicket(this.context, key, found.issue, found.details);
          await this.finishImport(key, found.issue, found.details);
          // Then its own sync, from what the issue is after that.
          this.queue.add(key);
        });
      }
    }
  }

  /**
   * Runs a ticket's step: what GitHub refuses of one ticket (a title too
   * long, say) doesn't stop the others; it is tried again later.
   */
  private async guarded(
    key: string,
    issue: number | undefined,
    work: () => Promise<void>,
  ): Promise<void> {
    const { memory } = this.o;
    const failed = memory.failures.get(key);
    try {
      await work();
      // Unless it failed just now, without throwing.
      if (memory.failures.get(key) === failed) memory.failures.delete(key);
    } catch (error) {
      if (error instanceof DeletedTicketError || error instanceof UnknownTicketError) return;
      // Nothing is wrong: it goes on with what GitHub has at the next sync.
      if (error instanceof IssueChanged || isNewer(error)) {
        if (issue !== undefined) this.again.add(issue);
        return;
      }
      const ofTicket =
        error instanceof ApiError ||
        (error instanceof GitHubError &&
          error.waitUntil === undefined &&
          [404, 410, 422].includes(error.status));
      if (!ofTicket) throw error;
      this.fails(key, error.message);
      if (issue !== undefined) this.again.add(issue);
    }
  }

  /** Notes a ticket's failure: it is in the status and the inbox, and tried again later. */
  private fails(key: string, error: string): void {
    const { memory, now, retryAfterMs } = this.o;
    const failures = (memory.failures.get(key)?.failures ?? 0) + 1;
    memory.failures.set(key, {
      error,
      failures,
      retryAt: now().getTime() + retryAfterMs(failures),
    });
  }

  // ── Comments (§14.4) ───────────────────────────────────────────────────────

  /**
   * The comments that issues linked since had already. Each issue stays in
   * the record until all of its are in, as the cursor may be past them.
   */
  private async commentsDue(): Promise<void> {
    const { record, issues } = this.o;
    for (const n of record.comments_due ?? []) {
      if (this.keyOf.has(n)) {
        let comments: RestComment[];
        try {
          comments = await issues.commentsOf(n);
        } catch (error) {
          if (!isGone(error)) throw error;
          // Gone, or a failure of its ticket: its comments stay due.
          if ((await this.lookUp(n)) === "gone") await this.lose(n);
          else this.unsure(n);
          continue;
        }
        if (!(await this.commentsIn(comments))) continue;
      }
      const left = (record.comments_due ?? []).filter((x) => x !== n);
      if (left.length > 0) record.comments_due = left;
      else delete record.comments_due;
      await this.o.save();
    }
  }

  /** Writes comments to their tickets; whether each that belongs there is in now. */
  private async commentsIn(comments: readonly RestComment[]): Promise<boolean> {
    const { store, record, issues } = this.o;
    const linked = comments
      .filter((c) => this.keyOf.has(commentIssue(c)))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
    if (linked.length === 0) return true;
    // Of each one: an edit in the second it was made leaves its times equal.
    const history = await issues.commentEdits(linked.map((c) => c.node_id));
    let done = true;
    for (const comment of linked) {
      const key = this.keyOf.get(commentIssue(comment)) as string;
      const ticket = store.ticket(this.slug, key);
      if (!ticket) continue;
      if (this.isInvalid(key)) {
        this.readAgain = true;
        done = false;
        continue;
      }
      const author = comment.user?.login ?? null;
      const read = history.get(comment.node_id);
      if (!read) {
        // Whose words they are isn't known: only a deleted one is left out.
        if (await this.commentGone(comment.id, commentIssue(comment))) continue;
        throw unreadable(`who edited comment ${comment.id}`);
      }
      const edits = read.map((e) => e.editor);
      const byApp = this.context.isApp(author);
      const edited = edits.some((e) => !this.context.isApp(e));
      const seen = record.entries?.[key]?.find((s) => s.github === comment.id);
      // The board's own words, unless someone changed them on GitHub since.
      if (byApp && !(seen && edited)) continue;
      const entry = commentEntries(ticket.body).find((e) => e.github === comment.id);
      // Deleted from the ticket, or the board's text is on its way out.
      if (seen && (!entry || seen.post)) continue;
      // Changed on both sides: each keeps its own until one changes again.
      if (seen?.was !== undefined && seen.was === postedHash(comment.body ?? "")) continue;
      const body = withGitHubComment(ticket.body, {
        id: comment.id,
        at: comment.created_at,
        login: author ?? "ghost",
        outside: !this.ours(author) || edits.some((e) => !this.ours(e)),
        text: byApp ? readPostedComment(comment.body ?? "").text : (comment.body ?? ""),
      });
      if (body === ticket.body) continue;
      const written = await this.writeBody(key, ticket, body, githubAuthor(edits.at(-1) ?? author));
      if (!written) done = false;
    }
    return done;
  }

  /** Whether a comment is deleted: not to be found, nor among its issue's. */
  private async commentGone(id: number, issue: number): Promise<boolean> {
    const { issues } = this.o;
    try {
      await issues.comment(id);
      return false;
    } catch (error) {
      if (!isGone(error)) throw error;
    }
    return !(await issues.commentsOf(issue)).some((c) => c.id === id);
  }

  /** Who edited a comment so far. */
  private async editsOf(nodeId: string) {
    const edits = (await this.o.issues.commentEdits([nodeId])).get(nodeId);
    if (!edits) throw unreadable("who edited a comment");
    return edits;
  }

  /**
   * An entry still to go out, with its text as it is now, whatever it was when
   * the write was planned; `undefined` when it is deleted, or has nothing new.
   */
  private entryDue(key: string, is: (s: SeenEntry) => boolean) {
    const ticket = this.o.store.ticket(this.slug, key);
    if (!ticket) return undefined;
    const seen = this.o.record.entries?.[key] ?? [];
    return entriesToPost(ticket.body, seen).find((p) => is(p.seen));
  }

  /** Changes what the record says of an entry; nothing else in it moves. */
  private async noteEntry(
    key: string,
    is: (s: SeenEntry) => boolean,
    change: (s: SeenEntry) => SeenEntry,
  ): Promise<void> {
    const { record } = this.o;
    const seen = record.entries?.[key];
    if (seen)
      (record.entries as NonNullable<typeof record.entries>)[key] = seen.map((s) =>
        is(s) ? change(s) : s,
      );
    await this.o.save();
  }

  /** Records that GitHub has `text` (a hash of it) as an entry's comment, also when the entry changed since. */
  private async entryAnswered(
    key: string,
    is: (s: SeenEntry) => boolean,
    id: number,
    text: string,
  ): Promise<void> {
    const { record } = this.o;
    const seen = record.entries?.[key];
    if (seen)
      (record.entries as NonNullable<typeof record.entries>)[key] = answeredEntry(
        seen,
        is,
        id,
        text,
      );
    // Recorded before the ticket is written, so its mark isn't a new entry.
    await this.o.save();
  }

  /** Gives a ticket's posted entries their comments' ids, also those a stop or a save of an older text left without. */
  private async markEntries(key: string): Promise<void> {
    const { store, record } = this.o;
    const marked = (body: string) => withPostedMarks(body, record.entries?.[key] ?? []);
    const ticket = store.ticket(this.slug, key);
    if (!ticket || marked(ticket.body) === ticket.body) return;
    const mark = (current: Ticket): Ticket => {
      const body = marked(current.body);
      return body === current.body ? current : { ...current, body };
    };
    await ifThere(() => store.updateTicket(this.slug, key, mark, "system"));
  }

  /** Posts an entry of the person's, with the text it has when the request is sent (§14.4). */
  private async postEntry(
    key: string,
    number: number,
    entry: CommentEntry,
    person: string,
  ): Promise<void> {
    const { issues } = this.o;
    let is = (s: SeenEntry) => s.at === entry.at && s.hash === entry.hash;
    let sent = "";
    const comment = await issues.postComment(number, async () => {
      for (;;) {
        const due = this.entryDue(key, is);
        if (!due) throw new NothingToSend();
        const { at, hash } = due.entry;
        const id = postedId(due.entry);
        if (due.seen.posting === id && due.seen.sent === hash) {
          sent = hash;
          return postedComment(due.entry, person);
        }
        // Saved first: from here on GitHub may have it. The save takes a
        // moment, so the entry is looked at again after it.
        const was = is;
        is = (s) => s.posting === id;
        await this.noteEntry(
          key,
          (s) => was(s) && s.at === at && s.hash === hash,
          (s) => ({ ...s, posting: id, sent: hash }),
        );
      }
    });
    await this.entryAnswered(key, is, comment.id, sent);
    await this.markEntries(key);
  }

  /**
   * Updates the comment of an entry the person changed, unless its text on
   * GitHub was changed too since the board wrote it: then neither side is
   * written over, and a notice says so (§14.4). The record has the edits from
   * before the write, for one cut short.
   */
  private async updateEntry(key: string, id: number, person: string): Promise<void> {
    const { issues } = this.o;
    const is = (s: SeenEntry) => s.github === id;
    const textNow = async () => postedHash((await issues.comment(id)).body ?? "");
    try {
      const { node_id } = await issues.comment(id);
      const known =
        this.entryDue(key, is)?.seen.writing ?? (await this.editsOf(node_id)).map((e) => e.id);
      let has: string | undefined;
      try {
        await issues.updateComment(id, async () => {
          for (;;) {
            const now = await textNow();
            const due = this.entryDue(key, is);
            if (!due) throw new NothingToSend();
            const { seen, entry } = due;
            // What the board wrote last, or a write without an answer may have.
            if (seen.was !== undefined && ![seen.was, seen.sent, entry.hash].includes(now)) {
              throw new CommentChanged(now);
            }
            has = now;
            if (now === entry.hash) throw new NothingToSend();
            if (seen.sent === entry.hash && seen.was === now && seen.writing) {
              has = entry.hash;
              return postedComment(entry, person);
            }
            // Saved first; the comment and the entry are looked at again after it.
            await this.noteEntry(key, is, (s) => ({
              ...s,
              was: now,
              sent: entry.hash,
              writing: known,
            }));
          }
        });
      } catch (error) {
        if (!(error instanceof NothingToSend)) throw error;
      }
      // Deleted from the ticket before anything was read: there is nothing to record.
      if (has === undefined) return;
      await this.entryAnswered(key, is, id, has);
      const after = await this.editsOf(node_id);
      const lost = after.find((e) => !known.includes(e.id) && !this.context.isApp(e.editor));
      if (lost) {
        await this.refused(key, [
          `comment ${id} edited by ${lost.editor === null ? "an unknown account" : `@${lost.editor}`}: the board wrote its own text at the same moment; theirs is in the comment's edit history on GitHub`,
        ]);
      }
    } catch (error) {
      const settled = ({ post: _, sent: __, writing: ___, ...rest }: SeenEntry) => rest;
      if (error instanceof CommentChanged) {
        await this.noteEntry(key, is, (s) => ({ ...settled(s), was: error.hash }));
        await this.refused(key, [
          `comment ${id} was changed on GitHub and on the board: each keeps its own text until one of them is changed again`,
        ]);
        return;
      }
      // Deleted on GitHub: it isn't posted again (§14.4).
      const issue = this.numberOf.get(key);
      if (!isGone(error) || issue === undefined) throw error;
      if (!(await this.commentGone(id, issue))) throw error;
      await this.noteEntry(key, is, (s) => {
        const { was: _, ...rest } = settled(s);
        return rest;
      });
    }
  }

  private async writeBody(
    key: string,
    from: Ticket,
    body: string,
    author: Author,
  ): Promise<boolean> {
    const { store, now } = this.o;
    let written = false;
    const write = (current: Ticket): Ticket => {
      written = current.body === from.body;
      return written ? { ...current, body, updated: now().toISOString() } : current;
    };
    // A deleted ticket needs no comments any more.
    if (!(await ifThere(() => store.updateTicket(this.slug, key, write, author)))) return true;
    if (!written) this.readAgain = true;
    return written;
  }

  /** The comments the App posted on an issue, with their hidden ids (§14.4). */
  private async postedOn(number: number): Promise<PostedOn[]> {
    return (await this.o.issues.commentsOf(number)).flatMap((comment) => {
      if (!this.context.isApp(comment.user?.login ?? null)) return [];
      const { posted } = readPostedComment(comment.body ?? "");
      return posted !== undefined
        ? [{ id: comment.id, hash: postedHash(comment.body ?? ""), posted }]
        : [];
    });
  }

  /** The entries whose post was cut short, or got no answer: GitHub may have them (§14.4). */
  private async findPosted(key: string, number: number): Promise<void> {
    const { record } = this.o;
    const waits = (s: SeenEntry) => s.posting !== undefined && s.github === undefined;
    if (!this.entryDue(key, waits)) return;
    const posted = await this.postedOn(number);
    for (const { posting, sent } of (record.entries?.[key] ?? []).filter(waits)) {
      const found = posted.find((c) => c.posted === posting);
      if (!found) continue;
      const is = (s: SeenEntry) => s.posting === posting && s.github === undefined;
      await this.entryAnswered(key, is, found.id, sent ?? found.hash);
      // Edited on GitHub before the board knew whose it is: read again.
      if (sent !== undefined && found.hash !== sent) this.commentsAreDue(number);
    }
  }

  /** Posts the person's own entries, and their edits (§14.4). */
  private async commentsOut(): Promise<Date | undefined> {
    const { store, record, memory, pacer, now, sync } = this.o;
    const person = sync.people[0] ?? "the board's owner";
    for (const [key, number] of this.numberOf) {
      if (!store.ticket(this.slug, key) || !record.entries?.[key] || this.isInvalid(key)) continue;
      if (!this.entryDue(key, () => true)) continue;
      const failure = memory.failures.get(key);
      if (failure && failure.retryAt > now().getTime()) continue;
      await this.findPosted(key, number);
      await this.markEntries(key);
      // Looked at anew for each: what waits its turn may be edited or deleted meanwhile.
      const tried = new Set<string>();
      const idOf = ({ at, hash, github }: SeenEntry) =>
        github !== undefined ? `${github}` : `${at}\n${hash}`;
      for (;;) {
        const due = this.entryDue(key, (s) => !tried.has(idOf(s)));
        if (!due) break;
        tried.add(idOf(due.seen));
        this.o.gate("write");
        const { github } = due.seen;
        const wait = github === undefined ? pacer.createWaitMs() : 0;
        if (wait > 0) return new Date(now().getTime() + wait);
        await this.guarded(key, undefined, async () => {
          try {
            if (github !== undefined) await this.updateEntry(key, github, person);
            else await this.postEntry(key, number, due.entry, person);
          } catch (error) {
            if (!(error instanceof NothingToSend)) throw error;
          }
        });
      }
    }
    return undefined;
  }
}

/** A comment the App posted: its own id, a hash of its entry's text and its hidden id. */
interface PostedOn {
  id: number;
  hash: string;
  posted: string;
}

/** The entry was deleted, or has nothing new, by the time its write had its turn. */
class NothingToSend extends Error {}

/** A comment's text on GitHub isn't the one the board wrote; `hash` is of what it is now. */
class CommentChanged extends Error {
  constructor(readonly hash: string) {
    super("the comment was changed on GitHub");
  }
}

/** The person's choice no longer fits: the field waits with GitHub's new value. */
function isNewer(error: unknown): boolean {
  return error instanceof ApiError && error.code === "conflict_changed";
}

function isGone(error: unknown): boolean {
  return error instanceof GitHubError && (error.status === 404 || error.status === 410);
}

function before(at: string): string {
  return new Date(Date.parse(at) - CURSOR_OVERLAP_MS).toISOString();
}
