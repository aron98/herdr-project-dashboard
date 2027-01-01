/**
 * Accepting a draft (§9.1): the checked tickets of a breakdown become real
 * tickets in a `todo` state, keeping their structure and dependencies, and
 * never with a dependency cycle. Pure functions; the engine assigns the keys
 * and writes the files.
 */

import { findCycle, findCycleThrough, type GraphTicket } from "../graph/index.ts";
import { TICKET_KEY_PATTERN, type TicketType } from "../model/common.ts";
import type { DraftPermission, DraftTicket } from "../model/draft.ts";
import type { PermissionRequester } from "../model/permissions.ts";
import { type Ticket, TicketSchema } from "../model/ticket.ts";

/** What is wrong with a draft, as a write's problems (§13.3). */
export interface DraftProblem {
  field?: string;
  message: string;
}

export type DraftResult<T> = { ok: true; value: T } | { ok: false; problems: DraftProblem[] };

/** A checked ticket of a draft, as Accept creates it, still named by refs. */
export interface AcceptedDraftTicket {
  ref: string;
  type: TicketType;
  title: string;
  body: string;
  labels?: string[] | undefined;
  priority?: number | undefined;
  /** The sets it asks for, asked by the run that drafted it (§7.12). */
  permissions?: DraftPermission[] | undefined;
  /** The ref of its nearest checked ancestor, or `null`. */
  parent: string | null;
  /** Refs of other checked tickets and keys of existing tickets, without repeats. */
  depends_on: string[];
}

/** Every ticket of a draft tree, parents before their children. */
export function draftTicketsInOrder(
  roots: readonly DraftTicket[],
): { ticket: DraftTicket; parent: DraftTicket | null }[] {
  const out: { ticket: DraftTicket; parent: DraftTicket | null }[] = [];
  const walk = (tickets: readonly DraftTicket[], parent: DraftTicket | null) => {
    for (const ticket of tickets) {
      out.push({ ticket, parent });
      walk(ticket.children ?? [], ticket);
    }
  };
  walk(roots, null);
  return out;
}

function isChecked(ticket: DraftTicket): boolean {
  return ticket.checked ?? true;
}

function isKey(dep: string): boolean {
  return TICKET_KEY_PATTERN.test(dep);
}

/**
 * The tickets Accept creates (§9.1): the checked ones, parents before their
 * children. A ticket whose parent is unchecked goes under its nearest
 * checked ancestor, which the type rule of §5.2 always allows (a task or bug
 * may sit under a story or an epic, a story under an epic). A dependency on
 * an unchecked ticket is replaced by that ticket's own dependencies, so the
 * order the planner gave still holds without it.
 */
export function acceptedDraftTickets(
  roots: readonly DraftTicket[],
): DraftResult<AcceptedDraftTicket[]> {
  const all = draftTicketsInOrder(roots);
  const byRef = new Map(all.map(({ ticket }) => [ticket.ref, ticket]));
  const parentOf = new Map(all.map(({ ticket, parent }) => [ticket.ref, parent]));

  /** The checked refs and keys `dep` stands for, through unchecked tickets. */
  const resolve = (dep: string, seen: Set<string>): string[] => {
    if (isKey(dep)) return [dep];
    const ticket = byRef.get(dep);
    if (!ticket || seen.has(dep)) return [];
    if (isChecked(ticket)) return [dep];
    seen.add(dep);
    return (ticket.depends_on ?? []).flatMap((d) => resolve(d, seen));
  };

  const accepted: AcceptedDraftTicket[] = [];
  for (const { ticket } of all) {
    if (!isChecked(ticket)) continue;
    let parent = parentOf.get(ticket.ref) ?? null;
    while (parent && !isChecked(parent)) parent = parentOf.get(parent.ref) ?? null;
    const deps = (ticket.depends_on ?? []).flatMap((d) => resolve(d, new Set([ticket.ref])));
    accepted.push({
      ref: ticket.ref,
      type: ticket.type,
      title: ticket.title,
      body: ticket.body,
      ...(ticket.labels !== undefined ? { labels: ticket.labels } : {}),
      ...(ticket.priority !== undefined ? { priority: ticket.priority } : {}),
      ...(ticket.permissions !== undefined && ticket.permissions.length > 0
        ? { permissions: ticket.permissions }
        : {}),
      parent: parent?.ref ?? null,
      depends_on: [...new Set(deps)].filter((d) => d !== ticket.ref),
    });
  }
  if (accepted.length === 0) {
    return { ok: false, problems: [{ field: "tickets", message: "no ticket is checked" }] };
  }
  return { ok: true, value: accepted };
}

