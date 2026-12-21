/**
 * Linking a project to a GitHub repository's issues (§14.1, §14.6): the
 * plan (which issues are imported, which tickets exported, which match),
 * then the first import, which changes nothing on GitHub but each imported
 * issue's hidden line, and the first export, which makes an issue for each
 * ticket that has none and then sets their relationships.
 *
 * Every step is safe to run again: a ticket made from an issue gets its
 * `external` at once and the record lists its issue as imported, and an
 * exported issue carries the App's hidden line, so a link cut short (an
 * error, a restart) matches what it already did, and still gives the
 * tickets it imported their relationships.
 */
import {
  type BoardBase,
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
  mirroredBody,
  oursMatcher,
  type Project,
  type RefusedMatch,
  type RelationNode,
  type ResolvedRelations,
  resolveRelations,
  SYNCED_FIELDS,
  type SyncConfig,
  type SyncImport,
  type SyncRecord,
  type SyncTarget,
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
import type { IssueDetails, OrgProject, RestIssue } from "../forge/github/issues.ts";
import { type GitHubIssues, snapshotOf } from "../forge/github/issues.ts";
import type { Author } from "../store/commits.ts";
import type { Store } from "../store/store.ts";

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
  relations: ResolvedRelations;
  /** What each imported issue gives its ticket. */
  taken: Map<number, TakenFields>;
  left: LeftValue[];
  outside: Map<number, string[]>;
}

