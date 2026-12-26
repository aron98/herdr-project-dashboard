/**
 * Linking a project to a GitHub repository's issues (§14.1, §14.6): the
 * plan (which issues are imported, which tickets exported, which match),
 * then the first import, which changes nothing on GitHub but each imported
 * issue's hidden line, and the first export, which makes an issue for each
 * ticket that has none and then sets their relationships.
 *
 * Every step is safe to run again: the record lists an issue as imported
 * before its ticket is made, and a ticket as exported before its issue is
 * made; a ticket made from an issue gets its `external` at once, and an
 * exported issue carries the App's hidden line. So a link cut short (an
 * error, a restart) matches what it already did, knows which of the
 * matches it made itself, and still sets their relationships.
 *
 * The base records only what GitHub really has (§14.5): a relationship
 * the link didn't write is left on GitHub (the issue already there lacks
 * it, or has another) or pending (the other ticket has no issue yet),
 * never agreed.
 */
import {
  awaitsAcceptance,
  type BoardBase,
  bodyFromOutside,
  categoryOf,
  DEFAULT_PRIORITY,
  discoveryState,
  type ExternalRef,
  type GitHubOnly,
  hiddenLineTrusted,
  type IssueSnapshot,
  type IssueValues,
  issueStateOf,
  issueTypeOf,
  issueValues,
  issueValuesOf,
  type MissingIssue,
  mirroredBody,
  oursMatcher,
  type Project,
  type RefusedMatch,
  type RelationNode,
  type ResolvedRelations,
  resolveRelations,
  SYNCED_FIELDS,
  type SyncConfig,
  type SyncedField,
  type SyncImport,
  type SyncRecord,
  type SyncTarget,
  sameField,
  sameValue,
  splitHiddenLine,
  stateOptionName,
  type TakenFields,
  type Ticket,
  type TicketBase,
  TicketSchema,
  type TicketType,
  takenFields,
  withHiddenLine,
} from "@herdr-board/core";
import { GitHubError, unreadable } from "../forge/github/app.ts";
import {
  agrees,
  type GitHubIssues,
  IssueChanged,
  type IssueDetails,
  type IssueWrite,
  type OrgProject,
  type RestIssue,
  snapshotOf,
} from "../forge/github/issues.ts";
import type { Author } from "../store/commits.ts";
import { DeletedTicketError, type Store, UnknownTicketError } from "../store/store.ts";
import { unsettle, writeLine } from "./issue-writer.ts";
import { seenOf } from "./seen.ts";

/** A `[sync]` with every value filled in, as the link uses it. */
export type FullSyncConfig = {
  [K in Exclude<keyof SyncConfig, "project">]-?: NonNullable<SyncConfig[K]>;
} & Pick<SyncConfig, "project">;

/** What one link does: its settings, and where the repository's issues go. */
export interface LinkSettings {
  sync: FullSyncConfig;
  import: SyncImport;
  /** The `todo` state open issues go into (§14.6). */
  into: string;
}

/** A value or relationship the link leaves on GitHub (§14.5, §14.3), for the dry run. */
export interface LeftValue {
  issue: number;
  field: string;
  github: unknown;
}

/** The plan of a link (§14.6): also the dry run's answer. */
export interface LinkPlan {
  issues: Map<number, RestIssue>;
  details: Map<number, IssueDetails>;
  /** Tickets matched to issues, by `external` or a trusted hidden line. */
  matched: Map<string, number>;
  /** Issues that become tickets, in number order. */
  imports: number[];
  /**
   * Issues this link imported before it was cut short (matched now by
   * `external`), in number order: they get their relationships as `imports` do.
   */
  resumed: number[];
  /** Tickets that become issues, in key order. */
  exports: string[];
  refused: RefusedMatch[];
  /** Tickets this link made or exported that were deleted since, with their issues. */
  deleted: Map<string, number>;
  /** Tickets whose `external` names an issue the repository doesn't list, in key order. */
  missing: MissingIssue[];
  relations: ResolvedRelations;
  /** What each imported issue gives its ticket. */
  taken: Map<number, TakenFields>;
  /** Those of them whose body someone outside `people` had a hand in (§14.7). */
  fromOutside: Set<number>;
  left: LeftValue[];
  outside: Map<number, string[]>;
}

/** The dry run's answer (§13.3). */
export interface LinkWould {
  import: number;
  export: number;
  match: number;
  refused: RefusedMatch[];
  missing: MissingIssue[];
  left: LeftValue[];
  github_only: {
    issue: number;
    relation: "parent" | "blocked_by";
    other: number;
    reason: string;
  }[];
  outside: { issue: number; urls: string[] }[];
}

/** The repository as the link found it. */
export interface LinkTarget extends SyncTarget {
  repo: string;
  /** The repository's name as GitHub has it now: another one after a rename. */
  fullName?: string;
  /** The board's App: without it, its own writes would count as an outsider's. */
  appSlug: string;
  /** Under `status = "project"`: the project and its `Status` field. */
  project?: OrgProject;
}

/** How far a link is (§13.3). */
export interface LinkProgress {
  imported: number;
  exported: number;
  total: number;
}

export interface LinkJobOptions {
  store: Store;
  project: Project;
  issues: GitHubIssues;
  settings: LinkSettings;
  target: LinkTarget;
  now: () => Date;
  /** Saves the record after each step. */
  save: (record: SyncRecord) => Promise<void>;
  record: SyncRecord;
  progress?: (progress: LinkProgress) => void;
  /** Whether the link was called off (unlinked): it stops at the next step. */
  cancelled?: () => boolean;
}

