/**
 * The inbox (§3.1 Level 1, §11): deriving items from tickets, runs, reviews,
 * drafts and the engine's notices, and ranking them. Pure functions; the
 * engine gathers the inputs and stores only notices and dismissals (D40).
 *
 * Where each kind comes from:
 *
 * | Kind | Source | Open while |
 * |---|---|---|
 * | `human_review` | a ticket in a `review` state with `notify` (D32) | it stays there |
 * | `review_exhausted` | the same, when the latest review rejected with no rounds left | it stays there |
 * | `triage` | a ticket in any other state with `notify` (D32) | it stays there |
 * | `agent_blocked` | a run in state `blocked`, or at its agent's sign-in screen (§7.8) | the run is blocked, or stands there |
 * | `agent_stopped` | a `stopped` or `failed` run, or a notice ("node unreachable", §7.3) | see below |
 * | `due` | a ticket with `due` within `due_warning` (§10) | it isn't done or cancelled |
 * | `draft` | a draft (§9.1) | it is accepted or discarded |
 * | `elevation` | a ticket whose next run, or the person's restart of its run, waits only for sets that need sign-off (§7.12), as the engine finds it | it waits for them |
 * | `state_removed`, `integration_failed`, `auto_done`, `pr_closed`, `pr_blocked`, `pr_failed`, `pr_merged` | a notice | the ticket has stayed in the notice's state since it was raised |
 * | `sync_conflict` | a linked ticket with fields that wait (§14.5) | one still waits |
 * | `sync_failed` | a notice, of the project | the engine drops it: the sync works again |
 * | `sync_refused`, `sync_unlinked` | a notice | it isn't dismissed |
 * | `schedule_skipped` | a notice | the schedule's open ticket isn't done or cancelled |
 * | `accounts_exhausted` | runs, hand-offs and ready tickets waiting for an account (§7.11), one item for the pool | something waits |
 *
 * A run that stopped at a usage limit (it records its `limit`, §7.11)
 * raises no `agent_stopped`: its hand-off, or the `accounts_exhausted` item
 * while that waits, stands for it, unless the hand-off was refused (§7.12).
 *
 * A stopped or failed run of a ticket stays in the inbox while it is the
 * ticket's latest run and the ticket is still in an `active` or `review`
 * state, so restarting, taking over or cancelling resolves it (§7.8). A
 * stopped or failed planning run stays while no later planning run of the
 * project has started, so restarting or cancelling resolves it.
 *
 * A chat run (§9.3) raises only `agent_blocked`, which names its chat: the
 * chat shows how a run of it ended.
 *
 * `human_review`, `review_exhausted` and `triage` are as old as the ticket's
 * stay in its state (`entered_at`); without it, the latest review (for the
 * review kinds) or `created` (for `triage`) stands in.
 */

import { signInReason } from "../accounts/sign-in.ts";
import { ACCEPTANCE_WAIT, awaitsAcceptance } from "../discovery/index.ts";
import { agentsGoOn } from "../dispatch/going-on.ts";
import { unblockCounts } from "../graph/index.ts";
import { isRunInProgress } from "../metrics/index.ts";
import { durationMs } from "../model/common.ts";
import type { Draft } from "../model/draft.ts";
import {
  type AccountWait,
  DEFAULT_INBOX_WEIGHTS,
  DISMISSIBLE_INBOX_KINDS,
  type InboxConflict,
  type InboxDismissal,
  type InboxFile,
  type InboxItem,
  type InboxKind,
  type InboxNotice,
  isSyncNotice,
  TOAST_INBOX_KINDS,
  type UpdateInboxKind,
} from "../model/inbox.ts";
import { isLaterRun } from "../model/latest-run.ts";
import type { Review } from "../model/review.ts";
import type { Run } from "../model/run.ts";
import type { Ticket } from "../model/ticket.ts";
import type { State, StateCategory, Workflow } from "../model/workflow.ts";
import { awaitsElevation } from "../permissions/elevation.ts";
import { setList } from "../permissions/views.ts";

