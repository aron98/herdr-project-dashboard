/**
 * New ticket (§3.1): the ticket dialog's form on an empty ticket, and what
 * Create sends (`POST /v1/projects/:slug/tickets`). The engine chooses the
 * state: the first `todo` state that doesn't `notify` (§13.3).
 */
import type { Ticket } from "../model/ticket.ts";
import type { PermissionSetView } from "../permissions/index.ts";
import type { TicketPermissionsView } from "../permissions/views.ts";
import {
  buildPatch,
  type Edits,
  FIELD_NAMES,
  type SaveProblems,
  saveProblems,
} from "../ticket-dialog/ticket.ts";
import { codeOf, messageOf } from "./refusal.ts";

export function newTicketPath(project: string): string {
  return `/v1/projects/${encodeURIComponent(project)}/tickets`;
}

/** The empty ticket the form starts from. */
export const EMPTY_TICKET = Object.freeze({
  key: "",
  type: "task",
  title: "",
  status: "",
  body: "",
  created: "",
  updated: "",
}) as Ticket;

/** What Create sends: the type and title always, and each field filled in. */
export function newTicketBody(edits: Edits): Record<string, unknown> {
  const { permissions_add, ...fields } = buildPatch(EMPTY_TICKET, edits);
  return {
    type: EMPTY_TICKET.type,
    title: "",
    ...fields,
    ...(permissions_add !== undefined && { permissions: permissions_add }),
  };
}

/** Why Create failed, by field. */
export function createProblems(error: unknown, sent: Record<string, unknown>): SaveProblems {
  if (codeOf(error) === "unknown_permission_set") {
    const label = FIELD_NAMES.permissions;
    return {
      message: `Not created: ${label} has a problem`,
      fields: new Map([["permissions", [messageOf(error)]]]),
      other: false,
    };
  }
  const problems = saveProblems(error, sent);
  return { ...problems, message: problems.message.replace(/^Not saved/, "Not created") };
}

/** The sets a ticket can ask for (§7.12): every one but those each run gets by itself. */
export function setsToAskFor(
  sets: readonly Pick<PermissionSetView, "name" | "description">[] | undefined,
): { name: string; description: string }[] {
  return (sets ?? [])
    .filter((set) => set.name !== "default" && set.name !== "readonly")
    .map(({ name, description }) => ({ name, description }));
}

/** The Details tab's permission sets on a new ticket, which asks for none yet. */
export function newTicketSets(
  sets: readonly Pick<PermissionSetView, "name" | "description">[] | undefined,
): TicketPermissionsView {
  return { requests: [], available: setsToAskFor(sets), marks: [], refusal: null };
}