/**
 * Checks a draft against its project (§9.1): every key it depends on names a
 * ticket of the project, and its dependencies, checked or not, have no
 * cycle. The planner hears of both when it submits.
 */
export function checkDraft(
  roots: readonly DraftTicket[],
  existing: Iterable<GraphTicket>,
): DraftProblem[] {
  const problems: DraftProblem[] = [];
  const keys = new Set([...existing].map((t) => t.key));
  const all = draftTicketsInOrder(roots).map(({ ticket }) => ticket);
  for (const ticket of all) {
    for (const dep of ticket.depends_on ?? []) {
      if (isKey(dep) && !keys.has(dep)) {
        problems.push({
          field: `${ticket.ref}.depends_on`,
          message: `no ticket ${dep} in the project`,
        });
      }
    }
  }
  // Refs and keys can't clash: refs are lower case, keys upper case.
  const cycle = findCycle(all.map((t) => ({ key: t.ref, depends_on: t.depends_on ?? [] })));
  if (cycle) {
    problems.push({
      field: `${cycle[0]}.depends_on`,
      message: `the dependencies have a cycle: ${cycle.join(" → ")}`,
    });
  }
  return problems;
}

export interface DraftTicketsOptions {
  /** The keys the new tickets get, one per accepted ticket, in order. */
  keys: readonly string[];
  /** The `todo` state they start in. */
  status: string;
  /** `created` and `updated`. */
  at: string;
  /** The project's tickets as they are now. */
  existing: Iterable<GraphTicket>;
  /** Who asked for the tickets' sets: the run that drafted them (§7.12). */
  askedBy: PermissionRequester;
}

/**
 * The accepted tickets as {@link Ticket}s with their keys: refs in `parent`
 * and `depends_on` become keys. Refused if a ticket is invalid (§5.2), a
 * dependency names no ticket of the project, or the new tickets would be
 * on a dependency cycle once they are in, whatever the existing tickets
 * already point at. A cycle among existing tickets only isn't refused.
 */
export function draftTickets(
  accepted: readonly AcceptedDraftTicket[],
  options: DraftTicketsOptions,
): DraftResult<Ticket[]> {
  if (options.keys.length !== accepted.length) {
    throw new Error(`${accepted.length} tickets need as many keys, not ${options.keys.length}`);
  }
  const keyOf = new Map(accepted.map((t, i) => [t.ref, options.keys[i] as string]));
  const existing = [...options.existing];
  const known = new Set([...existing.map((t) => t.key), ...keyOf.values()]);
  const problems: DraftProblem[] = [];
  const tickets: Ticket[] = [];
  for (const t of accepted) {
    const key = keyOf.get(t.ref) as string;
    const depends = t.depends_on.map((d) => keyOf.get(d) ?? d);
    for (const dep of depends) {
      if (!known.has(dep)) {
        problems.push({ field: `${t.ref}.depends_on`, message: `no ticket ${dep} in the project` });
      }
    }
    const candidate = {
      key,
      type: t.type,
      title: t.title,
      status: options.status,
      ...(t.parent !== null ? { parent: keyOf.get(t.parent) } : {}),
      ...(depends.length > 0 ? { depends_on: depends } : {}),
      ...(t.labels !== undefined && t.labels.length > 0 ? { labels: t.labels } : {}),
      ...(t.priority !== undefined ? { priority: t.priority } : {}),
      ...(t.permissions !== undefined && t.permissions.length > 0
        ? {
            permissions: t.permissions.map((p) => ({
              set: p.set,
              by: options.askedBy,
              reason: p.reason,
            })),
          }
        : {}),
      created: options.at,
      updated: options.at,
      body: t.body,
    };
    const parsed = TicketSchema.safeParse(candidate);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        problems.push({
          field: [t.ref, ...issue.path.map(String)].join("."),
          message: issue.message,
        });
      }
      continue;
    }
    tickets.push(parsed.data);
  }
  if (problems.length > 0) return { ok: false, problems };
  const fresh = new Set(keyOf.values());
  // Only a cycle through a new ticket is the draft's doing: one the project
  // already has (a hand edit, §5.6) doesn't refuse it.
  const cycle = findCycleThrough(
    [...existing.filter((e) => !fresh.has(e.key)), ...tickets],
    options.keys,
  );
  if (cycle) {
    return {
      ok: false,
      problems: [
        {
          field: "depends_on",
          message: `the dependencies would have a cycle: ${cycle.join(" → ")}`,
        },
      ],
    };
  }
  return { ok: true, value: tickets };
}