/** The dry run's answer (§13.3). */
export interface LinkWould {
  import: number;
  export: number;
  match: number;
  refused: RefusedMatch[];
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
  appSlug: string | undefined;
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
  /** How long to wait between writes that create content (§14.6); 1 s by default. */
  createIntervalMs?: number;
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
): Promise<LinkPlan> {
  const ours = oursMatcher(settings.sync.people, target.appSlug);
  const listed = await issues.list("all");
  const byNumber = new Map(listed.map((i) => [i.number, i]));
  const tickets = store.tickets(project.slug);
  const details = new Map<number, IssueDetails>();
  const fetchDetails = async (numbers: Iterable<number>) => {
    const missing = [...new Set(numbers)].filter((n) => byNumber.has(n) && !details.has(n));
    for (const [n, d] of await issues.details(missing, target.project?.field?.name)) {
      details.set(n, d);
    }
  };

  // Matching: `external`, then trusted hidden lines (§14.3).
  const matched = new Map<string, number>();
  const matchedIssues = new Set<number>();
  for (const ticket of tickets) {
    const number = linkedNumber(ticket, target.repo);
    if (number !== undefined && byNumber.has(number) && !matchedIssues.has(number)) {
      matched.set(ticket.key, number);
      matchedIssues.add(number);
    }
  }
  const withLine = listed.filter((i) => splitHiddenLine(i.body).key !== undefined);
  await fetchDetails(withLine.map((i) => i.number));
  const lines = new Map<string, number[]>();
  for (const issue of withLine) {
    const key = splitHiddenLine(issue.body).key as string;
    const d = details.get(issue.number);
    if (!d || !hiddenLineTrusted(d.author, d.lastEditor, ours)) continue;
    lines.set(key, [...(lines.get(key) ?? []), issue.number]);
  }
  const refused: RefusedMatch[] = [];
  const refusedIssues = new Set<number>();
  const keys = new Set(tickets.map((t) => t.key));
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
      if (!sameValue(theirs[field], mine[field]))
        left.push({ issue: n, field, github: theirs[field] });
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
    relations,
    taken,
    left,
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
 * Whether a ticket is exported (§14.5): not a discovered ticket still in its
 * triage state, and not a closed one unless `export_closed`.
 */
export function exportable(ticket: Ticket, project: Project, sync: FullSyncConfig): boolean {
  if (ticket.discovered_from != null && ticket.status === discoveryState(project.workflow)) {
    return false;
  }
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

function sameRepoName(a: string, b: string): boolean {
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
function importState(project: Project, settings: LinkSettings, issue: RestIssue): string {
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
  );
  check();
  const progress: LinkProgress = {
    imported: plan.resumed.length,
    exported: 0,
    total: plan.resumed.length + plan.imports.length + plan.exports.length,
  };
  options.progress?.({ ...progress });
  record.refused = plan.refused;
  const keyOf = new Map<number, string>();
  for (const [key, n] of plan.matched) keyOf.set(n, key);
  const idOf = new Map<number, number>([...plan.issues.values()].map((i) => [i.number, i.id]));
  const nodeIdOf = new Map<number, string>(
    [...plan.issues.values()].map((i) => [i.number, i.node_id]),
  );

  // Matched tickets: their `external`, and a base as after a lost one (§14.5);
  // one this link imported before it was cut short keeps an imported one's.
  const resumed = new Set(plan.resumed);
  for (const [key, n] of plan.matched) {
    check();
    let issue = plan.issues.get(n) as RestIssue;
    const ticket = await setExternal(store, slug, key, externalOf(target.repo, issue), now);
    // Its hidden line, if it lacks it (an import cut short before writing it).
    if (splitHiddenLine(issue.body).key !== key) {
      issue = await issues.update(n, { body: withHiddenLine(issue.body ?? "", key) });
    }
    record.tickets[key] = resumed.has(n)
      ? (record.tickets[key] ?? importedBase(project, target, plan, ticket, issue, now))
      : matchedBase(project, settings, target, plan, ticket, issue, keyOf, now);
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
          created: at,
          updated: at,
          body: fields.body,
        }),
      author,
    );
    keyOf.set(n, ticket.key);
    // Recorded before anything else, so a link that goes on still gives it its relationships.
    record.link.imported = [...(record.link.imported ?? []), n];
    await options.save(record);
    // The only change the import makes on GitHub: the issue's hidden line.
    const written = await issues.update(n, { body: withHiddenLine(issue.body ?? "", ticket.key) });
    record.tickets[ticket.key] = importedBase(project, target, plan, ticket, written, now);
    await options.save(record);
    progress.imported++;
    options.progress?.({ ...progress });
  }

  // The relationships GitHub gave, once every issue is in (§14.6), those of
  // issues imported before the link was cut short included.
  const fromLink = [...plan.resumed, ...plan.imports];
  for (const n of fromLink) {
    const key = keyOf.get(n) as string;
    const parentIssue = plan.relations.parent.get(n);
    const parent = parentIssue !== undefined ? keyOf.get(parentIssue) : undefined;
    const depends = (plan.relations.dependsOn.get(n) ?? [])
      .map((b) => keyOf.get(b))
      .filter((k): k is string => k !== undefined);
    if (parent === undefined && depends.length === 0) continue;
    check();
    const updated = await store.updateTicket(
      slug,
      key,
      (current) =>
        TicketSchema.parse({
          ...current,
          ...(parent !== undefined ? { parent } : {}),
          ...(depends.length > 0 ? { depends_on: depends } : {}),
          updated: now().toISOString(),
        }),
      githubAuthor(plan.details.get(n)?.author ?? null),
    );
    const base = record.tickets[key];
    if (base) {
      base.board.parent = updated.parent ?? null;
      base.board.depends_on = [...(updated.depends_on ?? [])];
    }
  }
  if (fromLink.length > 0) await options.save(record);

  // The first export (§14.6), in key order, creates at least a second apart.
  const created: string[] = [];
  for (const key of plan.exports) {
    check();
    const ticket = store.ticket(slug, key);
    if (!ticket || linkedNumber(ticket, target.repo) !== undefined) continue;
    if (!exportable(ticket, project, settings.sync)) continue;
    if (created.length > 0) await sleep(options.createIntervalMs ?? 1000);
    const issue = await exportTicket(issues, project, target, ticket);
    idOf.set(issue.number, issue.id);
    nodeIdOf.set(issue.number, issue.node_id);
    keyOf.set(issue.number, key);
    const linked = await setExternal(store, slug, key, externalOf(target.repo, issue), now);
    // Everything the issue has is the ticket's: the two sides agree.
    record.tickets[key] = emptyBase(issue, linked, now);
    await options.save(record);
    created.push(key);
    progress.exported++;
    options.progress?.({ ...progress });
  }

  // The relationships of the exported tickets, once their issues all exist:
  // theirs, and a matched ticket's to one of them, which GitHub can't have had.
  // Imported tickets' relationships are GitHub's own. One to a ticket that
  // has no issue yet goes once it has one.
  const numberOf = new Map([...keyOf.entries()].map(([n, k]) => [k, n]));
  const fresh = new Set(created);
  for (const key of [...created, ...plan.matched.keys()]) {
    check();
    const ticket = store.ticket(slug, key);
    const n = numberOf.get(key);
    if (!ticket || n === undefined) continue;
    const isNew = (other: string) => fresh.has(key) || fresh.has(other);
    const parentNumber =
      ticket.parent && isNew(ticket.parent) ? numberOf.get(ticket.parent) : undefined;
    if (parentNumber !== undefined) {
      await issues.addSubIssue(parentNumber, idOf.get(n) as number);
    }
    const blockers = (ticket.depends_on ?? [])
      .filter(isNew)
      .map((d) => numberOf.get(d))
      .filter((b): b is number => b !== undefined);
    for (const b of blockers) await issues.addBlockedBy(n, idOf.get(b) as number);
  }

  record.link.done = true;
  await options.save(record);
  options.progress?.({ ...progress });
  return record;
}

/** Creates a ticket's issue (§14.3): its fields, then its state and project field. */
async function exportTicket(
  issues: GitHubIssues,
  project: Project,
  target: LinkTarget,
  ticket: Ticket,
): Promise<RestIssue> {
  const values = issueValuesOf(ticket, project.workflow, target);
  const type = issueTypeOf(ticket.type, target.issueTypes);
  const labels = [
    ...values.labels,
    ...(type === undefined ? values.type : []),
    ...values.priority,
    ...values.risk,
    ...values.status.filter((s) => s.startsWith("status:")),
  ];
  let issue = await issues.create({
    title: values.title,
    body: withHiddenLine(values.body, ticket.key),
    labels,
    ...(type !== undefined ? { type } : {}),
  });
  const state = issueStateOf(project.workflow, ticket.status);
  if (state !== "open") {
    issue = await issues.update(issue.number, {
      state: "closed",
      state_reason: state === "closed:not_planned" ? "not_planned" : "completed",
    });
  }
  if (target.status === "project" && target.project?.field) {
    const name = stateOptionName(project.workflow, ticket.status);
    const option = target.project.field.options.find(
      (o) => o.name.toLowerCase() === name.toLowerCase(),
    );
    if (option) await issues.setProjectOption(target.project, issue.node_id, option.id);
  }
  return issue;
}

