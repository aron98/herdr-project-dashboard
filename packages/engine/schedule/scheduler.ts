/**
 * The scheduler (§10): creates tickets from recurring schedules at their cron
 * times, skips a run while the schedule's previous ticket is open
 * (`skip_if_open`, raising a `schedule_skipped` notice), and after downtime
 * makes at most one run for the times it missed.
 *
 * What it last handled for each schedule is kept in `runtime/schedules.json`
 * ({@link ScheduleRun}), so a restart knows which cron times passed while the
 * engine wasn't running. A schedule it has no record of, or whose cron, time
 * zone or `enabled` changed (switched on), starts from now: neither a new
 * schedule nor an edit counts as missed runs. So does a schedule whose file
 * was changed or replaced while the engine was stopped (its modification
 * time isn't the one recorded): deleted by hand and made again with the same
 * id, it is a new schedule.
 */
import { readFile, stat } from "node:fs/promises";
import { relative } from "node:path";
import {
  DEFAULT_SCHEDULE_ENABLED,
  DEFAULT_SKIP_IF_OPEN,
  type InboxNotice,
  type NextRunOf,
  type Project,
  type Schedule,
  type ScheduleRun,
  type ScheduleRunsFile,
  ScheduleRunsFileSchema,
  TicketSchema,
} from "@herdr-board/core";
import { writeFileAtomic } from "../store/atomic.ts";
import { isNotFound } from "../store/keys.ts";
import type { StoreProblem } from "../store/load.ts";
import type { Store } from "../store/store.ts";
import {
  cronProblem,
  dateIn,
  hostTimeZone,
  latestCronTime,
  nextCronTime,
  scheduleTimeZone,
} from "./cron.ts";
import { openTicketOf, scheduledTicket } from "./spawn.ts";

export interface SchedulerOptions {
  store: Store;
  /** The clock; the real one when left out. Tests use a fake one and call {@link Scheduler.tick}. */
  now?: () => Date;
  /** The host's time zone, for schedules without `timezone`; the system's by default. */
  timeZone?: string;
  /** The longest wait between checks while running, in milliseconds (default 30 s). */
  maxWait?: number;
  /** Called with errors a tick couldn't handle; stderr by default. */
  onError?: (error: unknown) => void;
}

/** What a run did, for tests and logs. */
export type ScheduleOutcome =
  | { kind: "created"; project: string; schedule: string; ticket: string; at: string }
  | { kind: "skipped"; project: string; schedule: string; open: string; at: string }
  | { kind: "failed"; project: string; schedule: string; reason: string; at: string };

const DEFAULT_MAX_WAIT = 30_000;