export class LinkCancelled extends Error {
  constructor() {
    super("the link was called off");
  }
}

// ── The plan ─────────────────────────────────────────────────────────────────

/**
 * Works out what linking does, reading the repository's issues (§14.6).
 * `resumed` are the issues the link imported before it was cut short.
 */
export async function planLink(
  store: Store,
  project: Project,
  issues: GitHubIssues,
  settings: LinkSettings,
  target: LinkTarget,
  resumed: ReadonlySet<number> = new Set(),
  record?: SyncRecord,
): Promise<LinkPlan> {
  const ours = oursMatcher(settings.sync.people, target.appSlug);
  const listed = await issues.list();
  const byNumber = new Map(listed.map((i) => [i.number, i]));
  const tickets = store.tickets(project.slug);
  const details = new Map<number, IssueDetails>();
  const field = target.project?.field?.name;
  const fetchDetails = async (numbers: Iterable<number>) => {
    const missing = [...new Set(numbers)].filter((n) => byNumber.has(n) && !details.has(n));
    for (const [n, read] of await issues.details(missing, field)) {
      // Changed since the list was read: who changed what must fit what is taken.
      let d: IssueDetails | undefined = read;
      for (let i = 0; d && !agrees(byNumber.get(n) as RestIssue, d); i++) {
        if (i === 3) throw new IssueChanged(n);
        byNumber.set(n, await issues.get(n));
        d = (await issues.details([n], field)).get(n);
      }
      if (d) details.set(n, d);
    }
    // Nothing is taken as an outsider's, or as unrelated, for want of an answer.
    const unknown = missing.find((n) => !details.has(n));
    if (unknown !== undefined) throw unreadable(`who wrote #${unknown}`);
  };

  // Matching: `external`, then trusted hidden lines (§14.3).
  const matched = new Map<string, number>();
  const matchedIssues = new Set<number>();
  const missing: MissingIssue[] = [];
  for (const ticket of tickets) {
    const number = linkedNumber(ticket, target.repo);
    if (number !== undefined && !byNumber.has(number)) {
      missing.push({ ticket: ticket.key, issue: number });
    } else if (number !== undefined && !matchedIssues.has(number)) {
      matched.set(ticket.key, number);
      matchedIssues.add(number);
    }
  }
  const withLine = listed.filter((i) => splitHiddenLine(i.body).key !== undefined);
  await fetchDetails(withLine.map((i) => i.number));
  const lines = new Map<string, number[]>();
  for (const { number } of withLine) {
    const issue = byNumber.get(number) as RestIssue;
    const { key } = splitHiddenLine(issue.body);
    const d = details.get(number);
    if (key === undefined || !d || !hiddenLineTrusted(d.author, d.lastEditor, ours)) continue;
    lines.set(key, [...(lines.get(key) ?? []), issue.number]);
  }
  const refused: RefusedMatch[] = [];
  const refusedIssues = new Set<number>();
  const keys = new Set(tickets.map((t) => t.key));
  // Of a link cut short: an issue whose ticket the person deleted since isn't
  // a new one.
  const deleted = new Map<string, number>();
  const isDeleted = async (key: string) =>
    !keys.has(key) && (await store.isDeleted({ project: project.slug, ticket: key }));
  for (const [key, { issue }] of Object.entries(record?.tickets ?? {})) {
    if (byNumber.has(issue) && (await isDeleted(key))) deleted.set(key, issue);
  }
  for (const [key, numbers] of lines) {
    const own =
      record?.link.exported?.includes(key) || numbers.some((n) => resumed.has(n)) === true;
    const n = numbers[0] as number;
    if (own && !deleted.has(key) && (await isDeleted(key))) deleted.set(key, n);
  }
  for (const n of deleted.values()) refusedIssues.add(n);
  for (const [key, numbers] of [...lines.entries()].sort(([a], [b]) => compareKeys(a, b))) {
    if (!keys.has(key)) continue;
    const linked = matched.get(key);
    const others = numbers.filter((n) => n !== linked);
    if (linked !== undefined && others.length > 0) {
      refused.push({
        ticket: key,
        issues: others,
        reason: `they carry ${key}'s hidden line, but ${key} is linked to #${linked}`,
      });
      for (const n of others) refusedIssues.add(n);
    } else if (linked === undefined && numbers.length > 1) {
      refused.push({ ticket: key, issues: numbers, reason: `they all carry ${key}'s hidden line` });
      for (const n of numbers) refusedIssues.add(n);
    } else if (linked === undefined && numbers.length === 1) {
      const n = numbers[0] as number;
      if (!matchedIssues.has(n)) {
        matched.set(key, n);
        matchedIssues.add(n);
      }
    }
  }

  // Every matched issue's relationships, to list what it has that its ticket lacks.
  await fetchDetails(matchedIssues);
  const resumedList = [...matchedIssues].filter((n) => resumed.has(n)).sort((a, b) => a - b);

  // The issues to import: open ones (or all), and closed ones their relationships reach.
  const free = (n: number) => byNumber.has(n) && !matchedIssues.has(n) && !refusedIssues.has(n);
  const imports = new Set<number>();
  if (settings.import !== "none") {
    for (const issue of listed) {
      if (free(issue.number) && (settings.import === "all" || issue.state === "open")) {
        imports.add(issue.number);
      }
    }
    let added = [...imports, ...resumedList];
    while (added.length > 0) {
      await fetchDetails(added);
      const next: number[] = [];
      for (const n of added) {
        const d = details.get(n);
        if (!d) continue;
        const related = [d.parent, ...d.subIssues, ...d.blockedBy]
          .filter((r) => r !== null && sameRepoName(r.repo, target.repo))
          .map((r) => (r as { number: number }).number);
        for (const r of related) {
          if (free(r) && !imports.has(r)) {
            imports.add(r);
            next.push(r);
          }
        }
      }
      added = next;
    }
  }
  const importList = [...imports].sort((a, b) => a - b);
  // The issues whose tickets are this link's: GitHub's relationships are theirs.
  const fromLink = [...importList, ...resumedList];
  const ofLink = new Set(fromLink);

  // What each issue gives its ticket, and the relationships (§14.3).
  const taken = new Map<number, TakenFields>();
  const fromOutside = new Set(fromLink.filter((n) => bodyFromOutside(details.get(n), ours)));
  for (const n of fromLink) {
    const d = details.get(n);
    taken.set(
      n,
      takenFields(
        snapshotFor(byNumber.get(n) as RestIssue, details.get(n), target),
        d ?? { labelActors: {}, issueTypeActor: null },
        ours,
      ),
    );
  }
  const nodes: RelationNode[] = fromLink.map((n) => {
    const d = details.get(n);
    const inSet = (r: { repo: string; number: number } | null | undefined) =>
      r != null &&
      sameRepoName(r.repo, target.repo) &&
      (imports.has(r.number) || matchedIssues.has(r.number));
    return {
      number: n,
      type: taken.get(n)?.type ?? null,
      parent: d?.parent && inSet(d.parent) ? d.parent.number : null,
      blockedBy: (d?.blockedBy ?? []).filter(inSet).map((r) => r.number),
    };
  });
  for (const [key, n] of matched) {
    if (ofLink.has(n)) continue;
    const ticket = tickets.find((t) => t.key === key) as Ticket;
    nodes.push({ number: n, type: ticket.type, parent: null, blockedBy: [] });
  }
  const relations = resolveRelations(nodes);

  const outside = new Map<number, string[]>();
  for (const n of fromLink) {
    const d = details.get(n);
    const urls = [d?.parent, ...(d?.blockedBy ?? []), ...(d?.subIssues ?? [])]
      .filter((r) => r != null && !sameRepoName(r.repo, target.repo))
      .map((r) => `https://github.com/${r?.repo}/issues/${r?.number}`);
    if (urls.length > 0) outside.set(n, urls);
  }

  // The values each imported issue leaves on GitHub (§14.5).
  const left: LeftValue[] = [];
  for (const n of importList) {
    const issue = byNumber.get(n) as RestIssue;
    const ticket = importedTicket(project, settings, issue, taken.get(n) as TakenFields, relations);
    const theirs = issueValues(snapshotFor(issue, details.get(n), target), target);
    const mine = issueValuesOf(ticket, project.workflow, target);
    for (const field of SYNCED_FIELDS) {
      if (!sameSide(field, theirs, mine)) left.push({ issue: n, field, github: theirs[field] });
    }
  }

  const exports = tickets
    .filter((t) => !matched.has(t.key) && linkedNumber(t, target.repo) === undefined)
    .filter((t) => exportable(t, project, settings.sync))
    .map((t) => t.key)
    .sort(compareKeys);

  return {
    issues: byNumber,
    details,
    matched,
    imports: importList,
    resumed: resumedList,
    exports,
    refused,
    deleted,
    missing: missing.sort((a, b) => compareKeys(a.ticket, b.ticket)),
    relations,
    taken,
    left,
    fromOutside,
    outside,
  };
}