/** The ticket fields the inbox reads; a full `Ticket` fits. */
export type InboxTicket = Pick<Ticket, "key" | "status" | "created" | "updated"> &
  Partial<Pick<Ticket, "depends_on" | "due" | "permissions" | "agent" | "from_outside">> & {
    /**
     * When the ticket entered its current state, from its history. When left
     * out, `updated` stands in: any later change then counts as leaving the
     * state, so a notice can end early but never comes back.
     */
    entered_at?: string | undefined;
    /** What its issue sync says of it (§14.5). */
    sync?: InboxTicketSync | undefined;
  };

/** A linked ticket's part in the inbox (§14.5). */
export interface InboxTicketSync {
  /** The fields that wait as conflicts, since `since`. */
  conflicts: readonly InboxConflict[];
  since: string;
  /** What to say on its `triage` item: what the board took off a new issue. */
  triage?: string | undefined;
}

/** The run fields the inbox reads; a full `Run` fits. */
export type InboxRun = Pick<Run, "id" | "kind" | "ticket" | "state" | "started_at" | "ended_at"> &
  Partial<
    Pick<
      Run,
      | "error"
      | "dropped"
      | "limit"
      | "chat"
      | "ended"
      | "handoff_refused"
      | "handoff_held"
      | "elevation_requested"
      | "node"
      | "sign_in"
      | "rested"
    >
  >;

/** A ticket whose next run waits for the person's sign-off (§7.12). */
export interface InboxElevation {
  ticket: string;
  /** The sets that need it. */
  sets: readonly string[];
  since: string;
  /** What the item's id names: the run it follows, so each time is its own item, else the ticket. */
  subject: string;
  /** Only the person's restart waits for it (§7.8): that needs no other node, so a node notice doesn't hold it back. */
  restart?: boolean;
}

/** The review fields the inbox reads; a full `Review` fits. */
export type InboxReview = Pick<Review, "ticket" | "round" | "verdict" | "submitted">;

/** The draft fields the inbox reads; a full `Draft` fits. */
export type InboxDraft = Pick<Draft, "id" | "created">;

/** One project's data, with configuration defaults already applied. */
export interface InboxProject {
  slug: string;
  /** The effective workflow (§6.4). */
  workflow: Pick<Workflow, "states">;
  tickets: readonly InboxTicket[];
  /** The project's runs, from `runtime/runs.jsonl`. */
  runs?: readonly InboxRun[] | undefined;
  /** Review rounds; only each ticket's latest round matters. */
  reviews?: readonly InboxReview[] | undefined;
  drafts?: readonly InboxDraft[] | undefined;
  /** The tickets that wait for the person's sign-off of their sets (§7.12). */
  elevations?: readonly InboxElevation[] | undefined;
  /** The permission sets the config defines, which a ticket may ask for (§7.12). */
  permissionSets?: readonly string[] | undefined;
  /** `[review] max_rounds` (§8.3). */
  maxRounds: number;
  /** `due_warning`, such as `2d` (§10). */
  dueWarning: string;
  /**
   * The time zone a date-only `due` is read in (an IANA name); the host's
   * when left out, as for `not_before` (D39).
   */
  timezone?: string | undefined;
}

export interface InboxInput {
  projects: readonly InboxProject[];
  /** Notices from `runtime/inbox.json`. */
  notices?: readonly InboxNotice[] | undefined;
  /** Dismissals from `runtime/inbox.json`. */
  dismissed?: readonly InboxDismissal[] | undefined;
  /**
   * The engine's open update items (§4.6), which have no project; the engine
   * keeps them and their dismissals itself, so these are already open.
   */
  updates?: readonly InboxUpdate[] | undefined;
  /** `[inbox.weights]` (§11); kinds left out keep their default weight. */
  weights?: Partial<Record<InboxKind, number | undefined>> | undefined;
  /**
   * What waits for an account of the pool (§7.11), as the engine's
   * dispatcher last found it; the `accounts_exhausted` item lists it.
   */
  accountWaits?: readonly AccountWait[] | undefined;
  now: Date;
}

/** An open update item (§4.6), as the engine keeps it. */
export interface InboxUpdate {
  id: string;
  kind: UpdateInboxKind;
  version: string | null;
  reason?: string | undefined;
  since: string;
}