export class Scheduler {
  private readonly store: Store;
  private readonly now: () => Date;
  readonly timeZone: string;
  private readonly maxWait: number;
  private readonly onError: (error: unknown) => void;
  /** The records, by slug and id; `runsReadable` says whether they may be written. */
  private runs: ScheduleRunsFile = {};
  private runsReadable = true;
  private runsProblem: StoreProblem | undefined;
  private runsError: unknown;
  /** Problems by schedule file (relative path): an unusable cron, a run that failed. */
  private readonly scheduleProblems = new Map<string, StoreProblem>();
  /** The schedule (as {@link fingerprint}) each failed run's problem is about, by file. */
  private readonly failedWith = new Map<string, string>();
  private loaded = false;
  /** Whether a check ran since the records were loaded: the first one looks for files replaced meanwhile. */
  private checked = false;
  private queue: Promise<unknown> = Promise.resolve();
  /** Whether a tick is waiting in the queue, so more requests join it. */
  private pending: Promise<ScheduleOutcome[]> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private stopped = false;

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? hostTimeZone();
    this.maxWait = options.maxWait ?? DEFAULT_MAX_WAIT;
    this.onError = options.onError ?? ((error) => console.error("scheduler:", error));
  }

  /** The time zone a schedule runs in: its own, else the host's. */
  timeZoneOf(schedule: Pick<Schedule, "timezone">): string {
    return scheduleTimeZone(schedule, this.timeZone);
  }

  /** A schedule's next cron time after `now`, for the pulse's `⏲` (§3.1, §10). */
  readonly nextRunOf: NextRunOf<Schedule> = (schedule, now) =>
    nextCronTime(schedule.cron, this.timeZoneOf(schedule), now);

  /** Why a cron expression can't be used in a time zone (the host's by default). */
  cronProblem(cron: string, timezone?: string | undefined): string | undefined {
    return cronProblem(cron, timezone ?? this.timeZone);
  }

  /** What stops schedules from running, for the engine's status (§5.6). */
  problems(): StoreProblem[] {
    const all = [...this.scheduleProblems.values()];
    if (this.runsProblem) all.push(this.runsProblem);
    if (this.runsError !== undefined) {
      all.push({
        path: this.rel(this.store.folder.scheduleRuns),
        message: `recording schedule runs failed: ${messageOf(this.runsError)}`,
      });
    }
    return all;
  }

  /** Whether `runtime/schedules.json` can be written. */
  get readable(): boolean {
    return this.runsReadable;
  }

  /** Forgets a deleted project's schedules (§7.1), so one with its slug starts afresh. */
  forget(slug: string): Promise<void> {
    const work = this.queue.then(async () => {
      if (!this.loaded) await this.load();
      const dir = `${this.rel(this.store.folder.project(slug))}/`;
      for (const path of this.scheduleProblems.keys()) {
        if (path.startsWith(dir)) this.clearProblem(path);
      }
      if (!(slug in this.runs)) return;
      const { [slug]: _, ...rest } = this.runs;
      this.runs = rest;
      await this.save();
    });
    this.queue = work.catch(() => {});
    return work;
  }

  /** What the scheduler last handled for each schedule. */
  records(): ScheduleRunsFile {
    return structuredClone(this.runs);
  }

  /**
   * Starts checking: once now (which makes the catch-up runs, §10), then at
   * each schedule's next cron time (at least every `maxWait`), and whenever a
   * schedule or project changes.
   */
  start(): void {
    this.stopped = false;
    this.unsubscribe?.();
    this.unsubscribe = this.store.changes.subscribe((change) => {
      if (change.kind === "schedule" || change.kind === "project") this.wake();
    });
    this.wake();
  }

  /** Stops checking and waits for a check in progress. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.queue;
  }

  private wake(): void {
    if (this.stopped) return;
    this.tick()
      .catch((error) => this.onError(error))
      .finally(() => this.arm());
  }

  /** Waits until the next cron time of any enabled schedule, or `maxWait`. */
  private arm(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const now = this.now();
    let wait = this.maxWait;
    for (const project of this.store.projects()) {
      for (const schedule of this.store.schedules(project.slug)) {
        if (!(schedule.enabled ?? DEFAULT_SCHEDULE_ENABLED)) continue;
        const next = this.nextRunOf(schedule, now);
        if (next) wait = Math.min(wait, next.getTime() - now.getTime());
      }
    }
    // Cron times are whole seconds; a little late is still on time.
    this.timer = setTimeout(() => this.wake(), Math.max(wait, 0) + 50);
    this.timer.unref?.();
  }

  /**
   * Checks every schedule once, at the clock's time, and does what is due.
   * Checks never overlap; a check requested while one waits joins it.
   */
  tick(): Promise<ScheduleOutcome[]> {
    if (this.pending) return this.pending;
    const run = this.queue.then(() => {
      this.pending = undefined;
      return this.check();
    });
    this.pending = run;
    this.queue = run.catch(() => {});
    return run;
  }

  private async check(): Promise<ScheduleOutcome[]> {
    if (!this.loaded) await this.load();
    const firstCheck = !this.checked;
    this.checked = true;
    const now = this.now();
    const outcomes: ScheduleOutcome[] = [];
    let changed = false;
    for (const project of this.store.projects()) {
      const slug = project.slug;
      const before = this.runs[slug] ?? {};
      const after: Record<string, ScheduleRun> = {};
      const schedules = this.store.schedules(slug).sort((a, b) => (a.id < b.id ? -1 : 1));
      for (const schedule of schedules) {
        const file = this.store.folder.schedule(slug, schedule.id);
        const path = this.rel(file);
        const timezone = this.timeZoneOf(schedule);
        const enabled = schedule.enabled ?? DEFAULT_SCHEDULE_ENABLED;
        const problem = cronProblem(schedule.cron, timezone);
        const modified = await modifiedOf(file);
        let known = before[schedule.id];
        // Changed or replaced while the engine was stopped: a new schedule (§10).
        if (firstCheck && known?.modified !== undefined && known.modified !== modified) {
          known = undefined;
        }
        if (problem) {
          this.scheduleProblems.set(path, { path, field: "cron", message: problem });
          if (known) after[schedule.id] = known;
          continue;
        }
        if (this.scheduleProblems.get(path)?.field === "cron") this.scheduleProblems.delete(path);
        // A failed run's problem lasts until the schedule changes in any way (§10).
        const failed = this.failedWith.get(path);
        if (failed !== undefined && failed !== fingerprint(schedule)) this.clearProblem(path);
        const fresh = { cron: schedule.cron, timezone, enabled };
        if (
          !known ||
          known.cron !== fresh.cron ||
          known.timezone !== fresh.timezone ||
          (enabled && !known.enabled)
        ) {
          // New, edited or switched on: it starts from now.
          after[schedule.id] = {
            ...fresh,
            last_run: now.toISOString(),
            ...(modified ? { modified } : {}),
          };
          this.clearProblem(path);
          changed = true;
          continue;
        }
        let record: ScheduleRun = known;
        if (known.enabled !== enabled) record = { ...record, enabled };
        // Seen while running: an edit of other fields keeps the schedule's runs.
        if (modified && known.modified !== modified) record = { ...record, modified };
        if (record !== known) changed = true;
        const due = latestCronTime(schedule.cron, timezone, new Date(known.last_run), now);
        if (due) {
          record = { ...record, last_run: due.toISOString() };
          changed = true;
          // While the project is paused, as while the schedule is off: no run, and none made up for (§10).
          if (enabled && this.store.pauseOf(slug) === undefined) {
            const outcome = await this.runOnce(project, schedule, due, now);
            outcomes.push(outcome);
            if (outcome.kind === "failed") {
              this.scheduleProblems.set(path, {
                path,
                message: `schedule ${schedule.id} couldn't run at ${outcome.at}: ${outcome.reason}`,
              });
              this.failedWith.set(path, fingerprint(schedule));
            } else {
              this.clearProblem(path);
            }
            // Saved straight after the run, not before it: a crash between
            // the ticket's commit and this save makes the run again at the
            // next start (a duplicate ticket), where saving first would lose
            // the run instead (§10).
            after[schedule.id] = record;
            this.runs = { ...this.runs, [slug]: { ...before, ...after } };
            await this.save();
            changed = false;
          }
        }
        after[schedule.id] = record;
      }
      // Records of deleted schedules go; a project that isn't loaded keeps its own.
      if (Object.keys(before).some((id) => !(id in after))) changed = true;
      for (const id of Object.keys(before)) {
        if (!(id in after)) {
          this.clearProblem(this.rel(this.store.folder.schedule(slug, id)));
        }
      }
      if (Object.keys(after).length > 0) this.runs = { ...this.runs, [slug]: after };
      else if (slug in this.runs) {
        const { [slug]: _, ...rest } = this.runs;
        this.runs = rest;
      }
    }
    if (changed) await this.save();
    return outcomes;
  }

  /**
   * One run of a schedule for its cron time `due` (§10): skipped with a
   * `schedule_skipped` notice while its previous ticket is open and
   * `skip_if_open` holds, otherwise a new ticket in `spawn_into`.
   */
  private async runOnce(
    project: Project,
    schedule: Schedule,
    due: Date,
    now: Date,
  ): Promise<ScheduleOutcome> {
    const slug = project.slug;
    const at = due.toISOString();
    const base = { project: slug, schedule: schedule.id, at };
    try {
      const current = this.store.project(slug) ?? project;
      const open = openTicketOf(schedule.id, this.store.tickets(slug), current.workflow);
      if ((schedule.skip_if_open ?? DEFAULT_SKIP_IF_OPEN) && open) {
        const notice: InboxNotice = {
          kind: "schedule_skipped",
          project: slug,
          ticket: open.key,
          schedule: schedule.id,
          since: now.toISOString(),
        };
        // The inbox write reaches the feed as an `inbox` change (D55).
        await this.store.updateInbox((inbox) => ({
          ...inbox,
          notices: [...(inbox.notices ?? []), notice],
        }));
        return { kind: "skipped", ...base, open: open.key };
      }
      if (!current.workflow.states.some((s) => s.id === schedule.spawn_into)) {
        return {
          kind: "failed",
          ...base,
          reason: `spawn_into ${schedule.spawn_into} isn't a state of the project's workflow`,
        };
      }
      const date = dateIn(due, this.timeZoneOf(schedule));
      const ticket = await this.store.createTicket(
        slug,
        (key) => {
          const parsed = TicketSchema.safeParse(scheduledTicket(schedule, key, date, now));
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            const field = issue?.path.map(String).join(".");
            throw new RunRefused(
              `the template makes an invalid ticket${field ? ` (${field})` : ""}: ${issue?.message ?? "invalid"}`,
            );
          }
          return parsed.data;
        },
        "system",
      );
      return { kind: "created", ...base, ticket: ticket.key };
    } catch (error) {
      return { kind: "failed", ...base, reason: messageOf(error) };
    }
  }

  /** Reads `runtime/schedules.json`; an invalid one is reported and never written over. */
  private async load(): Promise<void> {
    this.loaded = true;
    const path = this.store.folder.scheduleRuns;
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      this.unreadable("not valid JSON");
      return;
    }
    const parsed = ScheduleRunsFileSchema.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path.map(String).join(".");
      this.unreadable(issue?.message ?? "invalid", field);
      return;
    }
    this.runs = parsed.data;
  }

  private unreadable(message: string, field?: string): void {
    this.runsReadable = false;
    this.runsProblem = {
      path: this.rel(this.store.folder.scheduleRuns),
      message: `${message}; schedule runs are kept in memory until it is fixed or removed and the engine restarts`,
      ...(field ? { field } : {}),
    };
  }

  private async save(): Promise<void> {
    if (!this.runsReadable) return;
    try {
      await writeFileAtomic(
        this.store.folder.scheduleRuns,
        `${JSON.stringify(sortedRuns(this.runs), null, 2)}\n`,
      );
      this.runsError = undefined;
    } catch (error) {
      this.runsError = error;
    }
  }

  private clearProblem(path: string): void {
    this.scheduleProblems.delete(path);
    this.failedWith.delete(path);
  }

  private rel(path: string): string {
    return relative(this.store.dataDir, path).split("\\").join("/");
  }
}

/** A run the template can't make: reported against the schedule. */
class RunRefused extends Error {}

function sortedRuns(runs: ScheduleRunsFile): ScheduleRunsFile {
  const out: ScheduleRunsFile = {};
  for (const slug of Object.keys(runs).sort()) {
    const records = runs[slug] ?? {};
    const sorted: Record<string, ScheduleRun> = {};
    for (const [id, record] of Object.entries(records).sort(([a], [b]) => (a < b ? -1 : 1))) {
      sorted[id] = record;
    }
    out[slug] = sorted;
  }
  return out;
}

/** A file's modification time, or `undefined` if it can't be read. */
async function modifiedOf(path: string): Promise<string | undefined> {
  try {
    return new Date((await stat(path)).mtimeMs).toISOString();
  } catch {
    return undefined;
  }
}

/** A schedule's whole content, keys sorted, to tell whether it changed. */
function fingerprint(schedule: Schedule): string {
  return JSON.stringify(schedule, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