/** The dry run's answer from a plan. */
export function wouldOf(plan: LinkPlan): LinkWould {
  return {
    import: plan.imports.length,
    export: plan.exports.length,
    match: plan.matched.size,
    refused: plan.refused,
    missing: plan.missing,
    left: plan.left,
    github_only: plan.relations.left.map((l) => ({
      issue: l.issue,
      relation: l.relation,
      other: l.other,
      reason: l.reason,
    })),
    outside: [...plan.outside.entries()].map(([issue, urls]) => ({ issue, urls })),
  };
}

/**
 * Whether a ticket has to be accepted before it becomes an issue (§14.5): one
 * a run discovered, while it is in its triage state, and one with an
 * outsider's text (its own issue is gone), which the App would post as its own.
 */
export function heldFromExport(ticket: Ticket, project: Project): boolean {
  return (
    awaitsAcceptance(ticket) ||
    (ticket.discovered_from != null && ticket.status === discoveryState(project.workflow))
  );
}

/**
 * Whether a ticket is exported (§14.5): not one held until it is accepted,
 * and not a closed one unless `export_closed`.
 */
export function exportable(ticket: Ticket, project: Project, sync: FullSyncConfig): boolean {
  if (heldFromExport(ticket, project)) return false;
  const category = categoryOf(project.workflow, ticket.status);
  if ((category === "done" || category === "cancelled") && !sync.export_closed) return false;
  return true;
}