/** Sets a ticket's `external`, as `system` (§5.2); a ticket that has it already is left. */
async function setExternal(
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

function externalOf(repo: string, issue: RestIssue): ExternalRef {
  return { adapter: "github", repo, number: issue.number, url: issue.html_url };
}

/** A GitHub login as an author (§5.6); `github:ghost` for a deleted account. */
export function githubAuthor(login: string | null): Author {
  return login && /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/.test(login)
    ? `github:${login}`
    : "github:ghost";
}

// ── Bases (§14.5) ────────────────────────────────────────────────────────────

function boardBase(ticket: Ticket): BoardBase {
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

function emptyBase(issue: RestIssue, ticket: Ticket, now: () => Date): TicketBase {
  return {
    issue: issue.number,
    updated_at: issue.updated_at ?? null,
    synced_at: now().toISOString(),
    board: boardBase(ticket),
    github: {},
    left: [],
    conflicts: [],
    github_only: [],
    outside: [],
  };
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
  const base = emptyBase(issue, ticket, now);
  const theirs = issueValues(snapshotFor(issue, plan.details.get(issue.number), target), target);
  const mine = issueValuesOf(ticket, project.workflow, target);
  for (const field of SYNCED_FIELDS) {
    if (!sameValue(theirs[field], mine[field])) {
      (base.github as Record<string, unknown>)[field] = theirs[field];
      base.left.push(field);
    }
  }
  const n = issue.number;
  base.github_only = githubOnly(plan, n);
  base.outside = plan.outside.get(n) ?? [];
  if (plan.relations.workedOut.has(n)) base.worked_out = true;
  const d = plan.details.get(n);
  const parentLeft = plan.relations.left.find((l) => l.relation === "parent" && l.issue === n);
  if (parentLeft) {
    base.github.parent = parentLeft.other;
    base.left.push("parent");
  }
  const blockersLeft = plan.relations.left
    .filter((l) => l.relation === "blocked_by" && l.issue === n)
    .map((l) => l.other);
  if (blockersLeft.length > 0) {
    base.github.depends_on = (d?.blockedBy ?? [])
      .filter((r) => sameRepoName(r.repo, target.repo))
      .map((r) => r.number);
    base.left.push("depends_on");
  }
  return base;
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
function matchedBase(
  project: Project,
  settings: LinkSettings,
  target: LinkTarget,
  plan: LinkPlan,
  ticket: Ticket,
  issue: RestIssue,
  keyOf: Map<number, string>,
  now: () => Date,
): TicketBase {
  const base = emptyBase(issue, ticket, now);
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
    if (sameValue(theirs[field], mine[field])) continue;
    (base.github as Record<string, unknown>)[field] = theirs[field];
    if (sameValue(wouldTake[field], theirs[field])) base.conflicts.push(field);
    else base.left.push(field);
  }
  // Relationships: what GitHub has that the ticket doesn't is left alone on GitHub.
  if (d) {
    const inRepo = d.parent !== null && sameRepoName(d.parent.repo, target.repo);
    const parentKey = inRepo && d.parent ? keyOf.get(d.parent.number) : undefined;
    if (d.parent && (parentKey ?? null) !== (ticket.parent ?? null)) {
      if (sameRepoName(d.parent.repo, target.repo)) {
        base.github.parent = d.parent.number;
        base.left.push("parent");
      } else base.outside.push(`https://github.com/${d.parent.repo}/issues/${d.parent.number}`);
    }
    const blockers = d.blockedBy.filter((r) => sameRepoName(r.repo, target.repo));
    const has = new Set(ticket.depends_on ?? []);
    if (blockers.some((r) => !has.has(keyOf.get(r.number) ?? ""))) {
      base.github.depends_on = blockers.map((r) => r.number);
      base.left.push("depends_on");
    }
    for (const r of d.blockedBy) {
      if (!sameRepoName(r.repo, target.repo)) {
        base.outside.push(`https://github.com/${r.repo}/issues/${r.number}`);
      }
    }
  }
  return base;
}

/** What the sync reads of an issue, with its project field under `status = "project"`. */
function snapshotFor(
  issue: RestIssue,
  details: IssueDetails | undefined,
  target: LinkTarget,
): IssueSnapshot {
  const snapshot = snapshotOf(issue);
  if (target.status !== "project" || !target.project) return snapshot;
  return { ...snapshot, status_field: details?.projectStatus[target.project.id] ?? null };
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}