/** The id of the one `accounts_exhausted` item, so it toasts once while open (§3.2). */
export const ACCOUNTS_EXHAUSTED_ITEM = "accounts_exhausted";

/** An item before ranking, with what ranking needs. */
interface Candidate {
  item: Omit<InboxItem, "rank">;
  unblock: number;
  since: number;
}

/** What the engine's own update items (§4.6) are about: they have no project. */
export const ENGINE_SUBJECT = "board-engine";

/** What the pool's `accounts_exhausted` item is about (§7.11). */
export const ACCOUNTS_SUBJECT = "accounts";

/**
 * What an item is about, as every client names it: the ticket's key, else
 * the project's draft, planning run or chat, else the engine (its update items).
 * The web board and the mods, which can't import this module, have the same.
 */
export function inboxSubject(
  item: Pick<InboxItem, "kind" | "project" | "ticket" | "draft" | "run" | "chat">,
): string {
  if (item.ticket !== null) return item.ticket;
  if (item.kind === "accounts_exhausted") return ACCOUNTS_SUBJECT;
  if (item.project === null) return ENGINE_SUBJECT;
  if (item.draft != null) return `${item.project} draft`;
  if (item.chat != null) return `${item.project} chat`;
  if (item.run != null) return `${item.project} planning`;
  return item.project;
}

/** The weight of each kind: the defaults with `[inbox.weights]` on top (§11). */
export function inboxWeights(
  weights: Partial<Record<InboxKind, number | undefined>> = {},
): Record<InboxKind, number> {
  const result = { ...DEFAULT_INBOX_WEIGHTS };
  for (const [kind, weight] of Object.entries(weights) as [InboxKind, number | undefined][]) {
    if (weight !== undefined) result[kind] = weight;
  }
  return result;
}

/** The id of a notice's item; it includes the time, so each occurrence is its own item. */
export function noticeItemId(notice: Pick<InboxNotice, "kind" | "project" | "ticket" | "since">) {
  const subject = notice.ticket === null ? "" : `/${notice.ticket}`;
  return `${notice.kind}:${notice.project}${subject}@${notice.since}`;
}

/**
 * The open inbox items across projects, ranked (§11): kind weight (highest
 * first), the ticket's unblock count (§7.2, highest first), age (oldest
 * first), then the id, so the order is total. Dismissed items of
 * informational kinds are left out; a dismissal of any other kind is ignored.
 * Each item's `rank` is its kind's weight.
 */
export function deriveInbox(input: InboxInput): InboxItem[] {
  const weights = inboxWeights(input.weights);
  const dismissed = new Set((input.dismissed ?? []).map((d) => d.id));
  const ranked = candidates(input)
    .filter(({ item }) => !(DISMISSIBLE_INBOX_KINDS.includes(item.kind) && dismissed.has(item.id)))
    .map((c) => ({ ...c, weight: weights[c.item.kind] }));
  ranked.sort(
    (a, b) =>
      b.weight - a.weight ||
      b.unblock - a.unblock ||
      a.since - b.since ||
      (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0),
  );
  return ranked.map(({ item, weight }) => ({ ...item, rank: weight }));
}

/** Every open item, unranked and before dismissals. */
function candidates(input: InboxInput): Candidate[] {
  const byId = new Map<string, Candidate>();
  const notices = input.notices ?? [];
  for (const project of input.projects) {
    for (const c of projectCandidates(project, notices, input.now)) {
      if (!byId.has(c.item.id)) byId.set(c.item.id, c);
    }
  }
  for (const update of input.updates ?? []) {
    if (byId.has(update.id)) continue;
    byId.set(update.id, {
      item: {
        id: update.id,
        kind: update.kind,
        project: null,
        ticket: null,
        version: update.version,
        ...(update.reason !== undefined && { reason: update.reason }),
        since: update.since,
      },
      unblock: 0,
      since: Date.parse(update.since),
    });
  }
  const exhausted = accountsExhausted(input.accountWaits ?? []);
  if (exhausted) byId.set(exhausted.item.id, exhausted);
  return [...byId.values()];
}

