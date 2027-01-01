/**
 * One ticket's sync (§14.5): compares the ticket, its issue and their base
 * field by field, and writes what follows to either side. The record is saved
 * after each side is written, so a sync cut short goes on from what both
 * sides really have.
 */
import {
  type BoardBase,
  bodyFromOutside,
  type ChangedBy,
  changedBy,
  comparableBody,
  decideField,
  type IssueSnapshot,
  type IssueValues,
  isSyncedLabel,
  issueValues,
  issueValuesOf,
  LabelSchema,
  lowestParentType,
  mergeLines,
  mergeSet,
  type Project,
  prefixedField,
  readPriority,
  readRisk,
  readType,
  SYNCED_FIELDS,
  type SyncedField,
  type SyncRecord,
  sameField,
  sameValue,
  splitHiddenLine,
  splitStatus,
  statusFromIssue,
  type Ticket,
  type TicketBase,
  typesForLink,
  withHiddenLine,
  withMirroredText,
} from "@herdr-board/core";
import { checkTicket } from "../api/check-ticket.ts";
import { ApiError } from "../api/errors.ts";
import { GitHubError } from "../forge/github/app.ts";
import {
  type GitHubIssues,
  IssueChanged,
  type IssueDetails,
  type IssueEvent,
  type IssueWrite,
  type Login,
  labelNames,
  type RestIssue,
} from "../forge/github/issues.ts";
import { unifiedDiff } from "../settings/patch.ts";
import type { Author } from "../store/commits.ts";
import type { Store } from "../store/store.ts";
import {
  type IssueChange,
  older,
  readTooSoon,
  unsettle,
  type Written,
  writeIssue,
} from "./issue-writer.ts";
import { boardBase, githubAuthor, type LinkTarget, snapshotFor } from "./link.ts";
import { type FullSyncConfig, sameRepoName } from "./linked.ts";
import { overwritten, type Seen, seenIn, seenOf, since } from "./seen.ts";

/** The fields that wait or are compared: the synced ones and the parent. */
export type ConflictField = SyncedField | "parent";

/** The person's choice for one waiting field (`POST …/sync/resolve`). */
export interface Choice {
  field: ConflictField;
  take: "board" | "github";
}

/** What the pass gives a ticket's sync. */
export interface SyncContext {
  store: Store;
  slug: string;
  project: Project;
  sync: FullSyncConfig;
  target: LinkTarget;
  issues: GitHubIssues;
  record: SyncRecord;
  now: () => Date;
  save: () => Promise<void>;
  isApp: (login: Login) => boolean;
  isPerson: (login: Login) => boolean;
  /** Each linked ticket's issue, and each linked issue's ticket. */
  numberOf: Map<string, number>;
  keyOf: Map<number, string>;
  /** An issue's REST id, for the relationship writes. */
  idOf: (number: number) => Promise<number>;
  /** An issue's ticket, imported now if it has none (§14.3); a reason when it can't be. */
  ticketFor: (number: number) => Promise<{ key: string } | { reason: string }>;
  /** Moves a ticket as the person, through the workflow (§14.3). */
  move: (key: string, to: string, author: Author) => Promise<Ticket>;
  /** Says which changes from GitHub weren't taken, and why (§11). */
  refused: (key: string, reasons: readonly string[]) => Promise<void>;
  /** An issue as it is now; `undefined` when it is gone or can't be read yet. */
  reread: (number: number) => Promise<{ issue: RestIssue; details: IssueDetails } | undefined>;
  /** Asks for another linked ticket's sync in the same pass. */
  also: (key: string) => void;
}

/** The ticket changed while its sync was worked out: it is worked out again. */
class TicketChanged extends Error {}

/** How often a sync is worked out again because the ticket or its issue changed. */
const ATTEMPTS = 5;

/** A body's diff in a notice is cut at this length. */
const DIFF_MAX = 20_000;

/**
 * One ticket's sync, from its issue as just read. Nothing is written over a
 * change made since: the issue is then read again, and the sync worked out
 * from that (§14.5). Throws {@link IssueChanged} when it never holds still.
 */
export async function syncTicket(
  context: SyncContext,
  key: string,
  issue: RestIssue,
  details: IssueDetails,
  choice?: Choice,
): Promise<void> {
  let found = { issue, details };
  const base = context.record.tickets[key];
  if (!base) return;
  // What the board wrote over is told from the history no attempt has read.
  let unread: Unread = base.writing
    ? { seen: base.writing, wrote: "written" }
    : { seen: seenIn(base), wrote: base.unsettled };
  for (let attempt = 1; ; attempt++) {
    try {
      await syncFields(context, key, found.issue, found.details, choice, unread);
      await syncRelations(context, key, found.issue, found.details, { choice });
      return;
    } catch (error) {
      if (error instanceof TicketChanged && attempt < ATTEMPTS) continue;
      if (!(error instanceof IssueChanged)) throw error;
      if (attempt >= ATTEMPTS) throw error.cause ?? error;
      unread = { seen: seenOf(found.issue, found.details), wrote: "written" };
      const read = await context.reread(issue.number);
      if (!read) return;
      if (older(read.issue, found.issue)) throw error;
      found = read;
    }
  }
}

/** Up to where an issue's history was read, and what the board has written since. */
interface Unread {
  seen: Seen;
  wrote: TicketBase["unsettled"];
}

// ── The fields ───────────────────────────────────────────────────────────────

