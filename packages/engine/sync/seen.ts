/**
 * What of an issue's history the sync has read (§14.5), and what it finds
 * later that it hadn't: GitHub's times are whole seconds, so events and edits
 * of the last second read are told apart by their ids.
 */
import type { SeenMark, TicketBase } from "@herdr-board/core";
import type { IssueDetails, IssueEvent, Login, RestIssue } from "../forge/github/issues.ts";

/** Up to where an issue's timeline and its body's edits were read. */
export type Seen = NonNullable<TicketBase["seen"]>;

interface Entry {
  id: string;
  at: string;
}

/** The history an issue has as just read; nothing yet for one made just now. */
export function seenOf(
  issue: Pick<RestIssue, "created_at">,
  details: IssueDetails | undefined,
): Seen {
  const mark = (entries: readonly Entry[]): SeenMark => {
    const dated = entries.filter((e) => e.at !== "");
    if (dated.length === 0) return { at: issue.created_at, ids: [] };
    const at = dated.reduce((a, b) => (Date.parse(b.at) >= Date.parse(a.at) ? b : a)).at;
    const last = dated.filter((e) => Date.parse(e.at) === Date.parse(at));
    return { at, ids: last.map((e) => e.id) };
  };
  return { events: mark(details?.history.events ?? []), edits: mark(details?.history.edits ?? []) };
}

/** Where a base without marks starts: anything in that second counts as new. */
export function seenIn(base: TicketBase): Seen {
  const mark = { at: base.updated_at ?? base.synced_at, ids: [] };
  return base.seen ?? { events: mark, edits: mark };
}

/** The entries that came after a mark. */
export function since<T extends Entry>(mark: SeenMark, entries: readonly T[]): T[] {
  const seen = Date.parse(mark.at);
  return entries.filter((e) => {
    const at = Date.parse(e.at);
    return at > seen || (at === seen && !mark.ids.includes(e.id));
  });
}

/** A value someone gave a field just before the board wrote its own over it. */
export interface Overwritten {
  field: string;
  login: Login;
  /** The value, where GitHub's timeline keeps it. */
  value?: string;
}

/**
 * What the board wrote over without having read it (§14.5): GitHub has no
 * conditional update of an issue, so an edit made between the last read and
 * the write that followed at once is only found afterwards, in its history.
 */
export function overwritten(input: {
  seen: Seen;
  details: IssueDetails;
  /** What the board had written when the issue was read before. */
  wrote: TicketBase["unsettled"];
  isApp: (login: Login) => boolean;
  /** The issue's fields now. */
  now: { title: string; state: string; type: string | null };
  /** The body isn't what the board left. */
  bodyChanged: boolean;
  /** The project and its field's option now, when its `Status` field shows the states. */
  project?: { id: string; option: string | null } | undefined;
}): Overwritten[] {
  const { seen, wrote, isApp, now } = input;
  const { history } = input.details;
  const found: Overwritten[] = [];
  const values = (field: string, changes: readonly IssueEvent[], current: string | null) => {
    const unread = since(seen.events, changes);
    unread.forEach((change, i) => {
      if (isApp(change.actor)) return;
      const next = unread[i + 1];
      const lost = next
        ? isApp(next.actor) && next.value !== change.value
        : // A write that made no event of its own: only the value tells.
          wrote === "written" && current !== change.value;
      if (lost) found.push({ field, login: change.actor, value: change.value ?? "none" });
    });
  };
  values("title", history.renames, now.title);
  values("state", history.states, now.state);
  values("type", history.types, now.type);
  if (input.project) {
    const { id, option } = input.project;
    values("project field", history.statusField[id] ?? [], option);
  }
  // The hidden line is written onto the body as read right before, so an
  // edit before it is lost only when the body doesn't show it.
  if (wrote !== "line" || !input.bodyChanged) {
    const edits = since(seen.edits, history.edits);
    for (const [i, edit] of edits.entries()) {
      const next = edits[i + 1];
      if (!isApp(edit.editor) && next && isApp(next.editor)) {
        found.push({ field: "body", login: edit.editor });
      }
    }
  }
  return found;
}