/** The issue a ticket's `external` names in `repo`, if any. */
export function linkedNumber(ticket: Ticket, repo: string): number | undefined {
  const external = ticket.external as ExternalRef | null | undefined;
  if (external?.adapter !== "github" || !sameRepoName(external.repo, repo)) {
    return undefined;
  }
  return external.number;
}

export function sameRepoName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Keys in number order within a prefix. */
export function compareKeys(a: string, b: string): number {
  const [pa, na] = splitKey(a);
  const [pb, nb] = splitKey(b);
  return pa === pb ? na - nb : pa < pb ? -1 : 1;
}

function splitKey(key: string): [string, number] {
  const at = key.lastIndexOf("-");
  return [key.slice(0, at), Number(key.slice(at + 1))];
}

/** The state an issue's ticket starts in (§14.6). */
export function importState(
  project: Project,
  settings: Pick<LinkSettings, "into">,
  issue: RestIssue,
): string {
  if (issue.state === "open") return settings.into;
  const category = issue.state_reason === "not_planned" ? "cancelled" : "done";
  const state = project.workflow.states.find((s) => s.category === category);
  return state?.id ?? settings.into;
}

/** The fields of the ticket an imported issue makes, before it has a key or relationships. */
function importedTicket(
  project: Project,
  settings: LinkSettings,
  issue: RestIssue,
  taken: TakenFields,
  relations: ResolvedRelations,
): Pick<Ticket, "title" | "body" | "type" | "labels" | "priority" | "risk" | "status"> {
  return {
    title: taken.title,
    body: taken.body,
    type: relations.types.get(issue.number) ?? taken.type ?? "task",
    labels: taken.labels,
    priority: taken.priority,
    risk: taken.risk,
    status: importState(project, settings, issue),
  };
}

// ── The job ──────────────────────────────────────────────────────────────────

