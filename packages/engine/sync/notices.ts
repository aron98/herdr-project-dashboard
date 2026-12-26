/** The issue sync's inbox notices (§11, §14.5, §14.6). */
import type { InboxNotice } from "@herdr-board/core";
import type { Store } from "../store/store.ts";

export type SyncNoticeKind = "sync_failed" | "sync_refused" | "sync_unlinked";

/** Raises a notice, in place of the project's or ticket's earlier one of its kind. */
export async function raiseSyncNotice(
  store: Store,
  kind: SyncNoticeKind,
  project: string,
  ticket: string | null,
  reason: string,
  now: Date,
): Promise<void> {
  const notice: InboxNotice = { kind, project, ticket, reason, since: now.toISOString() };
  const same = (n: InboxNotice) => n.kind === kind && n.project === project && n.ticket === ticket;
  await change(store, (notices) =>
    // The same failure again is no news; the same refusal is a new one.
    kind === "sync_failed" && notices.some((n) => same(n) && n.reason === reason)
      ? undefined
      : [...notices.filter((n) => !same(n)), notice],
  );
}

/** Drops a project's `sync_failed` notice: its sync works again, or it is unlinked. */
export async function dropSyncFailed(store: Store, project: string): Promise<void> {
  const is = (n: InboxNotice) => n.kind === "sync_failed" && n.project === project;
  if (!(store.inbox().notices ?? []).some(is)) return;
  await change(store, (notices) => notices.filter((n) => !is(n)));
}

async function change(
  store: Store,
  next: (notices: InboxNotice[]) => InboxNotice[] | undefined,
): Promise<void> {
  if (!store.inboxReadable) return; // The store reports the file.
  try {
    await store.updateInbox((inbox) => {
      const notices = next(inbox.notices ?? []);
      return notices === undefined ? undefined : { ...inbox, notices };
    });
  } catch {
    // An invalid runtime/inbox.json: the store reports it.
  }
}