interface Take {
  field: SyncedField;
  login: string | null;
  change: (ticket: Ticket) => Ticket;
  /**
   * What both sides then agree on, by the board's and by GitHub's side: not
   * always all the ticket has, as the board's own part is still to be written.
   */
  agreed: (ticket: BoardBase) => { board: Partial<BoardBase>; github: Partial<IssueValues> };
}

async function syncFields(
  context: SyncContext,
  key: string,
  read: RestIssue,
  details: IssueDetails,
  choice: Choice | undefined,
  unread: Unread,
): Promise<void> {
  const { store, slug, project, target, record, now } = context;
  let ticket = store.ticket(slug, key);
  const base = record.tickets[key];
  if (!ticket || !base) return;
  if (ticket.from_outside === "unknown") {
    // Imported before tickets recorded whose text they are (§14.7).
    const ours = (login: Login) => context.isApp(login) || context.isPerson(login);
    const outside = bodyFromOutside(details, ours);
    const settle = (current: Ticket): Ticket => {
      if (current.from_outside !== "unknown") return current;
      const { from_outside: _, ...rest } = current;
      return outside ? { ...current, from_outside: "waiting" } : (rest as Ticket);
    };
    ticket = await store.updateTicket(slug, key, settle, "system");
  }
  const exportOnly = context.sync.direction === "export";
  const workflow = project.workflow;
  const mine = issueValuesOf(ticket, workflow, target);
  const boardWas = issueValuesOf(base.board, workflow, target);
  const was: IssueValues = { ...boardWas, ...definedSides(base) };
  const theirs = issueValues(
    respelled(snapshotFor(read, details, target), [mine, was], ticket),
    target,
  );
  // Not read since `[sync] status` changed: what is there is where it starts.
  if (was.status.length === 0) was.status = theirs.status;
  const who = new Provenance(context, base, details, was, theirs);

  /** What the issue is to have. */
  const want: IssueValues = structuredClone(theirs);
  const conflicts = new Set(base.conflicts);
  const takes: Take[] = [];
  const refusals: string[] = [];
  const refuse = (field: string, by: ChangedBy, why?: string, diff?: string) => {
    refusals.push(
      `${field} ${byName(by)}: ${why ?? "only the logins in [sync] people change tickets from GitHub"}${diff ? `\n\n${diff}` : ""}`,
    );
  };
  const put = <F extends SyncedField>(field: F, from: IssueValues) => {
    want[field] = from[field];
  };

  if (!exportOnly) refusals.push(...lostEdits(context, details, theirs, was, unread));

  let move: { to: string; by: ChangedBy; from: string[] } | undefined;
  /** The field the person chose the board's value of, whose GitHub value is a new one of theirs. */
  let newer: SyncedField | undefined;
  for (const field of SYNCED_FIELDS) {
    if (field === "labels") continue;
    const waiting = conflicts.has(field);
    const left = base.left.includes(field);
    const same = sameField(field, mine[field], theirs[field]);
    const github = !sameField(field, was[field], theirs[field]);
    const chosen = waiting && choice?.field === field ? choice.take : undefined;
    // An issue closed by its pull request: the ticket follows that (§14.3).
    if (field === "status" && github && !same && !chosen && who.closedByPullRequest()) continue;
    const by = github ? who.of(field) : ({ who: "board" } as const);
    // Not the value they chose the board's over: they are asked again.
    if (chosen === "board" && !same && github && by.who === "person") newer = field;
    const decision = decideField({
      board:
        field === "status"
          ? left || waiting
            ? ticket.status !== base.board.status
            : !sameField("status", mine.status, was.status)
          : !sameField(field, mine[field], boardWas[field]),
      github,
      same,
      by,
      waiting,
      choice: newer === field ? undefined : chosen,
      exportOnly,
    });
    if (decision.refused) {
      const diff =
        field === "body" ? cut(unifiedDiff(`${was.body}`, `${theirs.body}`, "body.md")) : undefined;
      refuse(field, by, undefined, diff);
    }
    switch (decision.action) {
      case "none":
        break;
      case "agree":
        conflicts.delete(field);
        break;
      case "push":
        conflicts.delete(field);
        put(field, mine);
        break;
      case "restore":
        put(field, was);
        break;
      case "conflict": {
        const merged =
          field === "body" && !left
            ? mergeLines(
                comparableBody(boardWas.body),
                comparableBody(mine.body),
                comparableBody(theirs.body),
              )
            : undefined;
        if (!merged?.ok) {
          conflicts.add(field);
          break;
        }
        const text = merged.text === "" ? "" : `${merged.text}\n`;
        want.body = text;
        takes.push({
          field: "body",
          login: loginOf(by),
          change: (t) => ({ ...t, body: withMirroredText(t.body, text) }),
          // The board's part of it is still to go to the issue.
          agreed: () => ({ board: { body: theirs.body }, github: { body: theirs.body } }),
        });
        break;
      }
      case "take": {
        // Someone else changed it since: the value it had goes to both sides.
        const taken = decision.refused ? was : theirs;
        if (decision.refused) put(field, was);
        if (field === "status") {
          const to = statusFromIssue(chosen ? mine.status : was.status, taken.status, workflow);
          if (to.ok && to.value !== ticket.status) move = { to: to.value, by, from: taken.status };
          else if (to.ok) put("status", mine);
          else if (chosen) throw notTaken(key, to.reason);
          else {
            refuse(field, by, to.reason);
            put("status", was);
          }
          conflicts.delete(field);
          break;
        }
        const change = takeField(context, key, field, taken);
        if (!change.ok) {
          if (chosen) throw notTaken(key, change.reason);
          refuse(field, by, change.reason);
          put(field, was);
        } else {
          takes.push({
            field,
            // The person's own value, whoever tried to change it.
            login: decision.refused ? (context.sync.people[0] ?? null) : loginOf(by),
            change: change.value,
            agreed: (has) => ({
              board: { [field]: has[field] },
              github: { [field]: taken[field] },
            }),
          });
        }
        conflicts.delete(field);
        break;
      }
    }
  }

  // The labels, a set (§14.5).
  const synced = (labels: readonly string[] | undefined) => (labels ?? []).filter(isSyncedLabel);
  const labels = mergeSet({
    boardWas: synced(base.board.labels),
    board: synced(ticket.labels),
    githubWas: was.labels,
    github: theirs.labels,
    by: (label, added) => who.label(label, added),
    invalid: (label) => !LabelSchema.safeParse(label).success,
    exportOnly,
  });
  want.labels = [...labels.issue].sort();
  if (labels.add.length > 0 || labels.remove.length > 0) {
    const first = labels.add[0] ?? labels.remove[0];
    takes.push({
      field: "labels",
      login: loginOf(who.label(first as string, labels.add.length > 0)),
      change: (t) => ({
        ...t,
        labels: [
          ...(t.labels ?? []).filter((l) => !labels.remove.includes(l)),
          ...labels.add.filter((l) => !(t.labels ?? []).includes(l)),
        ],
      }),
      // The board's own labels, and those put back, are still to be written.
      agreed: () => ({
        board: {
          labels: [
            ...base.board.labels.filter((l) => !labels.remove.includes(l)),
            ...labels.add.filter((l) => !base.board.labels.includes(l)),
          ].sort(),
        },
        github: { labels: [...labels.agreed].sort() },
      }),
    });
  }
  for (const { item, added, login } of labels.refused) {
    const by: ChangedBy = who.label(item, added);
    refuse(
      `label ${item} ${added ? "added" : "removed"}`,
      by.who === "board" ? { who: "other", login } : by,
      by.who === "person" ? "it isn't a label the board can hold" : undefined,
    );
  }

  // The ticket takes what is the person's, each field by the ticket's rules (§5.2).
  const accepted: Take[] = [];
  let next = ticket;
  for (const take of takes) {
    try {
      next = checkTicket(store, project, take.change(next), next);
      accepted.push(take);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (choice?.field === take.field) throw notTaken(key, problemsOf(error));
      refuse(
        take.field,
        take.login === null ? { who: "other", login: null } : { who: "person", login: take.login },
        problemsOf(error),
      );
      put(take.field, take.field === "body" && conflictBoth(mine, boardWas) ? theirs : was);
    }
  }
  if (accepted.length > 0) {
    const from = ticket;
    ticket = await store.updateTicket(
      slug,
      key,
      (current) => {
        if (!sameValue(boardBase(current), boardBase(from))) throw new TicketChanged();
        const taken = accepted.reduce((t, take) => take.change(t), current);
        return checkTicket(store, project, { ...taken, updated: now().toISOString() }, current);
      },
      githubAuthor(accepted[0]?.login ?? null),
    );
    // Saved before GitHub is written: the ticket has these now.
    const has = boardBase(ticket);
    for (const { field, agreed } of accepted) {
      const { board, github } = agreed(has);
      Object.assign(base.board, board);
      base.conflicts = base.conflicts.filter((f) => f !== field);
      const shows = issueValuesOf(base.board as Ticket, workflow, target);
      setSide(base, field, { ...theirs, ...github }, shows);
    }
    await context.save();
  }
  if (move) {
    // Moved on the board meanwhile: what follows from both is worked out again.
    if (store.ticket(slug, key)?.status !== ticket.status) throw new TicketChanged();
    try {
      const moved = await context.move(key, move.to, githubAuthor(loginOf(move.by)));
      // Only its state: anything else changed meanwhile is the next sync's.
      ticket = { ...ticket, status: moved.status };
      put("status", issueValuesOf(ticket, workflow, target));
      // The issue's own value is kept as taken, and as left: the ticket's new
      // state still goes to it, also after a stop here.
      base.github.status = move.from;
      base.conflicts = base.conflicts.filter((f) => f !== "status");
      if (!base.left.includes("status")) base.left.push("status");
      await context.save();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      if (choice?.field === "status") {
        throw new ApiError(409, "transition_refused", error.message, error.details);
      }
      refuse("state", move.by, error.message);
      put("status", was);
    }
  }

  if (refusals.length > 0) await context.refused(key, refusals);
  const sent = fieldsOf(ticket);
  const written = await writeFields(context, key, read, theirs, want, {
    starting: async () => {
      base.writing = seenOf(read, details);
      await context.save();
    },
    current: () => {
      const now = store.ticket(slug, key);
      return now !== undefined && sameValue(fieldsOf(now), sent);
    },
  });

  // The base: what both sides have now (§14.5). The board's is the ticket as it
  // was written, not as it is: a change made meanwhile is the next sync's.
  const { parent, depends_on } = base.board;
  base.board = { ...boardBase(ticket), parent, depends_on };
  const shows = issueValuesOf(ticket, workflow, target);
  base.conflicts = base.conflicts.filter((f) => f === "parent");
  for (const field of SYNCED_FIELDS) {
    if (conflicts.has(field) && !sameField(field, shows[field], want[field])) {
      base.conflicts.push(field);
    }
    setSide(base, field, want, shows);
  }
  noteConflicts(base, now());
  // What was read and what was written on top of it, never what an answer
  // says beyond that: the next read is compared with it (§14.6).
  base.updated_at = written.updatedAt;
  base.synced_at = now().toISOString();
  base.seen = seenOf(read, details);
  delete base.writing;
  delete base.unsettled;
  if (written.wrote) unsettle(base, "written");
  else if (readTooSoon(read, now())) unsettle(base, "read");
  await context.save();
  if (written.unexpected) context.also(key);
  if (newer) throw newerValue(key, newer);
}