/**
 * The `accounts_exhausted` item (§11): one for the pool, without a project
 * or ticket, giving the earliest reset and what waits; as old as the longest
 * wait. `undefined` when nothing waits.
 */
function accountsExhausted(waits: readonly AccountWait[]): Candidate | undefined {
  if (waits.length === 0) return undefined;
  const earliest = (values: string[]) =>
    values.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
  const until = earliest(waits.map((w) => w.until));
  const since = earliest(waits.map((w) => w.since));
  const waiting = [...waits].sort(
    (a, b) =>
      Date.parse(a.since) - Date.parse(b.since) ||
      `${a.project}/${a.ticket ?? a.run}`.localeCompare(`${b.project}/${b.ticket ?? b.run}`),
  );
  const count = waits.length;
  return {
    item: {
      id: ACCOUNTS_EXHAUSTED_ITEM,
      kind: "accounts_exhausted",
      project: null,
      ticket: null,
      reason: `${count} ${count === 1 ? "run waits" : "runs wait"} for an account until ${until}`,
      until,
      waiting,
      since,
    },
    unblock: 0,
    since: Date.parse(since),
  };
}

function projectCandidates(
  project: InboxProject,
  allNotices: readonly InboxNotice[],
  now: Date,
): Candidate[] {
  const states = new Map(project.workflow.states.map((s) => [s.id, s]));
  const category = (ticket: InboxTicket): StateCategory | undefined =>
    states.get(ticket.status)?.category;
  const tickets = new Map(project.tickets.map((t) => [t.key, t]));
  const counts = unblockCounts(project.tickets, (t) => category(t) === "done");
  const unblock = (key: string | null) => (key === null ? 0 : (counts.get(key) ?? 0));
  const result: Candidate[] = [];
  const add = (item: Omit<InboxItem, "rank" | "project" | "since">, since: string) => {
    result.push({
      item: { ...item, project: project.slug, since },
      unblock: unblock(item.ticket),
      since: Date.parse(since),
    });
  };

  // Notices whose cause still holds.
  const ticketOf = (n: InboxNotice) => (n.ticket === null ? undefined : tickets.get(n.ticket));
  const notices = allNotices.filter(
    (n) => n.project === project.slug && noticeState(n, ticketOf(n), category) === "open",
  );
  for (const n of notices) {
    add(
      {
        id: noticeItemId(n),
        kind: n.kind,
        ticket: n.ticket,
        ...(n.schedule !== undefined && { schedule: n.schedule }),
        ...(n.reason !== undefined && { reason: n.reason }),
      },
      n.since,
    );
  }
  // An integration failure, or a pull request closed on the forge or that
  // can't merge, is the more specific reason a ticket waits in human review (§11).
  const integrationFailed = new Set(
    notices
      .filter(
        (n) => n.kind === "integration_failed" || n.kind === "pr_closed" || n.kind === "pr_blocked",
      )
      .map((n) => n.ticket),
  );

  // Tickets in a state with `notify` (D32), and due dates (§10).
  const latestReview = latestReviews(project.reviews ?? []);
  const warning = durationMs(project.dueWarning);
  for (const ticket of project.tickets) {
    // A ticket in a state the workflow doesn't have counts as not done (D38).
    const state = states.get(ticket.status);
    if (state && notifies(state)) {
      const review = latestReview.get(ticket.key);
      if (state.category === "review") {
        if (review?.verdict === "reject" && review.round >= project.maxRounds) {
          add(
            {
              id: itemId("review_exhausted", project.slug, ticket.key),
              kind: "review_exhausted",
              ticket: ticket.key,
              reason: `review rejected ${review.round} time${review.round === 1 ? "" : "s"}`,
            },
            ticket.entered_at ?? review.submitted,
          );
        } else if (!integrationFailed.has(ticket.key)) {
          add(
            {
              id: itemId("human_review", project.slug, ticket.key),
              kind: "human_review",
              ticket: ticket.key,
            },
            ticket.entered_at ?? review?.submitted ?? ticket.updated,
          );
        }
      } else {
        add(
          {
            id: itemId("triage", project.slug, ticket.key),
            kind: "triage",
            ticket: ticket.key,
            ...(ticket.sync?.triage !== undefined ? { reason: ticket.sync.triage } : {}),
          },
          ticket.entered_at ?? ticket.created,
        );
      }
    }
    // An outsider's issue waits for the person in whatever state it is (§14.7).
    if (
      awaitsAcceptance(ticket) &&
      !(state && notifies(state)) &&
      state?.category !== "done" &&
      state?.category !== "cancelled"
    ) {
      add(
        {
          id: itemId("triage", project.slug, ticket.key),
          kind: "triage",
          ticket: ticket.key,
          reason: ACCEPTANCE_WAIT,
        },
        ticket.entered_at ?? ticket.created,
      );
    }
    const waiting = ticket.sync?.conflicts ?? [];
    if (ticket.sync && waiting.length > 0) {
      add(
        {
          id: itemId("sync_conflict", project.slug, ticket.key),
          kind: "sync_conflict",
          ticket: ticket.key,
          reason: `changed on both the board and GitHub: ${waiting.map((c) => c.field).join(", ")}`,
          conflicts: [...waiting],
        },
        ticket.sync.since,
      );
    }
    if (ticket.due != null && state?.category !== "done" && state?.category !== "cancelled") {
      const due = dueTime(ticket.due, project.timezone);
      if (due !== null && now.getTime() >= due - warning) {
        add(
          {
            id: itemId("due", project.slug, ticket.key),
            kind: "due",
            ticket: ticket.key,
            reason: `${now.getTime() >= due ? "was due" : "due"} ${ticket.due}`,
          },
          new Date(due - warning).toISOString(),
        );
      }
    }
  }

  // Runs (§7.8).
  const runs = project.runs ?? [];
  const latestRun = latestRuns(runs);
  const latestPlan = runs
    .filter((r) => r.kind === "plan")
    .reduce((max, r) => Math.max(max, Date.parse(r.started_at)), Number.NEGATIVE_INFINITY);
  for (const run of runs) {
    const ticket = run.ticket === null ? undefined : tickets.get(run.ticket);
    if (run.ticket !== null && !ticket) continue;
    const signedOut =
      run.sign_in !== undefined && run.node !== undefined
        ? signInReason(run.sign_in, run.node)
        : undefined;
    // An agent that rests at its sign-in screen waits for the person just as a blocked one (§7.8).
    if (run.state === "blocked" || (signedOut !== undefined && isRunInProgress(run))) {
      add(
        {
          id: itemId("agent_blocked", project.slug, run.id),
          kind: "agent_blocked",
          ticket: run.ticket,
          run: run.id,
          run_kind: run.kind,
          ...(run.chat !== undefined ? { chat: run.chat } : {}),
          ...(ticket ? { state_category: category(ticket) ?? null } : {}),
          ...(signedOut !== undefined ? { reason: signedOut } : {}),
        },
        run.started_at,
      );
    } else if (
      run.state === "stopped" &&
      run.handoff_held !== undefined &&
      run.ended === undefined &&
      !(run.kind === "implement" && ticket?.agent === "never")
    ) {
      // Its hand-off waits for the person to sign its agent in (§7.8); the
      // engine keeps the field only while it does, whatever the kind of run.
      add(
        {
          id: itemId("agent_stopped", project.slug, run.id),
          kind: "agent_stopped",
          ticket: run.ticket,
          run: run.id,
          run_kind: run.kind,
          ...(run.chat !== undefined ? { chat: run.chat } : {}),
          ...(ticket ? { state_category: category(ticket) ?? null } : {}),
          reason: `its hand-off waits: ${run.handoff_held}`,
        },
        run.ended_at ?? run.started_at,
      );
    } else if (run.kind !== "chat" && (run.state === "stopped" || run.state === "failed")) {
      // Its hand-off, or the accounts_exhausted item while that waits, stands for it (§7.11).
      // An implementation run has none while its ticket is `agent: never`: it is the person's.
      const c = ticket && category(ticket);
      const held =
        run.kind === "implement" &&
        c === "active" &&
        ticket !== undefined &&
        !agentsGoOn(ticket, c);
      const limited = run.limit !== undefined && run.handoff_refused === undefined;
      if (limited && !held) continue;
      if (ticket) {
        if (latestRun.get(ticket.key) !== run) continue;
        if (c !== "active" && c !== "review") continue;
        // It ended to ask for more sets: the `elevation` item, or the run
        // that continues it, stands for it (§7.12).
        if (awaitsElevation(run, ticket, c, project.permissionSets ?? [])) continue;
      } else if (Date.parse(run.started_at) < latestPlan) {
        // A later planning run started: this one was restarted or replaced.
        continue;
      }
      add(
        {
          id: itemId("agent_stopped", project.slug, run.id),
          kind: "agent_stopped",
          ticket: run.ticket,
          run: run.id,
          run_kind: run.kind,
          ...(run.state === "stopped" && run.rested ? { rested: true as const } : {}),
          ...(ticket ? { state_category: category(ticket) ?? null } : {}),
          reason:
            run.state === "failed"
              ? (signedOut ?? (run.error ? `the run failed: ${run.error}` : "the run failed"))
              : run.handoff_refused !== undefined
                ? `its hand-off can't start: ${run.handoff_refused}`
                : limited
                  ? "the run stopped at a usage limit, and its ticket is set to agent: never"
                  : (signedOut ??
                    (run.rested
                      ? "the agent stopped without submitting; it may have asked something"
                      : "the run stopped without submitting")),
        },
        run.ended_at ?? run.started_at,
      );
    }
  }

  // Elevations (§7.12). A ticket no node can take waits for that first (§7.3).
  const nodeWaits = new Set(notices.filter((n) => n.kind === "agent_stopped").map((n) => n.ticket));
  for (const { ticket, sets, since, subject, restart } of project.elevations ?? []) {
    if (nodeWaits.has(ticket) && !restart) continue;
    add(
      {
        id: itemId("elevation", project.slug, subject),
        kind: "elevation",
        ticket,
        reason: `asks for ${setList(sets)}`,
      },
      since,
    );
  }

  // Drafts (§9.1).
  for (const draft of project.drafts ?? []) {
    add(
      { id: itemId("draft", project.slug, draft.id), kind: "draft", ticket: null, draft: draft.id },
      draft.created,
    );
  }
  return result;
}