/** Runs a link to its end: the first import, then the first export (§14.6). */
export async function runLink(options: LinkJobOptions): Promise<SyncRecord> {
  const { store, project, issues, settings, target, now } = options;
  const slug = project.slug;
  const record = options.record;
  const check = () => {
    if (options.cancelled?.()) throw new LinkCancelled();
  };
  const plan = await planLink(
    store,
    project,
    issues,
    settings,
    target,
    new Set(record.link.imported ?? []),
    record,
  );
  check();
  const progress: LinkProgress = {
    imported: plan.resumed.length,
    exported: 0,
    total: plan.resumed.length + plan.imports.length + plan.exports.length,
  };
  options.progress?.({ ...progress });
  // An issue opened from now on is a new one (§14.5).
  record.link.newest ??= Math.max(0, ...plan.issues.keys());
  record.refused = plan.refused;
  record.missing = plan.missing;
  const keyOf = new Map<number, string>();
  for (const [key, n] of plan.matched) keyOf.set(n, key);
  const idOf = new Map<number, number>([...plan.issues.values()].map((i) => [i.number, i.id]));
  const nodeIdOf = new Map<number, string>(
    [...plan.issues.values()].map((i) => [i.number, i.node_id]),
  );

  // Matched tickets: their `external`, and a base as after a lost one (§14.5);
  // one this link imported before it was cut short keeps an imported one's,
  // and one it exported is finished as an export.
  const resumed = new Set(plan.resumed);
  const ownExports = new Set(record.link.exported ?? []);
  /** Tickets whose issues this link made: it sets their relationships. */
  const fresh = new Set<string>();
  for (const [key, n] of plan.matched) {
    check();
    let issue = plan.issues.get(n) as RestIssue;
    const external = externalOf(target.repo, issue);
    const ticket = await ifThere(() => setExternal(store, slug, key, external, now));
    if (!ticket) {
      record.tickets[key] ??= deletedBase(project, issue, now);
      continue;
    }
    // Its hidden line, if it lacks it (an import cut short before writing it).
    // The base stays with the issue as the plan read it: a change made since
    // is one the first pass finds (§14.5).
    let line: RestIssue | undefined;
    if (splitHiddenLine(issue.body).key !== key) {
      line = await writeLine(issues, issue, (body) => withHiddenLine(body, key));
    }
    if (resumed.has(n)) {
      record.tickets[key] ??= importedBase(project, target, plan, ticket, issue, now);
    } else if (ownExports.has(key)) {
      fresh.add(key);
      if (!record.tickets[key]) {
        // Cut short while it was made: its state and project field, then
        // a base of what the issue really has.
        issue = await settleIssue(issues, project, target, ticket, issue, plan.details.get(n));
        const base = matchedBase(project, settings, target, plan, ticket, issue, now);
        // What differs is a change of the board's since, not a conflict: the
        // first pass finishes it as an export cut short.
        base.left.push(...base.conflicts);
        base.conflicts = [];
        record.tickets[key] = base;
        record.exporting = [...new Set([...(record.exporting ?? []), key])];
      }
    } else {
      record.tickets[key] = matchedBase(project, settings, target, plan, ticket, issue, now);
    }
    const base = record.tickets[key];
    if (base) {
      unsettle(base, base.unsettled === "written" ? "written" : "line", line?.updated_at);
      base.sub_issues ??= subIssuesHere(plan.details.get(n), target);
    }
  }
  // Their tickets were deleted once their issues were this link's: the first
  // pass closes them (§14.5).
  for (const [key, n] of plan.deleted) {
    record.tickets[key] ??= deletedBase(project, plan.issues.get(n) as RestIssue, now);
  }
  await options.save(record);

  // The first import (§14.6), in number order.
  for (const n of plan.imports) {
    check();
    const issue = plan.issues.get(n) as RestIssue;
    const taken = plan.taken.get(n) as TakenFields;
    const fields = importedTicket(project, settings, issue, taken, plan.relations);
    const at = now().toISOString();
    const author = githubAuthor(plan.details.get(n)?.author ?? issue.user?.login ?? null);
    // Listed before the ticket is made, so a link that goes on knows the
    // ticket it finds with this `external` is one it made.
    if (!(record.link.imported ?? []).includes(n)) {
      record.link.imported = [...(record.link.imported ?? []), n];
      await options.save(record);
    }
    const ticket = await store.createTicket(
      slug,
      (key) =>
        TicketSchema.parse({
          key,
          type: fields.type,
          title: fields.title,
          status: fields.status,
          ...((fields.labels ?? []).length > 0 ? { labels: fields.labels } : {}),
          ...(fields.priority !== DEFAULT_PRIORITY ? { priority: fields.priority } : {}),
          ...(fields.risk ? { risk: fields.risk } : {}),
          external: externalOf(target.repo, issue),
          ...(plan.fromOutside.has(n) ? { from_outside: "waiting" } : {}),
          created: at,
          updated: at,
          body: fields.body,
        }),
      author,
    );
    keyOf.set(n, ticket.key);
    // Saved before the issue is written: a link cut short there still knows the
    // ticket as it was made, so an edit of it since is the board's change.
    const base = importedBase(project, target, plan, ticket, issue, now);
    unsettle(base, "line");
    base.sub_issues = subIssuesHere(plan.details.get(n), target);
    record.tickets[ticket.key] = base;
    await options.save(record);
    // The only change the import makes on GitHub: the issue's hidden line.
    const written = await writeLine(issues, issue, (body) => withHiddenLine(body, ticket.key));
    unsettle(base, "line", written.updated_at);
    await options.save(record);
    progress.imported++;
    options.progress?.({ ...progress });
  }

  // The relationships GitHub gave, once every issue is in (§14.6), those of
  // issues imported before the link was cut short included; then what each
  // imported ticket's base says of them: GitHub's own, unless the ticket
  // couldn't take one (left on GitHub).
  const fromLink = [...plan.resumed, ...plan.imports];
  const importedNumbers = new Map([...keyOf.entries()].map(([i, k]) => [k, i]));
  for (const n of fromLink) {
    const key = keyOf.get(n) as string;
    const parentIssue = plan.relations.parent.get(n);
    const parent = parentIssue !== undefined ? keyOf.get(parentIssue) : undefined;
    const depends = (plan.relations.dependsOn.get(n) ?? [])
      .map((b) => keyOf.get(b))
      .filter((k): k is string => k !== undefined);
    check();
    let ticket = store.ticket(slug, key);
    // What the person set since the ticket was made stays, besides these.
    const related = (current: Ticket): Ticket =>
      TicketSchema.parse({
        ...current,
        ...(parent !== undefined ? { parent: current.parent ?? parent } : {}),
        ...(depends.length > 0
          ? { depends_on: [...new Set([...(current.depends_on ?? []), ...depends])] }
          : {}),
        updated: now().toISOString(),
      });
    if (ticket && (parent !== undefined || depends.length > 0)) {
      const author = githubAuthor(plan.details.get(n)?.author ?? null);
      ticket = await ifThere(() => store.updateTicket(slug, key, related, author));
    }
    const base = record.tickets[key];
    if (ticket && base) {
      await relationshipBase({
        issues,
        target,
        // Only GitHub's: anything else is the board's change, for the first pass.
        ticket: { ...ticket, parent: parent ?? null, depends_on: depends },
        issue: n,
        details: plan.details.get(n),
        numberOf: importedNumbers,
        idOf,
        canWrite: () => false,
        base,
      });
    }
  }
  if (fromLink.length > 0) await options.save(record);

  // The first export (§14.6), in key order; `issues` spaces the writes.
  const created: string[] = [];
  for (const key of plan.exports) {
    check();
    const ticket = store.ticket(slug, key);
    if (!ticket || linkedNumber(ticket, target.repo) !== undefined) continue;
    if (!exportable(ticket, project, settings.sync)) continue;
    // Listed before the issue is made: see `imported`.
    if (!ownExports.has(key)) {
      ownExports.add(key);
      record.link.exported = [...ownExports];
      await options.save(record);
    }
    const exported = await exportTicket(
      issues,
      project,
      target,
      () => {
        const current = store.ticket(slug, key);
        return current && exportable(current, project, settings.sync) ? current : undefined;
      },
      now,
    );
    if (!exported) continue;
    const { issue, base } = exported;
    idOf.set(issue.number, issue.id);
    nodeIdOf.set(issue.number, issue.node_id);
    keyOf.set(issue.number, key);
    // Deleted meanwhile: the first pass closes the issue by its base (§14.5).
    await ifThere(() => setExternal(store, slug, key, externalOf(target.repo, issue), now));
    record.tickets[key] = base;
    await options.save(record);
    created.push(key);
    fresh.add(key);
    progress.exported++;
    options.progress?.({ ...progress });
  }

  // The relationships of the exported tickets, once their issues all exist,
  // and the base of every exported or matched ticket's relationships.
  // Imported tickets' relationships are GitHub's own, set above.
  const numberOf = new Map([...keyOf.entries()].map(([n, k]) => [k, n]));
  const imported = new Set(fromLink.map((n) => keyOf.get(n)));
  const made = new Set(created);
  for (const key of [...created, ...plan.matched.keys()]) {
    if (imported.has(key)) continue;
    check();
    const ticket = store.ticket(slug, key);
    const n = numberOf.get(key);
    const base = record.tickets[key];
    if (!ticket || n === undefined || !base) continue;
    await relationshipBase({
      issues,
      target,
      ticket,
      issue: n,
      // An issue made just now has none; one there before has what GitHub said.
      details: made.has(key) ? undefined : plan.details.get(n),
      numberOf,
      idOf,
      // The link writes only relationships of an issue it made: a matched
      // issue's hierarchy stays as it was (§14.6).
      canWrite: (other) => fresh.has(key) || fresh.has(other),
      current: () => store.ticket(slug, key),
      base,
    });
    await options.save(record);
  }

  record.link.done = true;
  await options.save(record);
  options.progress?.({ ...progress });
  return record;
}