/** A ticket's synced values, without its relationships. */
function fieldsOf(ticket: Ticket): Omit<BoardBase, "parent" | "depends_on"> {
  const { parent: _, depends_on: __, ...fields } = boardBase(ticket);
  return fields;
}

/** The refusals for what someone changed just as the board wrote over it (§14.5). */
function lostEdits(
  context: SyncContext,
  details: IssueDetails,
  theirs: IssueValues,
  was: IssueValues,
  unread: Unread,
): string[] {
  const { target } = context;
  return overwritten({
    seen: unread.seen,
    details,
    wrote: unread.wrote,
    isApp: context.isApp,
    now: {
      title: details.content.title,
      state: splitStatus(theirs.status).state,
      type: details.content.type?.name ?? null,
    },
    bodyChanged: !sameField("body", theirs.body, was.body),
    project:
      target.status === "project" && target.project?.field?.name === "Status"
        ? { id: target.project.id, option: optionOf(theirs) }
        : undefined,
  }).map(({ field, login, value }) => {
    const theirs =
      value === undefined
        ? "theirs is in the edit history of the issue's body on GitHub"
        : `theirs was ${JSON.stringify(value)}`;
    return `${field} ${byName({ who: "other", login })}: the board wrote its own value at the same moment; ${theirs}`;
  });
}