/**
 * The person's edited tickets with the sets the draft asked for (§9.1,
 * §7.12): an edit may drop a set a ticket asks for, but not add one or
 * change its reason, since the tickets' sets are recorded as asked by the
 * run. A set the stored ticket of that ref doesn't ask for, or one with
 * another reason, is a problem. The person asks for more on the ticket
 * once it exists.
 */
export function withDraftPermissions(
  stored: readonly DraftTicket[],
  edited: readonly DraftTicket[],
): DraftResult<DraftTicket[]> {
  const asked = new Map(
    draftTicketsInOrder(stored).map(({ ticket }) => [
      ticket.ref,
      new Map((ticket.permissions ?? []).map((p) => [p.set, p])),
    ]),
  );
  const problems: DraftProblem[] = [];
  const keep = (list: readonly DraftTicket[]): DraftTicket[] =>
    list.map((ticket) => {
      const { permissions, children, ...rest } = ticket;
      const before = asked.get(ticket.ref);
      const kept: DraftPermission[] = [];
      for (const p of permissions ?? []) {
        const entry = before?.get(p.set);
        if (entry && entry.reason === p.reason) kept.push(entry);
        else if (entry) {
          problems.push({
            field: `${ticket.ref}.permissions`,
            message: `the draft asks for ${p.set} because ${JSON.stringify(entry.reason)}: an edit may drop it but not reword its reason`,
          });
        } else {
          problems.push({
            field: `${ticket.ref}.permissions`,
            message: `the draft doesn't ask for ${p.set} here: ask for it on the ticket once it exists`,
          });
        }
      }
      return {
        ...rest,
        ...(kept.length > 0 ? { permissions: kept } : {}),
        ...(children !== undefined ? { children: keep(children) } : {}),
      };
    });
  const value = keep(edited);
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value };
}

/**
 * A new id for a chat's draft (§9.3): `<date>-chat-<first words of the
 * title>`, with `-2`, `-3`… when `taken`.
 */
export function newChatDraftId(title: string, at: Date, taken: (id: string) => boolean): string {
  const words = firstWords(title);
  return freeDraftId(`chat${words === "" ? "" : `-${words}`}`, at, taken);
}

/** The sets a draft's tickets ask for, each once (§9.1). */
export function draftPermissionSets(roots: readonly DraftTicket[]): string[] {
  return [
    ...new Set(
      draftTicketsInOrder(roots).flatMap(({ ticket }) =>
        (ticket.permissions ?? []).map((p) => p.set),
      ),
    ),
  ];
}

/**
 * A new draft's id (§5.1): the date and the first words of the prompt, such
 * as `2026-11-29-pulse-drawer`, with `-2`, `-3`… when `taken`.
 */
export function newDraftId(prompt: string, at: Date, taken: (id: string) => boolean): string {
  return freeDraftId(firstWords(prompt) || "plan", at, taken);
}

/** The first words of a text, as a file name takes them; empty when it has none. */
function firstWords(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w !== "")
    .slice(0, 4)
    .join("-")
    .slice(0, 40)
    .replace(/-+$/, "");
}

function freeDraftId(name: string, at: Date, taken: (id: string) => boolean): string {
  const base = `${at.toISOString().slice(0, 10)}-${name}`;
  if (!taken(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!taken(id)) return id;
  }
}