function itemId(kind: InboxKind, project: string, subject: string): string {
  return `${kind}:${project}/${subject}`;
}

function notifies(state: State): boolean {
  return (state.on_enter ?? []).some((e) => e.effect === "notify");
}

/**
 * Whether a notice's cause still holds (see {@link InboxNoticeSchema}):
 * `unknown` when its ticket is missing from the input, so nothing can be
 * proven either way.
 */
function noticeState(
  notice: InboxNotice,
  ticket: InboxTicket | undefined,
  category: (ticket: InboxTicket) => StateCategory | undefined,
): "open" | "resolved" | "unknown" {
  if (notice.kind === "sync_failed") return "open";
  if (!ticket) return "unknown";
  if (isSyncNotice(notice.kind)) return "open";
  if (notice.kind === "schedule_skipped") {
    const c = category(ticket);
    return c !== "done" && c !== "cancelled" ? "open" : "resolved";
  }
  if (ticket.status !== notice.status) return "resolved";
  // Still in that state, but did it leave and come back after the notice?
  const entered = Date.parse(ticket.entered_at ?? ticket.updated);
  return entered <= Date.parse(notice.since) ? "open" : "resolved";
}

/** Each ticket's review with the highest round. */
function latestReviews(reviews: readonly InboxReview[]): Map<string, InboxReview> {
  const latest = new Map<string, InboxReview>();
  for (const review of reviews) {
    const seen = latest.get(review.ticket);
    if (!seen || review.round > seen.round) latest.set(review.ticket, review);
  }
  return latest;
}