/** The project's option among a `status` field's values. */
function optionOf(values: IssueValues): string | null {
  return values.status.find((s) => s.startsWith("project:"))?.slice("project:".length) ?? null;
}

/** Whether the board's body changed too: then a merge failed the ticket's rules. */
function conflictBoth(mine: IssueValues, was: IssueValues): boolean {
  return !sameField("body", mine.body, was.body);
}

/** The base's own values for GitHub's side of the synced fields. */
export function definedSides(base: TicketBase): Partial<IssueValues> {
  const { parent: _, depends_on: __, ...sides } = base.github;
  return Object.fromEntries(
    Object.entries(sides).filter(([, v]) => v !== undefined),
  ) as Partial<IssueValues>;
}

/** Records GitHub's side of a field: kept when it differs from the board's (left, or waiting). */
function setSide(base: TicketBase, field: SyncedField, has: IssueValues, shows: IssueValues): void {
  const sides = base.github as Record<string, unknown>;
  const same = sameField(field, has[field], shows[field]);
  if (same && field !== "status") delete sides[field];
  else sides[field] = has[field];
  base.left = base.left.filter((f) => f !== field);
  if (!same && !base.conflicts.includes(field)) base.left.push(field);
}

/** Since when the ticket's fields wait. */
function noteConflicts(base: TicketBase, now: Date): void {
  if (base.conflicts.length === 0) delete base.conflicts_since;
  else base.conflicts_since ??= now.toISOString();
}

/** How a field's value from GitHub changes the ticket; a reason when it isn't valid (§14.5). */
function takeField(
  context: SyncContext,
  key: string,
  field: Exclude<SyncedField, "labels" | "status">,
  theirs: IssueValues,
): { ok: true; value: (ticket: Ticket) => Ticket } | { ok: false; reason: string } {
  switch (field) {
    case "title":
      return { ok: true, value: (t) => ({ ...t, title: theirs.title.trim() }) };
    case "body":
      return { ok: true, value: (t) => ({ ...t, body: withMirroredText(t.body, theirs.body) }) };
    case "priority": {
      const read = readPriority(theirs.priority);
      if (!read.ok) return read;
      return { ok: true, value: (t) => ({ ...t, priority: read.value as Ticket["priority"] }) };
    }
    case "risk": {
      const read = readRisk(theirs.risk);
      if (!read.ok) return read;
      return {
        ok: true,
        value: (t) => {
          const { risk: _, ...rest } = t;
          return (read.value === null ? rest : { ...rest, risk: read.value }) as Ticket;
        },
      };
    }
    case "type": {
      const read = readType(theirs.type);
      if (!read.ok) return read;
      // Untyped now: the lowest type its sub-issues allow, as on import (§14.3).
      const children = context.store
        .tickets(context.slug)
        .filter((t) => t.parent === key)
        .map((t) => t.type);
      const type = read.value ?? lowestParentType(children);
      return type
        ? { ok: true, value: (t) => ({ ...t, type }) }
        : { ok: false, reason: "no type can hold its sub-issues" };
    }
  }
}