/** The ticket isn't to be exported any more, or lost the relationship, by the time of its write. */
class NotExported extends Error {}

/**
 * Creates a ticket's issue (§14.3): its fields, then its state and project
 * field. `current` gives the ticket as it is when the request is sent, or
 * nothing when it isn't to be exported any more; then nothing is made. The
 * base is of what was sent, without relationships: they are still to be
 * written, and a change of the ticket made meanwhile is the next sync's.
 */
export async function exportTicket(
  issues: GitHubIssues,
  project: Project,
  target: LinkTarget,
  current: () => Ticket | undefined,
  now: () => Date,
): Promise<{ issue: RestIssue; base: TicketBase } | undefined> {
  let ticket: Ticket | undefined;
  let made: RestIssue;
  try {
    made = await issues.create(() => {
      ticket = current();
      if (!ticket) throw new NotExported();
      const values = issueValuesOf(ticket, project.workflow, target);
      const type = issueTypeOf(ticket.type, target.issueTypes);
      return {
        title: values.title,
        body: withHiddenLine(values.body, ticket.key),
        labels: [
          ...values.labels,
          ...(type === undefined ? values.type : []),
          ...values.priority,
          ...values.risk,
          ...values.status.filter((s) => s.startsWith("status:")),
        ],
        ...(type !== undefined ? { type } : {}),
      };
    });
  } catch (error) {
    if (error instanceof NotExported) return undefined;
    throw error;
  }
  const sent = ticket as unknown as Ticket;
  const issue = await settleIssue(issues, project, target, sent, made, undefined);
  const base = emptyBase(issue, sent, now);
  unsettle(base, "written");
  base.board.parent = null;
  base.board.depends_on = [];
  return { issue, base };
}

/**
 * An exported issue's state and project field, after it is made: closed if
 * its ticket is, and its project field set (§14.3). `details`, if given, is
 * told the field's new value. Answers the issue as this leaves it, without
 * what anyone else changed on it meanwhile.
 */
async function settleIssue(
  issues: GitHubIssues,
  project: Project,
  target: LinkTarget,
  ticket: Ticket,
  made: RestIssue,
  details: IssueDetails | undefined,
): Promise<RestIssue> {
  let issue = made;
  const state = issueStateOf(project.workflow, ticket.status);
  if (state !== "open" && issue.state === "open") {
    const close: IssueWrite = {
      state: "closed",
      state_reason: state === "closed:not_planned" ? "not_planned" : "completed",
    };
    const { updated_at } = await issues.change(issue.number, (fresh) =>
      fresh.state === "open" ? close : undefined,
    );
    issue = { ...made, ...(close as Partial<RestIssue>), updated_at };
  }
  if (target.status === "project" && target.project?.field) {
    const name = stateOptionName(project.workflow, ticket.status);
    const option = target.project.field.options.find(
      (o) => o.name.toLowerCase() === name.toLowerCase(),
    );
    if (option) {
      await issues.setProjectOption(target.project, issue.node_id, option.id);
      if (details) details.projectStatus[target.project.id] = option.name;
    }
  }
  return issue;
}

/** What a write of a ticket gives; `undefined` when the ticket was deleted meanwhile. */
export async function ifThere<T>(write: () => Promise<T>): Promise<T | undefined> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof DeletedTicketError || error instanceof UnknownTicketError)
      return undefined;
    throw error;
  }
}

/** Sets a ticket's `external`, as `system` (§5.2); a ticket that has it already is left. */
export async function setExternal(
  store: Store,
  slug: string,
  key: string,
  external: ExternalRef,
  now: () => Date,
): Promise<Ticket> {
  const current = store.ticket(slug, key);
  if (current && sameValue(current.external ?? null, external)) return current;
  return store.updateTicket(
    slug,
    key,
    (ticket) => TicketSchema.parse({ ...ticket, external, updated: now().toISOString() }),
    "system",
  );
}

export function externalOf(repo: string, issue: RestIssue): ExternalRef {
  return { adapter: "github", repo, number: issue.number, url: issue.html_url };
}

/** A GitHub login as an author (§5.6); `github:ghost` for a deleted account. */
export function githubAuthor(login: string | null): Author {
  return login && /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/.test(login)
    ? `github:${login}`
    : "github:ghost";
}

// ── Bases (§14.5) ────────────────────────────────────────────────────────────

