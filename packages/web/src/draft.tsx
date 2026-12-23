/**
 * The Draft page (§3.4, §9.1): a planning run's breakdown as a checkbox
 * tree, parents above their children, each line with its type, title and
 * what it depends on. Clicking a line opens its title, dependencies and
 * markdown body for editing under it. A parent's box doesn't change its
 * children's; Check all and Uncheck all set every box, and Revert goes back
 * to the stored draft. The permission sets a ticket asks for (§7.12) show
 * under its line, each with Drop: Accept grants none. Accept (or ⌘Enter /
 * Ctrl+Enter) creates the checked tickets, sending the edited tree when anything changed; the engine's
 * problems show on the tickets they concern. Discard asks on the page
 * first. A draft accepted or discarded elsewhere reads as gone.
 *
 * The tree's rules are the draft view's (`packages/core/ticket-dialog`,
 * which the ticket mod gets too), imported rather than copied.
 */
import type { PermissionSetView } from "@herdr-board/core";
import {
  acceptBody,
  acceptedText,
  acceptPath,
  checkedCount,
  type Draft,
  type DraftField,
  type DraftTicket,
  dependencyNames,
  draftPath as draftApiPath,
  draftEdited,
  draftFieldText,
  draftProblems,
  draftRows,
  draftSets,
  dropDraftSet,
  setAllChecked,
  setDraftField,
  toggleChecked,
} from "@herdr-board/core/ticket-dialog";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { send } from "./api.ts";
import { useCrumbFacts } from "./breadcrumb.tsx";
import { SetDetails, SetState } from "./elevation.tsx";
import { LeaveConfirm, useLeaveGuard } from "./leave.tsx";
import { Markdown } from "./markdown-view.tsx";
import { useResource } from "./resource.ts";
import { boardPath, homePath, parseRoute, ticketPath } from "./routes.ts";
import "./ticket.css";

export interface DraftPageProps {
  id: string;
  revision: number;
  onSessionEnded: () => void;
}

type Outcome = { kind: "accepted"; text: string; keys: string[] } | { kind: "discarded" } | null;