/** Writes what `want` changes of the issue, and its hidden line if it isn't the ticket's. */
function writeFields(
  context: SyncContext,
  key: string,
  read: RestIssue,
  theirs: IssueValues,
  want: IssueValues,
  hooks: { starting: () => Promise<void>; current: () => boolean },
): Promise<Written> {
  const { issues, target } = context;
  const write: IssueWrite = {};
  if (want.title !== theirs.title) write.title = want.title;
  if (!sameField("body", want.body, theirs.body)) write.body = withHiddenLine(want.body, key);
  else if (splitHiddenLine(read.body).key !== key)
    write.body = withHiddenLine(read.body ?? "", key);
  const type = want.type.find((t) => !t.startsWith("type:")) ?? null;
  if (type !== (read.type?.name ?? null)) write.type = type;
  const current = labelNames(read);
  const others = current.filter((l) => {
    const field = prefixedField(l);
    // Labels the sync doesn't take: `node:`, and `status:` when states show elsewhere.
    return field === undefined
      ? !isSyncedLabel(l)
      : field === "status" && target.status !== "label";
  });
  const labels = [
    ...others,
    ...want.labels,
    ...want.type.filter((t) => t.startsWith("type:")),
    ...want.priority,
    ...want.risk,
    ...want.status.filter((s) => s.startsWith("status:")),
  ];
  const state = splitStatus(want.status).state;
  if (state !== splitStatus(theirs.status).state) {
    write.state = state === "open" ? "open" : "closed";
    if (state !== "open") {
      write.state_reason = state === "closed:not_planned" ? "not_planned" : "completed";
    }
  }
  let option: IssueChange["option"];
  if (target.status === "project" && target.project?.field) {
    const { project } = target;
    const to = optionOf(want);
    const from = optionOf(theirs);
    const found = project.field?.options.find((o) => o.name.toLowerCase() === to?.toLowerCase());
    if (to !== from && (to === null || found))
      option = { project, from, to, id: found?.id ?? null };
  }
  return writeIssue(issues, read, { write, labels, option }, hooks);
}

/**
 * GitHub's labels ignore case, and an issue shows a label as the repository
 * first spelled it: one the ticket or the base has is read in their spelling.
 */
function respelled(
  issue: IssueSnapshot,
  values: readonly IssueValues[],
  ticket: Ticket,
): IssueSnapshot {
  const known = new Map<string, string>();
  for (const label of [
    ...values.flatMap((v) => [...v.labels, ...v.type, ...v.priority, ...v.risk, ...v.status]),
    ...(ticket.labels ?? []),
  ]) {
    if (!known.has(label.toLowerCase())) known.set(label.toLowerCase(), label);
  }
  return { ...issue, labels: issue.labels.map((l) => known.get(l.toLowerCase()) ?? l) };
}

// ── Who changed it (§14.5) ───────────────────────────────────────────────────

class Provenance {
  private readonly added: Map<string, Login>;
  private readonly removed: Map<string, Login>;

  constructor(
    private readonly context: SyncContext,
    private readonly base: TicketBase,
    private readonly details: IssueDetails,
    private readonly was: IssueValues,
    private readonly theirs: IssueValues,
  ) {
    const lower = (actors: Readonly<Record<string, Login>>) =>
      new Map(Object.entries(actors).map(([label, login]) => [label.toLowerCase(), login]));
    this.added = lower(details.labelActors);
    this.removed = lower(details.history.unlabeled);
  }

  private by(actors: readonly (Login | undefined)[]): ChangedBy {
    return changedBy(actors, this.context.isApp, this.context.isPerson);
  }

  label(label: string, added: boolean): ChangedBy {
    return this.by([(added ? this.added : this.removed).get(label.toLowerCase())]);
  }

  /** The actors of the labels that differ between two values of a field. */
  private labelActors(was: readonly string[], now: readonly string[]): (Login | undefined)[] {
    return [
      ...now.filter((l) => !was.includes(l)).map((l) => this.added.get(l.toLowerCase())),
      ...was.filter((l) => !now.includes(l)).map((l) => this.removed.get(l.toLowerCase())),
    ];
  }

  of(field: Exclude<SyncedField, "labels">): ChangedBy {
    const { history } = this.details;
    const was = this.was[field];
    const now = this.theirs[field];
    switch (field) {
      case "title":
        return this.by([history.title]);
      case "body":
        return this.body();
      case "status":
        return this.status();
      case "type": {
        const label = (v: string) => v.startsWith("type:");
        const issueType = (values: readonly string[]) => values.find((v) => !label(v));
        const [a, b] = [was as string[], now as string[]];
        return this.by([
          ...(issueType(a) !== issueType(b) ? [history.issueType] : []),
          ...this.labelActors(a.filter(label), b.filter(label)),
        ]);
      }
      default:
        return this.by(this.labelActors(was as string[], now as string[]));
    }
  }

  /** Every edit since the base counts: one by someone else refuses them all. */
  private body(): ChangedBy {
    const { edits, editsSince } = this.details.history;
    const mark = seenIn(this.base).edits;
    const known =
      editsSince !== null && (editsSince === "" || Date.parse(editsSince) < Date.parse(mark.at));
    const editors = since(mark, edits).map((e) => e.editor);
    return this.by(known ? editors : [...editors, null]);
  }

  private status(): ChangedBy {
    const { history } = this.details;
    const was = splitStatus(this.was.status);
    const now = splitStatus(this.theirs.status);
    const named = (list: readonly string[], prefix: string) =>
      list.filter((v) => v.startsWith(prefix));
    const actors: (Login | undefined)[] = [];
    if (was.state !== now.state) actors.push(history.state?.actor);
    actors.push(...this.labelActors(named(was.named, "status:"), named(now.named, "status:")));
    if (!sameValue(named(was.named, "project:"), named(now.named, "project:"))) {
      const changes = this.fieldChanges();
      actors.push(...(changes.length > 0 ? changes.map((c) => c.actor) : [null]));
    }
    return this.by(actors);
  }

  /** The project field's changes since the base (§14.5). */
  private fieldChanges(): Pick<IssueEvent, "actor">[] {
    const project = this.context.target.project;
    if (!project?.field) return [];
    const { statusField, fieldValue } = this.details.history;
    if (project.field.name === "Status") {
      return since(seenIn(this.base).events, statusField[project.id] ?? []);
    }
    // Another field has no history: only who wrote the value it has now.
    const value = fieldValue[project.id];
    return value ? [{ actor: value.writer }] : [];
  }