/** Each ticket's latest run, of any kind ({@link isLaterRun}). */
function latestRuns(runs: readonly InboxRun[]): Map<string, InboxRun> {
  const latest = new Map<string, InboxRun>();
  for (const run of runs) {
    if (run.ticket === null) continue;
    const seen = latest.get(run.ticket);
    if (!seen || isLaterRun(run, seen)) latest.set(run.ticket, run);
  }
  return latest;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * `due` as milliseconds: a date-time as it is, a date alone from midnight of
 * that day in `timezone` (the host's when left out, D39). `null` if unparsable.
 */
export function dueTime(due: string, timezone?: string): number | null {
  const date = DATE_ONLY.exec(due);
  if (!date) {
    const ms = Date.parse(due);
    return Number.isNaN(ms) ? null : ms;
  }
  const local = Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
  // Midnight in the zone is `local` minus the zone's offset at that moment;
  // correct once more in case the offset changes around midnight.
  let ms = local - zoneOffset(local, timezone);
  ms = local - zoneOffset(ms, timezone);
  return ms;
}

const formats = new Map<string | undefined, Intl.DateTimeFormat>();

/**
 * A formatter for `timezone`, made once per zone. An unknown zone falls back
 * to the host's, so one bad project setting can't break the whole inbox.
 */
function zoneFormat(timezone: string | undefined): Intl.DateTimeFormat {
  let format = formats.get(timezone);
  if (!format) {
    const options: Intl.DateTimeFormatOptions = {
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    };
    try {
      format = new Intl.DateTimeFormat("en-US", { ...options, timeZone: timezone });
    } catch {
      format = zoneFormat(undefined);
    }
    formats.set(timezone, format);
  }
  return format;
}

/** The time zone's offset from UTC at `ms`, in milliseconds. */
function zoneOffset(ms: number, timezone: string | undefined): number {
  const parts = zoneFormat(timezone).formatToParts(new Date(ms));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

export type DismissResult =
  | { ok: true; dismissed: InboxDismissal[] }
  | { ok: false; code: "not_found" | "not_dismissible"; reason: string };

/**
 * Dismisses an open item (`POST /v1/inbox/:id/dismiss`): only informational
 * kinds can be dismissed (§3.1). `items` are the open items, as
 * {@link deriveInbox} returns them.
 */
export function dismissInboxItem(
  items: readonly Pick<InboxItem, "id" | "kind">[],
  dismissed: readonly InboxDismissal[],
  id: string,
  at: Date,
): DismissResult {
  const item = items.find((i) => i.id === id);
  if (!item) return { ok: false, code: "not_found", reason: `no open inbox item ${id}` };
  if (!DISMISSIBLE_INBOX_KINDS.includes(item.kind)) {
    return {
      ok: false,
      code: "not_dismissible",
      reason: `a ${item.kind} item can't be dismissed; it goes away when its cause is resolved`,
    };
  }
  return { ok: true, dismissed: [...dismissed, { id, at: at.toISOString() }] };
}

/**
 * `runtime/inbox.json` without what no longer matters: notices whose cause
 * is provably resolved, and dismissals that match no remaining notice. A
 * notice whose project or ticket is missing from `input` is kept, so a
 * partial view never loses notices.
 */
export function pruneInbox(input: InboxInput): InboxFile {
  const projects = new Map(input.projects.map((p) => [p.slug, p]));
  const notices = (input.notices ?? []).filter((n) => {
    const project = projects.get(n.project);
    if (!project) return true;
    const states = new Map(project.workflow.states.map((s) => [s.id, s.category]));
    const ticket = n.ticket === null ? undefined : project.tickets.find((t) => t.key === n.ticket);
    return noticeState(n, ticket, (t) => states.get(t.status)) !== "resolved";
  });
  const kept = new Set(notices.map(noticeItemId));
  return { notices, dismissed: (input.dismissed ?? []).filter((d) => kept.has(d.id)) };
}

/**
 * The items to show as a toast after a change: those in `after` that weren't
 * in `before`, of the kinds listed in §3.2 (D32). Every other new item is only
 * counted.
 */
export function newToastItems(
  before: readonly Pick<InboxItem, "id">[],
  after: readonly InboxItem[],
): InboxItem[] {
  const seen = new Set(before.map((i) => i.id));
  return after.filter((i) => !seen.has(i.id) && TOAST_INBOX_KINDS.includes(i.kind));
}
