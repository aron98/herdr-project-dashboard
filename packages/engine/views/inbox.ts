/**
 * The inbox as the engine sees it (§11): the core's derivation over the
 * store's tickets, runs, reviews, drafts, notices and dismissals.
 */
import {
  deriveInbox,
  type InboxFile,
  type InboxInput,
  type InboxItem,
  type InboxProject,
  type InboxUpdate,
  pruneInbox,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";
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
  /** The ticket's title; for a draft, its prompt's first line; otherwise `null`. */
  title: string | null;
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

/** {@link inboxItems} with titles, for the API. */
export function inboxEntries(items: readonly InboxItem[], store: Store): InboxEntry[] {
  return items.map((item) => ({ ...item, title: titleOf(item, store) }));
}

function titleOf(item: InboxItem, store: Store): string | null {
  if (item.project === null) return null;
  if (item.ticket !== null) return store.ticket(item.project, item.ticket)?.title ?? null;
  if (item.draft != null) {
    const draft = store.drafts(item.project).find((d) => d.id === item.draft);
    const line = draft?.prompt.split("\n").find((l) => l.trim() !== "");
    return line?.trim() ?? null;
  }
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