  /** Whether the issue was closed by its pull request and nothing else of its state changed. */
  closedByPullRequest(): boolean {
    const was = splitStatus(this.was.status);
    const now = splitStatus(this.theirs.status);
    return (
      was.state === "open" &&
      now.state !== "open" &&
      this.details.history.state?.byPullRequest === true &&
      sameValue(was.named, now.named)
    );
  }
}

function loginOf(by: ChangedBy): string | null {
  return by.who === "board" ? null : by.login;
}

function byName(by: ChangedBy): string {
  if (by.who === "board") return "by the board";
  return by.login === null ? "by an unknown account" : `by @${by.login}`;
}

function problemsOf(error: ApiError): string {
  const problems = (error.details?.problems ?? []) as { message: string }[];
  return problems.length > 0 ? problems.map((p) => p.message).join("; ") : error.message;
}

/** The value of GitHub's the person chose isn't one the ticket can have. */
function notTaken(key: string, reason: string): ApiError {
  return new ApiError(409, "transition_refused", `${key} can't take GitHub's value: ${reason}`, {
    ticket: key,
    reasons: [{ code: "invalid_value", message: reason }],
  });
}

/** The person chose the board's value over one that isn't GitHub's any more. */
function newerValue(key: string, field: ConflictField): ApiError {
  return new ApiError(
    409,
    "conflict_changed",
    `${key}'s ${field} changed on GitHub since: choose again`,
    { ticket: key, field },
  );
}

/** A relationship write GitHub refuses when the relationship isn't as it was read. */
async function ifUnchanged(number: number, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!(error instanceof GitHubError) || ![404, 422].includes(error.status)) throw error;
    throw new IssueChanged(number, error);
  }
}

function cut(text: string): string {
  return text.length > DIFF_MAX ? `${text.slice(0, DIFF_MAX)}\n…` : text;
}

// ── The relationships (§14.3, §14.5) ─────────────────────────────────────────

/** A ticket's relationships as GitHub can have them: to tickets with an issue. */
export function mappedRelations(
  ticket: Pick<Ticket, "parent" | "depends_on">,
  numberOf: ReadonlyMap<string, number>,
): Pick<BoardBase, "parent" | "depends_on"> & { pending: ("parent" | "depends_on")[] } {
  const parent = ticket.parent ?? null;
  const depends = ticket.depends_on ?? [];
  const mapped = depends.filter((k) => numberOf.has(k));
  return {
    parent: parent !== null && numberOf.has(parent) ? parent : null,
    depends_on: mapped,
    pending: [
      ...(parent !== null && !numberOf.has(parent) ? (["parent"] as const) : []),
      ...(mapped.length < depends.length ? (["depends_on"] as const) : []),
    ],
  };
}

/**
 * Syncs a ticket's parent and blockers. With `adopt`, for an issue older than
 * the link that is imported only now, what is there counts as at the first
 * import: whoever made it, and what the board can't hold is left alone (§14.3).
 */