export function DraftPage({ id, revision, onSessionEnded }: DraftPageProps) {
  const resource = useResource<{ draft: Draft }>(draftApiPath(id), revision, onSessionEnded);
  const stored = resource.data?.draft ?? null;
  // What each asked-for set adds, and which the project pre-approves (§7.12).
  const listed = useResource<{ sets: PermissionSetView[] }>(
    "/v1/permissions",
    revision,
    onSessionEnded,
  );
  useCrumbFacts(stored?.project);
  const [edited, setEdited] = useState<DraftTicket[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [problems, setProblems] = useState<Map<string, string[]>>(new Map());
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

  const tickets = edited ?? stored?.tickets ?? [];
  const changed = stored !== null && edited !== null && draftEdited(stored.tickets, edited);
  const latest = useRef({ stored, tickets, busy });
  latest.current = { stored, tickets, busy };

  const change = (next: DraftTicket[]) => {
    setEdited(next);
  };

  const accept = useCallback(async () => {
    const { stored: s, tickets: t, busy: b } = latest.current;
    if (s === null || b) return;
    setBusy(true);
    setMessage(null);
    try {
      const answer = await send<{ tickets?: { key: string; status?: string }[] }>(
        "POST",
        acceptPath(s.id),
        acceptBody(s.tickets, t),
      );
      setOutcome({
        kind: "accepted",
        text: acceptedText(answer),
        keys: (answer.tickets ?? []).map((ticket) => ticket.key),
      });
    } catch (error) {
      const result = draftProblems(error, t);
      setProblems(result.byRef);
      setMessage(result.message);
    } finally {
      setBusy(false);
    }
  }, []);

  const discard = async () => {
    if (stored === null) return;
    setBusy(true);
    setMessage(null);
    try {
      await send("DELETE", draftApiPath(stored.id));
      setOutcome({ kind: "discarded" });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };

  // ⌘Enter / Ctrl+Enter accepts; leaving with edits not yet accepted asks first.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        accept();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [accept]);
  // Accepted or discarded elsewhere: the engine answers 404 (§3.1 Draft view).
  // A draft never comes back, so it stays gone: a later load that fails
  // otherwise mustn't bring back its edits' guard. The likely trigger, not
  // confirmed: WebKit cancelling the page's requests as Back starts, before
  // `beforeunload`; the fix holds whatever made the load fail.
  // The ref is per draft only because app.tsx keys DraftPage by route.id, so
  // another draft mounts a new page with a fresh ref; without that key, "gone"
  // would carry over to the next draft.
  const goneOnce = useRef(false);
  if (resource.error?.status === 404) goneOnce.current = true;
  const gone = goneOnce.current;
  // The guard asks only while the tree, and with it the question, is shown:
  // once the draft is accepted, discarded or gone, the edits have nowhere to
  // go and leaving is free.
  const leaving = useLeaveGuard(changed && outcome === null && !gone, (target) => {
    const route = parseRoute(target.pathname, target.search);
    return route.page === "draft" && route.id === id;
  });

  if (outcome !== null) {
    return (
      <div class="draft-page" data-testid="draft">
        <h1>Draft</h1>
        {outcome.kind === "accepted" ? (
          <>
            <p role="status" class="note">
              {outcome.text}.
            </p>
            <ul class="created">
              {outcome.keys.map((key) => (
                <li key={key}>
                  <a href={ticketPath(key)}>{key}</a>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p role="status" class="note">
            Discarded.
          </p>
        )}
        <p>
          <a href={stored ? boardPath(stored.project) : homePath()}>
            {stored ? `Go to the ${stored.project} board` : "Go home"}
          </a>
        </p>
      </div>
    );
  }

  if (gone) {
    return (
      <div class="draft-page" data-testid="draft">
        <h1>Draft</h1>
        <p role="status">This draft is gone: it was accepted or discarded.</p>
        <p>
          <a href={homePath()}>Go home</a>
        </p>
      </div>
    );
  }
  if (stored === null) {
    return resource.error ? (
      <p role="alert" class="problem">
        {resource.error.message}
      </p>
    ) : (
      <p class="muted">Loading…</p>
    );
  }

  const rows = draftRows(tickets);
  const count = checkedCount(tickets);
  return (
    <div class="draft-page" data-testid="draft">
      <header class="ticket-head">
        <h1>Draft</h1>
      </header>
      <Markdown source={stored.prompt} class="prompt" />
      {resource.error && (
        <p role="alert" class="problem">
          {resource.error.message}
        </p>
      )}
      <div class="draft-tools">
        <button type="button" onClick={() => change(setAllChecked(tickets, true))}>
          Check all
        </button>
        <button type="button" onClick={() => change(setAllChecked(tickets, false))}>
          Uncheck all
        </button>
        <button
          type="button"
          disabled={!changed}
          onClick={() => {
            setEdited(null);
            setProblems(new Map());
            setMessage(null);
          }}
        >
          Revert
        </button>
      </div>
      <ul class="draft-tree" data-testid="draft-tree">
        {rows.map((row) => {
          const ticket = row.ticket;
          const deps = dependencyNames(tickets, ticket);
          const own = problems.get(row.ref) ?? [];
          const isOpen = open === row.ref;
          const sets = draftSets(ticket.permissions, listed.data?.sets, stored.project, stored.run);
          return (
            <li
              key={row.ref}
              class={`draft-row${own.length > 0 ? " invalid" : ""}`}
              style={{ "--depth": row.depth }}
              data-ref={row.ref}
            >
              <div class="draft-line">
                <input
                  type="checkbox"
                  checked={ticket.checked !== false}
                  aria-label={`Create ${ticket.title}`}
                  onChange={() => change(toggleChecked(tickets, row.ref))}
                />
                <button
                  type="button"
                  class="draft-open"
                  aria-expanded={isOpen}
                  onClick={() => setOpen(isOpen ? null : row.ref)}
                >
                  <span class="type">{ticket.type}</span>
                  <span class="title">{ticket.title}</span>
                  {deps.length > 0 && <span class="deps muted">→ {deps.join(", ")}</span>}
                </button>
              </div>
              {own.map((problem) => (
                <p key={problem} class="field-problem" role="alert">
                  {problem}
                </p>
              ))}
              {sets.length > 0 && (
                <ul class="sets" aria-label={`Permission sets ${ticket.title} asks for`}>
                  {sets.map((set) => (
                    <SetDetails key={set.set} set={set}>
                      <SetState set={set} />
                      <button
                        type="button"
                        aria-label={`Drop ${set.set}`}
                        onClick={() => change(dropDraftSet(tickets, row.ref, set.set))}
                      >
                        Drop
                      </button>
                    </SetDetails>
                  ))}
                </ul>
              )}
              {isOpen && (
                <DraftEditor
                  ticket={ticket}
                  onField={(field, text) => change(setDraftField(tickets, row.ref, field, text))}
                />
              )}
            </li>
          );
        })}
      </ul>
      <div class="save-bar">
        {message && (
          <span role="alert" class="problem">
            {message}
          </span>
        )}
        <span class="muted">
          {count.checked} of {count.total} checked
        </span>
        <span class="spacer" />
        {leaving.asking ? (
          <LeaveConfirm leaving={leaving} edits="accepting your edits" />
        ) : asking ? (
          <span class="confirm">
            <span>Discard this draft?</span>
            <button type="button" onClick={() => setAsking(false)} disabled={busy}>
              Keep
            </button>
            <button type="button" class="danger" onClick={discard} disabled={busy}>
              Discard draft
            </button>
          </span>
        ) : (
          <>
            <button type="button" onClick={() => setAsking(true)} disabled={busy}>
              Discard
            </button>
            <button
              type="button"
              class="primary"
              onClick={accept}
              disabled={busy || count.checked === 0}
              title="Accept (⌘Enter)"
            >
              {busy ? "Sending…" : "Accept"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

const FIELD_LABELS: Record<DraftField, string> = {
  title: "Title",
  depends_on: "Depends on",
  body: "Description",
};

function DraftEditor({
  ticket,
  onField,
}: {
  ticket: DraftTicket;
  onField: (field: DraftField, text: string) => void;
}) {
  const [preview, setPreview] = useState(false);
  const field = (name: DraftField) => `draft-${ticket.ref}-${name}`;
  return (
    <div class="draft-editor">
      <label for={field("title")}>{FIELD_LABELS.title}</label>
      <input
        id={field("title")}
        type="text"
        value={draftFieldText(ticket, "title")}
        onInput={(event) => onField("title", event.currentTarget.value)}
      />
      <label for={field("depends_on")}>{FIELD_LABELS.depends_on}</label>
      <input
        id={field("depends_on")}
        type="text"
        placeholder="refs of this draft or keys, separated by spaces or commas"
        value={draftFieldText(ticket, "depends_on")}
        onInput={(event) => onField("depends_on", event.currentTarget.value)}
      />
      <div class="body-head">
        <label for={field("body")}>{FIELD_LABELS.body}</label>
        <button type="button" onClick={() => setPreview(!preview)}>
          {preview ? "Edit" : "Preview"}
        </button>
      </div>
      {preview ? (
        <Markdown source={ticket.body} class="body" />
      ) : (
        <textarea
          id={field("body")}
          rows={10}
          value={draftFieldText(ticket, "body")}
          onInput={(event) => onField("body", event.currentTarget.value)}
        />
      )}
    </div>
  );
}