export function boardBase(ticket: Ticket): BoardBase {
  return {
    title: ticket.title,
    body: mirroredBody(ticket.body),
    type: ticket.type as TicketType,
    labels: [...(ticket.labels ?? [])].sort(),
    priority: ticket.priority ?? DEFAULT_PRIORITY,
    risk: ticket.risk ?? null,
    status: ticket.status,
    parent: ticket.parent ?? null,
    depends_on: [...(ticket.depends_on ?? [])],
  };
}

export function emptyBase(
  issue: RestIssue,
  ticket: Ticket,
  now: () => Date,
  details?: IssueDetails,
): TicketBase {
  return {
    issue: issue.number,
    updated_at: issue.updated_at ?? null,
    synced_at: now().toISOString(),
    seen: seenOf(issue, details),
    board: boardBase(ticket),
    github: {},
    left: [],
    conflicts: [],
    github_only: [],
    outside: [],
  };
}

/** The base of a ticket deleted while the link was under way: all a pass needs to close its issue. */
function deletedBase(project: Project, issue: RestIssue, now: () => Date): TicketBase {
  const status = project.workflow.states[0]?.id as string;
  const base = emptyBase(
    issue,
    { title: issue.title, body: "", type: "task", status } as Ticket,
    now,
  );
  unsettle(base, "written");
  return base;
}

/** An imported ticket's base: the values the import didn't take are left on GitHub. */
function importedBase(
  project: Project,
  target: LinkTarget,
  plan: LinkPlan,
  ticket: Ticket,
  issue: RestIssue,
  now: () => Date,
): TicketBase {
  const base = emptyBase(issue, ticket, now, plan.details.get(issue.number));
  const theirs = issueValues(snapshotFor(issue, plan.details.get(issue.number), target), target);
  const mine = issueValuesOf(ticket, project.workflow, target);
  for (const field of SYNCED_FIELDS) {
    if (!sameSide(field, theirs, mine)) {
      (base.github as Record<string, unknown>)[field] = theirs[field];
      base.left.push(field);
    }
  }
  const n = issue.number;
  base.github_only = githubOnly(plan, n);
  base.outside = plan.outside.get(n) ?? [];
  if (plan.relations.workedOut.has(n)) base.worked_out = true;
  // Its relationships are set by `relationshipBase` once every issue is in.
  return base;
}

/** Whether both sides show a field alike; a body's end doesn't count (§14.3). */
function sameSide(field: SyncedField, a: IssueValues, b: IssueValues): boolean {
  return field === "body" ? sameField("body", a.body, b.body) : sameValue(a[field], b[field]);
}

/** An issue's sub-issues in the linked repository: those there when linking stay as they are. */
function subIssuesHere(details: IssueDetails | undefined, target: LinkTarget): number[] {
  return (details?.subIssues ?? [])
    .filter((r) => sameRepoName(r.repo, target.repo))
    .map((r) => r.number)
    .sort((a, b) => a - b);
}

function githubOnly(plan: LinkPlan, n: number): GitHubOnly[] {
  return plan.relations.left
    .filter((l) => l.issue === n)
    .map((l) => ({ relation: l.relation, issue: l.other, reason: l.reason }));
}

/**
 * A matched ticket's base, as after a lost base (§14.5): equal fields agree;
 * a field that differs is left on GitHub when the issue's value is one the
 * first import wouldn't take, and otherwise waits as a conflict.
 */
export function matchedBase(
  project: Project,
  settings: LinkSettings,
  target: LinkTarget,
  plan: Pick<LinkPlan, "details">,
  ticket: Ticket,
  issue: RestIssue,
  now: () => Date,
): TicketBase {
  const base = emptyBase(issue, ticket, now, plan.details.get(issue.number));
  const ours = oursMatcher(settings.sync.people, target.appSlug);
  const snapshot = snapshotFor(issue, plan.details.get(issue.number), target);
  const theirs = issueValues(snapshot, target);
  const mine = issueValuesOf(ticket, project.workflow, target);
  const d = plan.details.get(issue.number);
  const taken = takenFields(snapshot, d ?? { labelActors: {}, issueTypeActor: null }, ours);
  const wouldTake: IssueValues = issueValuesOf(
    { ...taken, type: taken.type ?? "task", status: importState(project, settings, issue) },
    project.workflow,
    target,
  );
  for (const field of SYNCED_FIELDS) {
    if (sameSide(field, theirs, mine)) continue;
    (base.github as Record<string, unknown>)[field] = theirs[field];
    if (sameSide(field, wouldTake, theirs)) base.conflicts.push(field);
    else base.left.push(field);
  }
  // Relationships (set by `relationshipBase`): those in other repositories are listed.
  if (d) {
    for (const r of [d.parent, ...d.blockedBy]) {
      if (r && !sameRepoName(r.repo, target.repo)) {
        base.outside.push(`https://github.com/${r.repo}/issues/${r.number}`);
      }
    }
  }
  return base;
}

/** What {@link relationshipBase} needs. */
interface RelationshipInput {
  issues: GitHubIssues;
  target: LinkTarget;
  ticket: Ticket;
  /** The ticket's issue. */
  issue: number;
  /** What GitHub said of the issue's relationships; none for an issue made just now. */
  details: IssueDetails | undefined;
  /** Each ticket's issue, for the tickets that have one. */
  numberOf: ReadonlyMap<string, number>;
  /** Each issue's id, for the REST relationship writes. */
  idOf: ReadonlyMap<number, number>;
  /** Whether the link may write the relationship to the ticket `other`. */
  canWrite: (other: string) => boolean;
  /** The ticket as it is now: a relationship it has no more isn't written. */
  current?: () => Ticket | undefined;
  /** The ticket's base, whose relationships are set. */
  base: TicketBase;
}