export async function syncRelations(
  context: SyncContext,
  key: string,
  issue: RestIssue,
  details: IssueDetails,
  options: { adopt?: boolean; choice?: Choice | undefined } = {},
): Promise<void> {
  const { store, slug, target, record, numberOf, keyOf, issues } = context;
  const ticket = store.ticket(slug, key);
  const base = record.tickets[key];
  if (!ticket || !base) return;
  const exportOnly = context.sync.direction === "export";
  const here = (r: { repo: string }) =>
    sameRepoName(r.repo, target.repo) || sameRepoName(r.repo, target.fullName ?? target.repo);
  const by = (actor: Login | undefined): ChangedBy =>
    options.adopt
      ? ({ who: "person", login: actor ?? null } as ChangedBy)
      : changedBy([actor], context.isApp, context.isPerson);
  const refusals: string[] = [];
  const history = details.history;

  // ── The parent, one value ──
  const theirs = details.parent && here(details.parent) ? details.parent.number : null;
  const was =
    base.github.parent !== undefined
      ? base.github.parent
      : base.board.parent !== null
        ? (numberOf.get(base.board.parent) ?? null)
        : null;
  const mapped = mappedRelations(ticket, numberOf);
  const mine = mapped.parent !== null ? (numberOf.get(mapped.parent) as number) : null;
  const waiting = base.conflicts.includes("parent");
  const chosen = waiting && options.choice?.field === "parent" ? options.choice.take : undefined;
  const github = theirs !== was;
  const author = github
    ? by(
        theirs !== null
          ? history.parentAdded[theirs]
          : was !== null
            ? history.parentRemoved[was]
            : null,
      )
    : ({ who: "board" } as const);
  // As for the fields: not the value they chose the board's over.
  const newer = chosen === "board" && github && theirs !== mine && author.who === "person";
  const decision = decideField({
    board: mapped.parent !== base.board.parent,
    github,
    same: theirs === mine,
    by: author,
    waiting,
    choice: newer ? undefined : chosen,
    exportOnly,
  });
  // Told before it is put back: after a write that fails there is nothing left to tell.
  if (decision.refused) {
    await context.refused(key, [`sub-issue change ${byName(author)}: put back`]);
  }
  // The ticket's side as this sync worked it out, and what it took: the base
  // gets this, never the ticket as it is once GitHub answered.
  const agreed = { parent: mapped.parent, depends_on: [...mapped.depends_on] };
  const unchanged = () => {
    const current = store.ticket(slug, key);
    const now = current && mappedRelations(current, numberOf);
    if (
      now?.parent !== agreed.parent ||
      !sameValue([...now.depends_on].sort(), [...agreed.depends_on].sort())
    ) {
      throw new IssueChanged(issue.number);
    }
  };
  let wrote = false;
  const write = async (work: () => Promise<void>) => {
    await ifUnchanged(issue.number, work);
    wrote = true;
  };
  // Taken off the parent it was read with, then given one only while it has
  // none: GitHub refuses either when someone else was faster.
  const setParent = async (number: number | null) => {
    if (number === theirs) return;
    if (theirs !== null) await write(() => issues.removeSubIssue(theirs, issue.id, unchanged));
    if (number !== null) await write(() => issues.addSubIssue(number, issue.id, unchanged));
  };
  let hasParent = theirs;
  let leftAlone: string | undefined;
  let conflict = waiting;
  switch (decision.action) {
    case "agree":
      conflict = false;
      break;
    case "push":
      // One left alone goes only when the ticket gets another parent (§14.3).
      if (mine !== null || !base.left.includes("parent")) {
        await setParent(mine);
        hasParent = mine;
      }
      conflict = false;
      break;
    case "restore":
      await setParent(was);
      hasParent = was;
      break;
    case "conflict":
      conflict = true;
      break;
    case "take": {
      // Someone else changed it since: the one it had goes to both sides.
      const taken = decision.refused ? was : theirs;
      const login = decision.refused ? (context.sync.people[0] ?? null) : loginOf(author);
      const has = ticket.parent ?? null;
      leftAlone = await takeParent(context, key, taken, login, (current) => {
        if ((current.parent ?? null) !== has) throw new IssueChanged(issue.number);
      });
      if (leftAlone === undefined) {
        agreed.parent = taken !== null ? (keyOf.get(taken) ?? null) : null;
      }
      if (leftAlone !== undefined && chosen) throw notTaken(key, leftAlone);
      if (decision.refused) {
        await setParent(was);
        hasParent = was;
      }
      if (leftAlone !== undefined && !options.adopt) {
        refusals.push(
          `sub-issue of #${theirs} ${byName(author)}: ${leftAlone}; it is left alone on GitHub`,
        );
      }
      conflict = false;
      break;
    }
    case "none":
      break;
  }

  // ── The blockers, a set ──
  const blockedBy = details.blockedBy.filter(here).map((r) => r.number);
  const blockersWas =
    base.github.depends_on ??
    base.board.depends_on.map((k) => numberOf.get(k)).filter((n) => n !== undefined);
  const numbers = (keys: readonly string[]) =>
    keys.map((k) => numberOf.get(k)).filter((n) => n !== undefined);
  const blockers = mergeSet<number>({
    boardWas: numbers(base.board.depends_on),
    board: numbers(mapped.depends_on),
    githubWas: blockersWas,
    github: blockedBy,
    by: (n, added) => by((added ? history.blockerAdded : history.blockerRemoved)[n]),
    exportOnly,
  });
  for (const { item, added, login } of blockers.refused) {
    refusals.push(
      `blocker #${item} ${added ? "added" : "removed"} ${byName({ who: "other", login })}: put back`,
    );
  }
  const alone = new Map<number, string>();
  if (blockers.remove.length > 0) {
    const gone = blockers.remove.map((n) => keyOf.get(n));
    await changeTicket(
      context,
      key,
      loginOf(by(history.blockerRemoved[blockers.remove[0] as number])),
      (t) => ({ ...t, depends_on: (t.depends_on ?? []).filter((k) => !gone.includes(k)) }),
    );
    agreed.depends_on = agreed.depends_on.filter((k) => !gone.includes(k));
  }
  for (const n of blockers.add) {
    const actor = by(history.blockerAdded[n]);
    const reason = await takeBlocker(context, key, n, loginOf(actor));
    if (reason === undefined) {
      const blocker = keyOf.get(n);
      if (blocker !== undefined && !agreed.depends_on.includes(blocker)) {
        agreed.depends_on.push(blocker);
      }
      continue;
    }
    alone.set(n, reason);
    if (!options.adopt) {
      refusals.push(`blocked by #${n} ${byName(actor)}: ${reason}; it is left alone on GitHub`);
    }
  }
  if (refusals.length > 0) await context.refused(key, refusals);
  for (const n of blockers.issue) {
    if (blockedBy.includes(n)) continue;
    const id = await context.idOf(n);
    await write(() => issues.addBlockedBy(issue.number, id, unchanged));
  }
  for (const n of blockedBy) {
    if (blockers.issue.includes(n)) continue;
    const id = await context.idOf(n);
    await write(() => issues.removeBlockedBy(issue.number, id, unchanged));
  }

  // ── The base ──
  const now = {
    ...agreed,
    pending: mappedRelations(store.ticket(slug, key) ?? ticket, numberOf).pending,
  };
  base.board.parent = now.parent;
  base.board.depends_on = now.depends_on;
  base.left = base.left.filter((f) => f !== "parent" && f !== "depends_on");
  base.conflicts = base.conflicts.filter((f) => f !== "parent");
  delete base.github.parent;
  delete base.github.depends_on;
  if (hasParent !== (now.parent !== null ? (numberOf.get(now.parent) ?? null) : null)) {
    base.github.parent = hasParent;
    if (conflict) base.conflicts.push("parent");
    else base.left.push("parent");
  }
  noteConflicts(base, context.now());
  const onGitHub = [...blockers.issue].sort((a, b) => a - b);
  if (
    !sameValue(
      onGitHub,
      numbers(now.depends_on).sort((a, b) => a - b),
    )
  ) {
    base.github.depends_on = onGitHub;
    base.left.push("depends_on");
  }
  if (now.pending.length > 0) base.pending = now.pending;
  else delete base.pending;
  base.github_only = [
    ...base.github_only.filter(
      (g) =>
        (g.relation === "parent"
          ? base.github.parent === g.issue && leftAlone === undefined
          : base.github.depends_on?.includes(g.issue) &&
            !numbers(now.depends_on).includes(g.issue)) && !alone.has(g.issue),
    ),
    ...(leftAlone !== undefined && theirs !== null
      ? [{ relation: "parent" as const, issue: theirs, reason: leftAlone }]
      : []),
    ...[...alone].map(([n, reason]) => ({ relation: "blocked_by" as const, issue: n, reason })),
  ];
  base.outside = [details.parent, ...details.blockedBy, ...details.subIssues]
    .filter((r) => r !== null && !here(r))
    .map((r) => `https://github.com/${r?.repo}/issues/${r?.number}`);
  if (wrote) unsettle(base, "written");
  await context.save();

  // A sub-issue's event is on the sub-issue, whose `updated_at` may not have
  // changed: it is read when this issue's list doesn't match the base.
  const listed = new Set(details.subIssues.filter(here).map((r) => r.number));
  const known = new Set(base.sub_issues ?? []);
  const read = new Set<number>();
  for (const n of listed) {
    const child = keyOf.get(n);
    const other = child !== undefined ? record.tickets[child] : undefined;
    read.add(n);
    if (child !== undefined && other && parentNumber(other, numberOf) !== issue.number) {
      context.also(child);
    } else if (child === undefined && !exportOnly && !known.has(n)) {
      // Not imported: one linked since the issue was last read is now (§14.3).
      const found = await context.ticketFor(n);
      if ("key" in found) context.also(found.key);
      else read.delete(n);
    }
  }
  const subIssues = [...read].sort((a, b) => a - b);
  if (!sameValue(subIssues, base.sub_issues ?? [])) {
    base.sub_issues = subIssues;
    await context.save();
  }
  if (listed.size < 100) {
    for (const [child, known] of Object.entries(record.tickets)) {
      if (parentNumber(known, numberOf) === issue.number && !listed.has(known.issue)) {
        context.also(child);
      }
    }
  }
  if (newer) throw newerValue(key, "parent");
}

