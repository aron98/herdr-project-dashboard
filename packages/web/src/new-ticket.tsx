/**
 * New ticket (§3.4): the Ticket page's Details and Dependencies on an empty
 * ticket, with Create (`POST /v1/projects/:slug/tickets`). The engine's
 * problems show under the fields; the new ticket's page opens.
 */
import type { PermissionSetView } from "@herdr-board/core";
import { type Edits, pendingEdits, problemsAfterEdit } from "@herdr-board/core/ticket-dialog";
import {
  createProblems,
  EMPTY_TICKET,
  newTicketBody,
  newTicketPath,
  newTicketSets,
} from "@herdr-board/core/view-actions";
import { useEffect, useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";
import { FormBar, type FormMessage, useSaveKey } from "./form.tsx";
import { useLeaveGuard } from "./leave.tsx";
import { useResource } from "./resource.ts";
import { ticketPath } from "./routes.ts";
import { type FieldForm, formText, TextField, TicketFields } from "./ticket.tsx";

export function NewTicketPage({
  project,
  revision,
  navigate,
  onSessionEnded,
}: {
  project: string;
  revision: number;
  navigate: (href: string) => void;
  onSessionEnded: () => void;
}) {
  const [edits, setEdits] = useState<Edits>({});
  const [problems, setProblems] = useState<Map<string, string[]> | null>(null);
  const [message, setMessage] = useState<FormMessage>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const sets = useResource<{ sets: PermissionSetView[] }>(
    "/v1/permissions",
    revision,
    onSessionEnded,
  );
  const pending = pendingEdits(EMPTY_TICKET, edits);
  const dirty = Object.keys(pending).length > 0;
  const leaving = useLeaveGuard(dirty && created === null, () => false);
  // Once created there is nothing to ask about: the guard is off by now.
  useEffect(() => {
    if (created !== null) navigate(ticketPath(created));
  }, [created, navigate]);

  const form: FieldForm = {
    pending,
    problems,
    text: (field) => formText(EMPTY_TICKET, edits, field),
    edit: (field, text) => {
      setEdits((current) => ({ ...current, [field]: text }));
      setProblems((current) => problemsAfterEdit(current, field));
    },
  };
  const titled = form.text("title").trim() !== "";
  const create = async () => {
    if (busy || created !== null || !titled) return;
    const body = newTicketBody(edits);
    setBusy(true);
    setMessage(null);
    try {
      const answer = await post<{ ticket: { key: string } }>(newTicketPath(project), body);
      setCreated(answer.ticket.key);
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      const refused = createProblems(error, body);
      setProblems(refused.fields);
      setMessage({ text: refused.message, error: true });
    } finally {
      setBusy(false);
    }
  };
  useSaveKey(create);

  return (
    <div class="ticket-page" data-testid="new-ticket">
      <h1>New ticket</h1>
      <TicketFields form={form} sets={newTicketSets(sets.data?.sets)} startEditing>
        <TextField
          form={form}
          field="depends_on"
          placeholder="keys, separated by spaces or commas"
        />
      </TicketFields>
      <FormBar message={message} leaving={leaving} unsaved="creating this ticket">
        <button type="button" class="primary" disabled={busy || !titled} onClick={create}>
          {busy ? "Creating…" : "Create"}
        </button>
      </FormBar>
    </div>
  );
}