/**
 * Writes a ticket's relationships the link may write, then records in its
 * base only what GitHub has (§14.5). A parent or blocker the ticket has
 * and the issue lacks is written when the link may write it; otherwise it
 * is pending, if the other ticket has no issue, or left on GitHub, with
 * the issue's value as GitHub's side. One the issue has and the ticket
 * lacks is left on GitHub too.
 */
export async function relationshipBase(input: RelationshipInput): Promise<void> {
  const { issues, target, ticket, details, numberOf, idOf, canWrite, base } = input;
  const n = input.issue;
  const inRepo = (r: { repo: string } | null | undefined) =>
    r != null && sameRepoName(r.repo, target.repo);
  const left = base.left.filter((f) => f !== "parent" && f !== "depends_on");
  delete base.github.parent;
  delete base.github.depends_on;
  const pending: ("parent" | "depends_on")[] = [];
  // One GitHub refuses may be there already, or another one, since the plan
  // was read: the next pass reads the issue again and settles it (§14.5).
  const tryToWrite = async (
    write: (before: () => void) => Promise<void>,
    has: (ticket: Ticket) => boolean,
  ): Promise<boolean> => {
    unsettle(base, "written");
    try {
      await write(() => {
        const now = input.current ? input.current() : ticket;
        if (!now || !has(now)) throw new NotExported();
      });
      return true;
    } catch (error) {
      if (error instanceof NotExported) return false;
      if (error instanceof GitHubError && [404, 422].includes(error.status)) return false;
      throw error;
    }
  };

  // One the App put there for a link cut short: the ticket had it then, so
  // that it hasn't now is the board's change, for the first pass to write.
  const app = target.appSlug.toLowerCase();
  const ours = (actor: string | null | undefined, other: string | undefined): other is string =>
    other !== undefined &&
    canWrite(other) &&
    [app, `${app}[bot]`].includes(actor?.toLowerCase() ?? "");
  const keyOf = new Map([...numberOf].map(([key, number]) => [number, key]));

  // The parent: GitHub's in this repository, or another repository's.
  const theirs = details?.parent ?? null;
  const theirsHere = theirs && inRepo(theirs) ? theirs.number : null;
  const want = ticket.parent ?? null;
  const wanted = want !== null ? numberOf.get(want) : undefined;
  let parent: string | null = null;
  const sent = theirsHere !== null ? keyOf.get(theirsHere) : undefined;
  if (theirsHere !== null && ours(details?.history.parentAdded[theirsHere], sent)) {
    parent = sent;
  } else if (want === null) {
    if (theirsHere !== null) {
      base.github.parent = theirsHere;
      left.push("parent");
    }
  } else if (wanted !== undefined && theirsHere === wanted) {
    parent = want;
  } else if (wanted !== undefined && theirs === null && canWrite(want)) {
    const id = idOf.get(n) as number;
    const written = await tryToWrite(
      (before) => issues.addSubIssue(wanted, id, before),
      (t) => t.parent === want,
    );
    if (written) parent = want;
  } else if (wanted === undefined && theirs === null) {
    pending.push("parent");
  } else {
    base.github.parent = theirsHere;
    left.push("parent");
    parent = want;
  }

  // Blockers, as a set: each the ticket has with an issue, written if the
  // link may, and the issue's in-repository ones.
  const blockers = new Set((details?.blockedBy ?? []).filter(inRepo).map((r) => r.number));
  const wants = ticket.depends_on ?? [];
  const reachable = wants.filter((k) => numberOf.has(k));
  if (reachable.length < wants.length) pending.push("depends_on");
  const unwritten = new Set<string>();
  for (const key of reachable) {
    const b = numberOf.get(key) as number;
    if (!blockers.has(b) && canWrite(key)) {
      const id = idOf.get(b) as number;
      const done = await tryToWrite(
        (before) => issues.addBlockedBy(n, id, before),
        (t) => t.depends_on?.includes(key) === true,
      );
      if (done) blockers.add(b);
      else unwritten.add(key);
    }
  }
  const written = reachable.filter((k) => !unwritten.has(k));
  for (const b of blockers) {
    const key = keyOf.get(b);
    if (ours(details?.history.blockerAdded[b], key) && !written.includes(key)) written.push(key);
  }
  const mine = new Set(written.map((k) => numberOf.get(k) as number));
  if (mine.size !== blockers.size || [...blockers].some((b) => !mine.has(b))) {
    base.github.depends_on = [...blockers].sort((a, b) => a - b);
    left.push("depends_on");
  }

  base.board.parent = parent;
  base.board.depends_on = written;
  base.left = left;
  if (pending.length > 0) base.pending = pending;
  else delete base.pending;
}

/** What the sync reads of an issue, with its project field under `status = "project"`. */
export function snapshotFor(
  issue: RestIssue,
  details: IssueDetails | undefined,
  target: LinkTarget,
): IssueSnapshot {
  const snapshot = snapshotOf(issue);
  if (target.status !== "project" || !target.project) return snapshot;
  return { ...snapshot, status_field: details?.projectStatus[target.project.id] ?? null };
}