function parentNumber(base: TicketBase, numberOf: ReadonlyMap<string, number>): number | null {
  if (base.github.parent !== undefined) return base.github.parent;
  return base.board.parent !== null ? (numberOf.get(base.board.parent) ?? null) : null;
}

/**
 * Gives the ticket its issue's parent (§14.3); why not, when the board can't
 * hold it. `check` throws when the ticket isn't as the sync read it.
 */
async function takeParent(
  context: SyncContext,
  key: string,
  number: number | null,
  login: string | null,
  check: (current: Ticket) => void,
): Promise<string | undefined> {
  const { store, slug, project, record } = context;
  if (number === null) {
    await changeTicket(context, key, login, (t) => {
      check(t);
      const { parent: _, ...rest } = t;
      return rest as Ticket;
    });
    return undefined;
  }
  const found = await context.ticketFor(number);
  if ("reason" in found) return found.reason;
  const parent = found.key;
  const tickets = new Map(
    store.tickets(slug).map((t) => {
      const base = record.tickets[t.key];
      const type = base ? readType(base.github.type ?? [`type:${base.board.type}`]) : undefined;
      return [
        t.key,
        {
          key: t.key,
          type: t.type,
          parent: t.parent ?? null,
          untyped: base !== undefined && type?.ok === true && type.value === null,
        },
      ];
    }),
  );
  const types = typesForLink(tickets, key, parent);
  if (!types.ok) return types.reason;
  try {
    // Checked as a whole before anything is written.
    if (types.types.length === 0) {
      const ticket = store.ticket(slug, key) as Ticket;
      checkTicket(store, project, { ...ticket, parent }, ticket);
    }
    for (const [other, type] of types.types) {
      await changeTicket(context, other, login, (t) => ({ ...t, type }));
      const base = record.tickets[other];
      if (base) {
        base.board.type = type;
        base.worked_out = true;
        base.github.type ??= [];
        if (!base.left.includes("type")) base.left.push("type");
      }
    }
    await changeTicket(context, key, login, (t) => {
      check(t);
      return { ...t, parent };
    });
    return undefined;
  } catch (error) {
    if (error instanceof ApiError) return problemsOf(error);
    throw error;
  }
}

/** Makes the ticket depend on an issue's; why not, when the board can't hold it. */
async function takeBlocker(
  context: SyncContext,
  key: string,
  number: number,
  login: string | null,
): Promise<string | undefined> {
  const found = await context.ticketFor(number);
  if ("reason" in found) return found.reason;
  try {
    await changeTicket(context, key, login, (t) => ({
      ...t,
      depends_on: [...new Set([...(t.depends_on ?? []), found.key])],
    }));
    return undefined;
  } catch (error) {
    if (error instanceof ApiError) return problemsOf(error);
    throw error;
  }
}

/** A change of a ticket from GitHub, by the ticket's rules (§5.2). */
async function changeTicket(
  context: SyncContext,
  key: string,
  login: string | null,
  change: (ticket: Ticket) => Ticket,
): Promise<void> {
  const { store, slug, project } = context;
  await store.updateTicket(
    slug,
    key,
    (current) =>
      checkTicket(
        store,
        project,
        { ...change(current), updated: context.now().toISOString() },
        current,
      ),
    githubAuthor(login),
  );
}
