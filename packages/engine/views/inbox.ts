/**
 * The inbox as the engine sees it (§11): the core's derivation over the
 * store's tickets, runs, reviews, drafts, notices and dismissals.
 */
import {
  awaitsAcceptance,
  deriveInbox,
  type ElevationView,
  type InboxFile,
  type InboxInput,
  type InboxItem,
  type InboxProject,
  type InboxUpdate,
  pruneInbox,
  requestableSets,
} from "@herdr-board/core";
import { restartable } from "../dispatch/standing.ts";
import type { Store } from "../store/store.ts";
import { openElevations, setsOfRestart, ticketElevation } from "./elevation.ts";
import { effectiveSettings, inboxWeightSettings } from "./settings.ts";

/** The core's inbox input for every loaded project. */
export function inboxInput(
  store: Store,
  now: Date,
  updates: readonly InboxUpdate[] = [],
): InboxInput {
  const runs = store.runs();
  const projects: InboxProject[] = store.projects().map((project) => {
    const settings = effectiveSettings(store, project);
    return {
      slug: project.slug,
      workflow: project.workflow,
      tickets: store.tickets(project.slug).map((t) => {
        const entered = store.enteredAt(project.slug, t.key);
        const sync = store.ticketSync?.(project.slug, t.key);
        if (entered === undefined && sync === undefined) return t;
        return {
          ...t,
          ...(entered !== undefined ? { entered_at: entered } : {}),
          ...(sync !== undefined ? { sync } : {}),
        };
      }),
      runs: runs.filter((r) => r.project === project.slug),
      reviews: store.reviews(project.slug),
      drafts: store.drafts(project.slug),
      elevations: openElevations(store, project, now),
      permissionSets: requestableSets(store.global),
      maxRounds: settings.maxRounds,
      dueWarning: settings.dueWarning,
    };
  });
  const { notices, dismissed } = store.inbox();
  return {
    projects,
    notices,
    dismissed,
    updates,
    weights: inboxWeightSettings(store),
    accountWaits: store.accounts?.waiting(),
    now,
  };
}

/** An inbox item with what a list needs to show it (§3.1 Level 1). */
export type InboxEntry = InboxItem & {
  /** The ticket's title; for a draft, its prompt's first line; a chat's title; otherwise `null`. */
  title: string | null;
  /** For an `elevation` item: the sets to sign off, with what each adds (§7.12). */
  elevation?: ElevationView;
  /** For an `agent_stopped` item: the sets a restart of its run grants again (§7.12). */
  restart_sets?: string[];
  /** When its ticket waits for the person's acceptance (§14.7): no run of it can be restarted. */
  awaits_acceptance?: true;
  /** For an `agent_stopped` item of a review or planning run: the person can restart it (§7.8). */
  restartable?: true;
  /** When its project is paused (§7.1): no run of it can be restarted, and none starts. */
  paused?: true;
};

/**
 * The open inbox items across projects, ranked (§11), with the engine's
 * open update items (§4.6) when given.
 */
export function inboxItems(
  store: Store,
  now: Date,
  updates: readonly InboxUpdate[] = [],
): InboxItem[] {
  return deriveInbox(inboxInput(store, now, updates));
}

/** {@link inboxItems} with titles and permission sets, for the API. */
export function inboxEntries(items: readonly InboxItem[], store: Store, now: Date): InboxEntry[] {
  return items.map((item) => ({
    ...item,
    title: titleOf(item, store),
    ...permissionFacts(item, store, now),
    ...acceptanceFact(item, store),
    ...restartFact(item, store),
    ...(item.project !== null && store.pauseOf(item.project) ? { paused: true as const } : {}),
  }));
}

function restartFact(item: InboxItem, store: Store): Pick<InboxEntry, "restartable"> {
  const run = item.kind === "agent_stopped" && item.run != null ? store.run(item.run) : undefined;
  return run !== undefined && restartable(store, run) ? { restartable: true } : {};
}

function acceptanceFact(item: InboxItem, store: Store): Pick<InboxEntry, "awaits_acceptance"> {
  if (item.project === null || item.ticket === null) return {};
  const ticket = store.ticket(item.project, item.ticket);
  return ticket !== undefined && awaitsAcceptance(ticket) ? { awaits_acceptance: true } : {};
}

function permissionFacts(
  item: InboxItem,
  store: Store,
  now: Date,
): Pick<InboxEntry, "elevation" | "restart_sets"> {
  if (item.kind !== "elevation" && item.kind !== "agent_stopped") return {};
  if (item.project === null) return {};
  const project = store.project(item.project);
  const ticket = item.ticket === null ? undefined : store.ticket(item.project, item.ticket);
  if (!project || !ticket) return {};
  if (item.kind === "elevation") return { elevation: ticketElevation(store, project, ticket, now) };
  const run = item.run == null ? undefined : store.run(item.run);
  const sets = run ? setsOfRestart(store, project, ticket, run) : [];
  return sets.length > 0 ? { restart_sets: sets } : {};
}

function titleOf(item: InboxItem, store: Store): string | null {
  if (item.project === null) return null;
  if (item.ticket !== null) return store.ticket(item.project, item.ticket)?.title ?? null;
  if (item.draft != null) {
    const draft = store.drafts(item.project).find((d) => d.id === item.draft);
    const line = draft?.prompt.split("\n").find((l) => l.trim() !== "");
    return line?.trim() ?? null;
  }
  if (item.chat != null) return store.chats.get(item.chat)?.record.title ?? null;
  return null;
}

/**
 * `runtime/inbox.json` without what no longer matters (§11): notices whose
 * cause is resolved, notices of deleted tickets (keys are never reused, so
 * they can't hold again), and dismissals of notices that are gone. A notice
 * whose ticket or project can't be loaded is kept. Runs in one turn of the
 * store's queue and writes the file only if something changed; returns what
 * it keeps. An invalid file is left alone.
 *
 * The engine calls it wherever it writes notices or dismissals, and at
 * start-up.
 */
export async function pruneStoredInbox(store: Store, now: Date): Promise<InboxFile> {
  if (!store.inboxReadable) return store.inbox();
  return store.updateInbox(async (current) => {
    const pruned = await prunedInbox(store, current, now);
    return pruned === current ? undefined : pruned;
  });
}

/**
 * `file` pruned as {@link pruneStoredInbox} does, for a caller already inside
 * {@link Store.updateInbox}, so a change and its pruning are one write (and
 * one change-feed entry). Returns `file` itself when nothing goes.
 */
export async function prunedInbox(store: Store, file: InboxFile, now: Date): Promise<InboxFile> {
  const input = inboxInput(store, now);
  const notices = [];
  for (const notice of file.notices ?? []) {
    if (!(await store.isDeleted(notice))) notices.push(notice);
  }
  const pruned = pruneInbox({ ...input, notices, dismissed: file.dismissed });
  const changed =
    pruned.dismissed.length !== file.dismissed.length ||
    (pruned.notices ?? []).length !== (file.notices ?? []).length;
  return changed ? pruned : file;
}
