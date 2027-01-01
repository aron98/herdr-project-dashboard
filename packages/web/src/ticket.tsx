/**
 * The Ticket page (§3.4): the ticket dialog's tabs (§3.1) in a browser.
 *
 * - Details: the editable fields and the markdown body. Edits are kept until
 *   Save (or ⌘S / Ctrl+S), which sends the changed fields with `PATCH
 *   /v1/tickets/:key`; Revert drops them. The engine's problems show under
 *   the fields they concern, and a tab holding an edit or a problem is
 *   marked `•`. Fields nobody is editing follow changes made elsewhere.
 * - Dependencies: what the ticket depends on, what depends on it, and its
 *   children, with their states; `depends_on` is edited here.
 * - Review: the rounds, the latest first, with the decisions Approve,
 *   Request changes (with a comment) and Cancel (§8.4), and the earlier ones.
 * - Runs: the ticket's runs, newest first, with "Go to agent".
 * - History: the state changes, who made them and when.
 *
 * The form's rules are the ticket dialog's (`packages/core/ticket-dialog`,
 * which the ticket mod gets too), imported rather than copied, so the
 * dialog and the page agree.
 */

import type { FixRequest, TicketPr } from "@herdr-board/core";
import {
  buildPatch,
  type CHOICE_FIELDS,
  CHOICES,
  choiceLabel,
  DECISION_NAMES,
  type Decision,
  type DecisionKind,
  decisionLines,
  decisionMessage,
  decisionPath,
  decisionRequest,
  dependencyGraph,
  editsAfterSave,
  FIELD_NAMES,
  type Field,
  fieldText,
  findingPlace,
  fixLines,
  type GraphNode,
  historyPath,
  historyText,
  type ListedReview,
  type ListedRun,
  latestImplementationRun,
  markedTabs,
  NODE_GLYPHS,
  pendingEdits,
  problemsAfterEdit,
  pullRequestView,
  type ReviewRound,
  type Run,
  restartedSets,
  reviewRounds,
  runSetsText,
  runsNewestFirst,
  runTabOffer,
  runText,
  type StatusChange,
  saveProblems,
  TAB_NAMES,
  TABS,
  type Ticket,
  type TicketPermissionsView,
  ticketPath as ticketApiPath,
} from "@herdr-board/core/ticket-dialog";
import { localLabelsNote, type TicketSyncView } from "@herdr-board/core/view-actions";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { type ApiFailure, send } from "./api.ts";
import { useCrumbFacts } from "./breadcrumb.tsx";
import { CANCEL_QUESTION, type DecidedTicket } from "./decision.ts";
import { TicketSets } from "./elevation.tsx";
import { LeaveConfirm, type Leaving, useLeaveGuard } from "./leave.tsx";
import { safeHref } from "./markdown.ts";
import { Markdown } from "./markdown-view.tsx";
import { useResource } from "./resource.ts";
import { agentPath, parseRoute, type TicketTab, ticketPath } from "./routes.ts";
import { type RunActionMessage, RunActionNote, RunActions } from "./run-actions.tsx";
import { IssueField } from "./sync.tsx";
import type { WorkflowAnswer } from "./workflow.ts";
import "./ticket.css";

/** Another ticket as `GET /v1/tickets/:key` lists it. */
interface Related {
  key: string;
  title: string | null;
  status: string | null;
  done: boolean;
}

/** `GET /v1/tickets/:key` (§13.3). */
export interface TicketDetail {
  project: string;
  ticket: Ticket;
  entered_at: string | null;
  criteria: { text: string; checked: boolean }[] | null;
  dependencies: Related[];
  dependents: Related[];
  children: Related[];
  reviews?: ListedReview[];
  decisions?: Decision[];
  /** Why its run waits for a node (§7.3); `null` when nothing holds it back. */
  node_warning?: string | null;
  /** The permission sets it asks for (§7.12). */
  permissions?: TicketPermissionsView;
  /** Its pull request under `pr` (§8.5), or `null`. */
  pr?: TicketPr | null;
  /** The fix requests from its pull request (§8.5), oldest first. */
  fixes?: FixRequest[];
  /** Its issue, in a linked project (§14). */
  sync?: TicketSyncView;
}

type Edits = Partial<Record<Field, string>>;
type Message = { text: string; error: boolean } | null;

export interface TicketPageProps {
  ticketKey: string;
  tab: TicketTab | null;
  /** Goes up with every change the feed reports. */
  revision: number;
  onSessionEnded: () => void;
}

export function TicketPage({ ticketKey, tab, revision, onSessionEnded }: TicketPageProps) {
  const shown: TicketTab = tab ?? "details";
  const detail = useResource<TicketDetail>(ticketApiPath(ticketKey), revision, onSessionEnded);
  useCrumbFacts(detail.data?.project);
  const runs = useResource<{ runs: ListedRun[] }>(
    shown === "runs" ? `${ticketApiPath(ticketKey)}/runs` : null,
    revision,
    onSessionEnded,
  );
  const history = useResource<{ history: StatusChange[] }>(
    shown === "history" ? historyPath(ticketKey) : null,
    revision,
    onSessionEnded,
  );
  // The decision's comment, kept across the tabs like the form's edits, and
  // its answer, which stays after the ticket has left the review state.
  const [comment, setComment] = useState("");
  const [decided, setDecided] = useState<Message>(null);
  const commented = comment.trim() !== "";
  // The Review tab offers the decisions only while the ticket's state is a
  // review state (the engine refuses them otherwise, D78). A typed comment
  // follows the state on the other tabs too. The Runs tab offers Restart and
  // Take over only while the ticket's state is an active one (§7.8).
  const project = detail.data?.project ?? null;
  const workflow = useResource<WorkflowAnswer>(
    (shown === "review" || shown === "runs" || commented) && project !== null
      ? `/v1/projects/${encodeURIComponent(project)}/workflow`
      : null,
    revision,
    onSessionEnded,
  );
  const status = detail.data?.ticket.status ?? null;
  const category =
    workflow.data?.workflow.states.find((state) => state.id === status)?.category ?? null;
  // Whether the ticket takes a decision; `null` until the workflow is loaded.
  const inReview = workflow.data === null ? null : category === "review";
  const form = useForm(detail.data?.ticket ?? null, detail.reload);
  // Gone (deleted, or no longer in the data folder): nothing can be saved.
  const gone = detail.error?.status === 404;
  // Other tabs of this ticket keep the edits; any other page asks first. A
  // comment for a ticket that has left its review state can't be sent, and
  // a ticket that is gone takes no edits: neither asks.
  const leaving = useLeaveGuard(
    !gone && (form.dirty || (commented && inReview !== false)),
    (target) => {
      const route = parseRoute(target.pathname, target.search);
      return route.page === "ticket" && route.key === ticketKey;
    },
  );
  const unsaved = form.dirty ? "saving your edits" : "sending your comment";

  if (detail.data === null || gone) {
    if (detail.error === null) return <p class="muted">Loading…</p>;
    return (
      <div class="ticket-page">
        <h1>{ticketKey}</h1>
        <p role="alert" class="problem">
          {detail.error.status === 404 ? `There is no ticket ${ticketKey}.` : detail.error.message}
        </p>
      </div>
    );
  }
  const data = detail.data;
  const marked = markedTabs(form.pending, form.problems);
  const decidable = shown === "review" && inReview === true;
  // The question shows in the save bar, or in the decision box when that is
  // all the tab has.
  const saveBar =
    shown === "details" || shown === "dependencies" || form.dirty || (leaving.asking && !decidable);
  return (
    <div class="ticket-page" data-testid="ticket">
      <header class="ticket-head">
        <h1>
          <span class="ticket-key">{data.ticket.key}</span> {data.ticket.title}
        </h1>
        <span class="status-chip" data-testid="status">
          {data.ticket.status}
        </span>
      </header>
      {detail.error && (
        <p role="alert" class="problem">
          {detail.error.message}
        </p>
      )}
      {data.node_warning != null && (
        <p class="node-warning" data-testid="node-warning">
          ⚠ Waits for a node: {data.node_warning}
        </p>
      )}
      <nav class="tabs" aria-label="Ticket">
        {TABS.map((id) => (
          <a
            key={id}
            href={ticketPath(ticketKey, id)}
            class={id === shown ? "tab current" : "tab"}
            aria-current={id === shown ? "page" : undefined}
          >
            {TAB_NAMES[id]}
            {marked.has(id) && <span class="marker"> •</span>}
          </a>
        ))}
      </nav>
      <section class="tab-body">
        {shown === "details" && (
          <DetailsTab
            detail={data}
            form={form}
            reload={detail.reload}
            onSessionEnded={onSessionEnded}
          />
        )}
        {shown === "dependencies" && <DependenciesTab detail={data} form={form} />}
        {shown === "review" && (
          <ReviewTab
            detail={data}
            reload={detail.reload}
            decision={{
              open: inReview,
              status: data.ticket.status,
              problem: workflow.data === null ? workflow.error : null,
              comment,
              setComment,
              message: decided,
              setMessage: setDecided,
              leaving: saveBar ? null : leaving,
              unsaved,
            }}
          />
        )}
        {shown === "runs" && (
          <RunsTab
            ticket={data.ticket}
            active={workflow.data === null ? null : category === "active"}
            workflowProblem={workflow.data === null ? (workflow.error?.message ?? null) : null}
            permissions={data.permissions}
            answer={runs.data}
            error={runs.error}
            reload={() => Promise.all([runs.reload(), detail.reload()]).then(() => {})}
            onSessionEnded={onSessionEnded}
          />
        )}
        {shown === "history" && <HistoryTab answer={history.data} error={history.error} />}
      </section>
      {saveBar && <SaveBar form={form} leaving={leaving} unsaved={unsaved} />}
    </div>
  );
}

// ── The form ─────────────────────────────────────────────────────────────────

/** What the fields need of a form: the Ticket page's, or a new ticket's (`new-ticket.tsx`). */
export interface FieldForm {
  /** The edits that still differ from the ticket: text that stands for the same value is no edit. */
  pending: Edits;
  problems: Map<string, string[]> | null;
  /** The field's text: the edit, else the ticket's (so it follows changes made elsewhere). */
  text: (field: Field) => string;
  edit: (field: Field, text: string) => void;
}

/** A field's text in a form over `ticket`. */
export function formText(ticket: Ticket | null, edits: Edits, field: Field): string {
  return edits[field] ?? (ticket === null ? "" : fieldText(ticket, field));
}

interface Form extends FieldForm {
  ticket: Ticket | null;
  edits: Edits;
  message: Message;
  saving: boolean;
  dirty: boolean;
  save: () => void;
  revert: () => void;
}

function useForm(ticket: Ticket | null, reload: () => Promise<void>): Form {
  const [edits, setEdits] = useState<Edits>({});
  const [problems, setProblems] = useState<Map<string, string[]> | null>(null);
  const [message, setMessage] = useState<Message>(null);
  const [saving, setSaving] = useState(false);
  const latest = useRef({ ticket, edits, saving });
  latest.current = { ticket, edits, saving };

  // After a reload, an edit that now matches the ticket is no edit.
  useEffect(() => {
    if (ticket !== null) setEdits((current) => pendingEdits(ticket, current));
  }, [ticket]);

  const dirty = ticket !== null && Object.keys(buildPatch(ticket, edits)).length > 0;
  const pending = ticket === null ? edits : pendingEdits(ticket, edits);

  const save = useCallback(async () => {
    const { ticket: t, edits: sent, saving: busy } = latest.current;
    if (t === null || busy) return;
    const patch = buildPatch(t, sent);
    if (Object.keys(patch).length === 0) {
      setEdits({});
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      await send("PATCH", ticketApiPath(t.key), patch);
      setEdits((current) => editsAfterSave(sent, current));
      setProblems(null);
      setMessage({ text: "Saved", error: false });
      await reload();
    } catch (error) {
      const result = saveProblems(error, patch);
      setProblems(result.fields.size > 0 ? result.fields : null);
      setMessage({ text: result.message, error: true });
    } finally {
      setSaving(false);
    }
  }, [reload]);

  // ⌘S / Ctrl+S saves. Leaving the page with edits asks first (`useLeaveGuard`).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        save();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [save]);

  return {
    ticket,
    edits,
    pending,
    problems,
    message,
    saving,
    dirty,
    text: (field) => formText(ticket, edits, field),
    edit: (field, text) => {
      setEdits((current) => ({ ...current, [field]: text }));
      setProblems((current) => problemsAfterEdit(current, field));
    },
    save,
    revert: () => {
      setEdits({});
      setProblems(null);
      setMessage(null);
    },
  };
}

function SaveBar({ form, leaving, unsaved }: { form: Form; leaving: Leaving; unsaved: string }) {
  return (
    <div class="save-bar">
      {form.message && (
        <span
          role={form.message.error ? "alert" : "status"}
          class={form.message.error ? "problem" : "note"}
        >
          {form.message.text}
        </span>
      )}
      <span class="spacer" />
      {leaving.asking ? (
        <LeaveConfirm leaving={leaving} edits={unsaved} />
      ) : (
        <>
          <button type="button" onClick={form.revert} disabled={!form.dirty || form.saving}>
            Revert
          </button>
          <button
            type="button"
            class="primary"
            onClick={form.save}
            disabled={!form.dirty || form.saving}
            title="Save (⌘S)"
          >
            {form.saving ? "Saving…" : "Save"}
          </button>
        </>
      )}
    </div>
  );
}

/** A field's label, its input and the engine's problems with it. */
function FieldRow({
  form,
  field,
  children,
}: {
  form: FieldForm;
  field: Field;
  children: preact.ComponentChildren;
}) {
  const problems = form.problems?.get(field) ?? [];
  const edited = field in form.pending;
  return (
    <div class={`field${edited ? " edited" : ""}${problems.length > 0 ? " invalid" : ""}`}>
      <label for={`field-${field}`}>{FIELD_NAMES[field]}</label>
      <div class="field-input">
        {children}
        {problems.map((problem) => (
          <p key={problem} class="field-problem" role="alert">
            {problem}
          </p>
        ))}
      </div>
    </div>
  );
}

export function TextField({
  form,
  field,
  placeholder,
  note = null,
}: {
  form: FieldForm;
  field: Field;
  placeholder?: string;
  note?: string | null;
}) {
  return (
    <FieldRow form={form} field={field}>
      <input
        id={`field-${field}`}
        type="text"
        value={form.text(field)}
        placeholder={placeholder}
        spellcheck={field === "title"}
        onInput={(event) => form.edit(field, event.currentTarget.value)}
      />
      {note !== null && <span class="hint">{note}</span>}
    </FieldRow>
  );
}

function ChoiceField({ form, field }: { form: FieldForm; field: (typeof CHOICE_FIELDS)[number] }) {
  const value = form.text(field);
  const options: readonly string[] = CHOICES[field];
  return (
    <FieldRow form={form} field={field}>
      <select
        id={`field-${field}`}
        value={value}
        onChange={(event) => form.edit(field, event.currentTarget.value)}
      >
        {!options.includes(value) && <option value={value}>{value}</option>}
        {options.map((option) => (
          <option key={option} value={option}>
            {choiceLabel(field, option)}
          </option>
        ))}
      </select>
    </FieldRow>
  );
}

// ── Details ──────────────────────────────────────────────────────────────────

function DetailsTab({
  detail,
  form,
  reload,
  onSessionEnded,
}: {
  detail: TicketDetail;
  form: Form;
  reload: () => Promise<void>;
  onSessionEnded: () => void;
}) {
  return (
    <TicketFields form={form} sets={detail.permissions} labelsNote={localLabelsNote(detail)}>
      <div class="field">
        <span class="label">Status</span>
        <div class="field-input">
          <span class="readonly">{detail.ticket.status}</span>
          <span class="hint">changes only through a transition, on the board</span>
        </div>
      </div>
      <PullRequestField detail={detail} />
      <IssueField detail={detail} reload={reload} onSessionEnded={onSessionEnded} />
    </TicketFields>
  );
}

/** The editable fields and the body; `children` stand after the type. */
export function TicketFields({
  form,
  sets,
  startEditing = false,
  labelsNote = null,
  children,
}: {
  form: FieldForm;
  sets: TicketPermissionsView | undefined;
  /** Whether the body starts as text to edit rather than drawn. */
  startEditing?: boolean;
  /** Which of its labels the issue sync keeps on the board (§14.3). */
  labelsNote?: string | null;
  children?: preact.ComponentChildren;
}) {
  const [editingBody, setEditingBody] = useState(startEditing);
  const bodyEdited = "body" in form.pending;
  const bodyProblems = form.problems?.get("body") ?? [];
  return (
    <div class="details">
      <div class="fields">
        <TextField form={form} field="title" />
        <ChoiceField form={form} field="type" />
        {children}
        <TextField form={form} field="parent" placeholder="a key, such as DASH-3" />
        <TextField form={form} field="labels" placeholder="comma-separated" note={labelsNote} />
        <ChoiceField form={form} field="priority" />
        <ChoiceField form={form} field="risk" />
        <ChoiceField form={form} field="agent" />
        <TextField form={form} field="not_before" placeholder="YYYY-MM-DD" />
        <TextField form={form} field="due" placeholder="YYYY-MM-DD" />
        {sets !== undefined && (sets.requests.length > 0 || sets.available.length > 0) && (
          <FieldRow form={form} field="permissions">
            <TicketSets
              view={sets}
              text={form.text("permissions")}
              onText={(text) => form.edit("permissions", text)}
            />
          </FieldRow>
        )}
      </div>
      <div class={`body-field${bodyEdited ? " edited" : ""}`}>
        <div class="body-head">
          <label for="field-body">{FIELD_NAMES.body}</label>
          <button type="button" onClick={() => setEditingBody(!editingBody)}>
            {editingBody ? "Preview" : "Edit"}
          </button>
        </div>
        {editingBody ? (
          <textarea
            id="field-body"
            rows={18}
            value={form.text("body")}
            placeholder="Markdown"
            onInput={(event) => form.edit("body", event.currentTarget.value)}
          />
        ) : (
          <Markdown source={form.text("body")} class="body" />
        )}
        {bodyProblems.map((problem) => (
          <p key={problem} class="field-problem" role="alert">
            {problem}
          </p>
        ))}
      </div>
    </div>
  );
}

/**
 * A check's name, linked to its details when the forge gave an address the
 * page may link to: whichever app reports the check sets it.
 */
function CheckName({ check }: { check: { name: string; url: string | null } }) {
  const href = check.url === null ? null : safeHref(check.url);
  if (href === null) return <>{check.name}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {check.name}
    </a>
  );
}

/**
 * The Pull request line (§3.1, under `pr`): its link, draft or ready and
 * auto-merge, its merge state (and why it is blocked), each required check
 * with its state and link, when it was last polled, and a step that fails.
 */
function PullRequestField({ detail }: { detail: TicketDetail }) {
  const pr = pullRequestView(detail);
  if (pr === null) return null;
  return (
    <div class="field" data-testid="pull-request">
      <span class="label">Pull request</span>
      <div class="field-input pull-request">
        <span>
          <a href={pr.url} target="_blank" rel="noopener noreferrer" class="readonly">
            {pr.label}
          </a>{" "}
          <span>{pr.summary}</span> <span class="hint">{pr.polled}</span>
        </span>
        {pr.merge !== "" && <span class={`pr-merge tone-${pr.mergeTone}`}>{pr.merge}</span>}
        {pr.checks.length > 0 && (
          <ul class="pr-checks">
            {pr.checks.map((c, i) => (
              <li key={i} class={`tone-${c.tone}`}>
                <span class="glyph" aria-hidden="true">
                  {c.glyph}
                </span>{" "}
                <CheckName check={c} /> <span class="hint">{c.state}</span>
              </li>
            ))}
          </ul>
        )}
        {pr.others !== "" && <span class="hint">{pr.others}</span>}
        {pr.error !== null && (
          <span class="field-problem" role="alert">
            ⚠ {pr.error}
          </span>
        )}
      </div>
    </div>
  );
}

// ── Dependencies ─────────────────────────────────────────────────────────────

function DependenciesTab({ detail, form }: { detail: TicketDetail; form: Form }) {
  const graph = dependencyGraph(detail);
  // The children drawn as the graph draws its tickets.
  const children = dependencyGraph({ dependencies: detail.children, dependents: [] }).left;
  return (
    <div class="dependencies">
      <TextField form={form} field="depends_on" placeholder="keys, separated by spaces or commas" />
      <div class="graph">
        <RelatedList
          title={graph.blocking > 0 ? `Depends on · ${graph.blocking} not done` : "Depends on"}
          nodes={graph.left}
          empty="Nothing."
        />
        <div class="graph-self">
          <span class="ticket-key">{detail.ticket.key}</span>
          <span class="muted">{detail.ticket.status}</span>
        </div>
        <RelatedList title="Needed by" nodes={graph.right} empty="Nothing." />
      </div>
      <RelatedList title="Children" nodes={children} empty="No children." />
    </div>
  );
}

function RelatedList({
  title,
  nodes,
  empty,
}: {
  title: string;
  nodes: GraphNode[];
  empty: string;
}) {
  return (
    <div class="related">
      <h2>{title}</h2>
      {nodes.length === 0 ? (
        <p class="muted">{empty}</p>
      ) : (
        <ul>
          {nodes.map((n) => (
            <li key={n.key} class={`node ${n.state}`}>
              <span class="glyph" aria-hidden="true">
                {NODE_GLYPHS[n.state]}
              </span>
              {n.state === "missing" ? (
                <span class="ticket-key">{n.key}</span>
              ) : (
                <a class="ticket-key" href={ticketPath(n.key)}>
                  {n.key}
                </a>
              )}
              <span class="title">{n.title}</span>
              <span class="muted">{n.status}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Review ───────────────────────────────────────────────────────────────────

/** The decision box's state, kept by the page. */
interface DecisionProps {
  /** Whether the ticket is in a review state; `null` until the workflow is loaded. */
  open: boolean | null;
  /** Why the workflow, and with it whether the ticket takes a decision, couldn't be loaded. */
  problem: ApiFailure | null;
  status: string;
  comment: string;
  setComment: (comment: string) => void;
  /** The last decision's answer, or why it was refused. */
  message: Message;
  setMessage: (message: Message) => void;
  /** Asks about leaving here, when the page has no save bar. */
  leaving: Leaving | null;
  unsaved: string;
}

function ReviewTab({
  detail,
  reload,
  decision,
}: {
  detail: TicketDetail;
  reload: () => Promise<void>;
  decision: DecisionProps;
}) {
  const rounds = reviewRounds(detail);
  const decisions = decisionLines(detail);
  const fixes = fixLines(detail);
  const [latest, ...earlier] = rounds;
  return (
    <div class="review">
      {latest === undefined ? (
        <p class="muted">No review yet.</p>
      ) : (
        <RoundView round={latest} latest />
      )}
      {decision.open === null && decision.problem !== null ? (
        <div class="decision closed" data-testid="no-decision">
          <p role="alert" class="problem">
            {decision.problem.message}
          </p>
          <p class="muted">
            Approve, Request changes and Cancel show once the project's workflow loads.
          </p>
        </div>
      ) : decision.open ? (
        <DecisionBox ticketKey={detail.ticket.key} reload={reload} {...decision} />
      ) : (
        decision.open === false && (
          <div class="decision closed" data-testid="no-decision">
            {decision.message && <DecisionMessage message={decision.message} />}
            <p class="muted">
              Approve, Request changes and Cancel apply while the ticket waits for a review; it is
              in {decision.status}.
            </p>
          </div>
        )
      )}
      {decisions.length > 0 && (
        <div class="decisions">
          <h2>Decisions</h2>
          <ul>
            {decisions.map((d) => (
              <li key={d.number}>
                <span class="when">{d.when}</span>
                <span class="what">{d.what}</span>
                {d.comment !== "" && <Markdown source={d.comment} class="comment" />}
              </li>
            ))}
          </ul>
        </div>
      )}
      {fixes.length > 0 && (
        <div class="decisions fixes" data-testid="fixes">
          <h2>Fix requests from the pull request</h2>
          <ul>
            {fixes.map((f) => (
              <li key={f.number}>
                <span class="when">{f.when}</span>
                <span class="what">{f.what}</span>
                <span class="hint">at {f.head.slice(0, 7)}</span>
                {f.checks.length > 0 && (
                  <span class="comment">
                    {f.checks.map((c, i) => (
                      <span key={i}>
                        {i > 0 && ", "}
                        <CheckName check={c} /> ({c.conclusion})
                      </span>
                    ))}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {earlier.map((r) => (
        <RoundView key={r.round} round={r} latest={false} />
      ))}
    </div>
  );
}

function RoundView({ round: r, latest }: { round: ReviewRound; latest: boolean }) {
  const passed = r.verdict === "pass";
  const href = r.url === null ? null : safeHref(r.url);
  return (
    <article
      class={`round${latest ? " latest" : ""} ${passed ? "pass" : "reject"}`}
      data-testid={`round-${r.round}`}
    >
      <header>
        <h2>Round {r.round}</h2>
        <span class="verdict">{passed ? "✓ pass" : "✕ reject"}</span>
        <span class="muted">risk {r.risk}</span>
        {href !== null && (
          <a href={href} target="_blank" rel="noopener noreferrer">
            on the pull request
          </a>
        )}
        <span class="spacer" />
        <span class="muted">{r.when}</span>
      </header>
      {r.note !== "" && <p class="muted">{r.note}</p>}
      {r.groups.length === 0 ? (
        <p class="muted">No findings.</p>
      ) : (
        r.groups.map((g) => (
          <div key={g.severity} class={`findings severity-${g.severity}`}>
            <h3>
              {g.severity} ({g.findings.length})
            </h3>
            <ul>
              {g.findings.map((f, i) => (
                <li key={i}>
                  <span class="finding-title">{f.title}</span>
                  {findingPlace(f) !== "" && <code class="place">{findingPlace(f)}</code>}
                  {f.detail?.trim() && <Markdown source={f.detail} class="detail" />}
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      <div class="criteria">
        <h3>
          Acceptance criteria: {r.met} of {r.criteria.length} met
        </h3>
        <ul>
          {r.criteria.map((c, i) => (
            <li key={i} class={c.met ? "met" : "unmet"}>
              <span class="box" aria-hidden="true">
                {c.met ? "☑" : "☐"}
              </span>
              <span class="visually-hidden">{c.met ? "Met:" : "Not met:"}</span>
              <span>{c.text}</span>
              {c.evidence?.trim() && <span class="evidence">{c.evidence}</span>}
            </li>
          ))}
        </ul>
      </div>
      <p class="diff">
        Diff: <code>{`git diff ${r.base} ${r.head}`}</code>{" "}
        <span class="muted">in the ticket's worktree</span>
      </p>
    </article>
  );
}

function DecisionMessage({ message }: { message: NonNullable<Message> }) {
  return (
    <span role={message.error ? "alert" : "status"} class={message.error ? "problem" : "note"}>
      {message.text}
    </span>
  );
}

const DECISION_BUTTONS: { kind: DecisionKind; label: string }[] = [
  { kind: "cancel", label: "Cancel ticket" },
  { kind: "changes", label: "Request changes" },
  { kind: "approve", label: "Approve" },
];

/** The comment and Approve, Request changes and Cancel (§8.4). */
function DecisionBox({
  ticketKey,
  reload,
  comment,
  setComment,
  message,
  setMessage,
  leaving,
  unsaved,
}: { ticketKey: string; reload: () => Promise<void> } & DecisionProps) {
  const [deciding, setDeciding] = useState<DecisionKind | null>(null);
  // Cancel asks first: in the default workflow a cancelled ticket has no way
  // back, and its worktree is cleaned up.
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  // Keeping the ticket gives the focus back to the Cancel ticket button.
  const cancelButton = useRef<HTMLButtonElement>(null);
  const kept = useRef(false);
  useEffect(() => {
    if (confirmingCancel || !kept.current) return;
    kept.current = false;
    cancelButton.current?.focus();
  }, [confirmingCancel]);
  const keep = () => {
    kept.current = true;
    setConfirmingCancel(false);
  };
  const decide = async (kind: DecisionKind) => {
    setConfirmingCancel(false);
    const request = decisionRequest(kind, comment);
    if (!request.ok) {
      setMessage({ text: request.message, error: true });
      document.getElementById("decision-comment")?.focus();
      return;
    }
    setDeciding(kind);
    setMessage(null);
    try {
      const answer = await send<{ ticket?: DecidedTicket; warnings?: { message: string }[] }>(
        "POST",
        decisionPath(ticketKey),
        request.body,
      );
      setComment("");
      setMessage(
        decisionMessage(
          kind,
          null,
          answer?.ticket?.status,
          answer?.ticket?.agent,
          answer?.warnings,
        ),
      );
      await reload();
    } catch (error) {
      setMessage(decisionMessage(kind, error));
    } finally {
      setDeciding(null);
    }
  };
  return (
    <div class="decision">
      <label for="decision-comment">Comment</label>
      <textarea
        id="decision-comment"
        rows={4}
        placeholder="What to change (for Request changes)"
        value={comment}
        onInput={(event) => setComment(event.currentTarget.value)}
      />
      <div class="decision-actions">
        {message && <DecisionMessage message={message} />}
        <span class="spacer" />
        {leaving?.asking ? (
          <LeaveConfirm leaving={leaving} edits={unsaved} />
        ) : confirmingCancel ? (
          <CancelConfirm keep={keep} cancel={() => decide("cancel")} />
        ) : (
          DECISION_BUTTONS.map(({ kind, label }) => (
            <button
              key={kind}
              type="button"
              class={kind === "approve" ? "primary" : undefined}
              disabled={deciding !== null}
              title={DECISION_NAMES[kind]}
              ref={kind === "cancel" ? cancelButton : null}
              onClick={() => (kind === "cancel" ? setConfirmingCancel(true) : decide(kind))}
            >
              {deciding === kind ? "Sending…" : label}
            </button>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * The question before Cancel ticket. Keep ticket has the focus, so Enter
 * keeps it, and so does Esc.
 */
function CancelConfirm({ keep, cancel }: { keep: () => void; cancel: () => void }) {
  const keepButton = useRef<HTMLButtonElement>(null);
  useEffect(() => keepButton.current?.focus(), []);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // Esc answers the question only; it doesn't also close what holds it.
    event.preventDefault();
    event.stopPropagation();
    keep();
  };
  return (
    <span class="confirm" role="alertdialog" aria-label="Cancel ticket" onKeyDown={onKeyDown}>
      <span>{CANCEL_QUESTION}</span>
      <button type="button" onClick={keep} ref={keepButton}>
        Keep ticket
      </button>
      <button type="button" class="danger" onClick={cancel}>
        Cancel ticket
      </button>
    </span>
  );
}

// ── Runs ─────────────────────────────────────────────────────────────────────

/** A run whose agent can be reached: started and not finished. */
function reachable(run: Run): boolean {
  return run.terminal !== null && run.ended_at === null;
}

function RunsTab({
  ticket,
  active,
  workflowProblem,
  permissions,
  answer,
  error,
  reload,
  onSessionEnded,
}: {
  ticket: Ticket;
  /** Whether the ticket is in an `active` state; null until the workflow is loaded. */
  active: boolean | null;
  /** Why the workflow couldn't be loaded, if it couldn't. */
  workflowProblem: string | null;
  /** The ticket's sets: a restart approves the run's elevated ones again (§7.12). */
  permissions: TicketPermissionsView | undefined;
  answer: { runs: ListedRun[] } | null;
  error: ApiFailure | null;
  reload: () => Promise<void>;
  onSessionEnded: () => void;
}) {
  // What the last run action did, or why not (§7.8).
  const [acted, setActed] = useState<RunActionMessage | null>(null);
  if (answer === null) {
    return error ? (
      <p role="alert" class="problem">
        {error.message}
      </p>
    ) : (
      <p class="muted">Loading…</p>
    );
  }
  const runs = runsNewestFirst(answer);
  if (runs.length === 0) return <p class="muted">No runs yet.</p>;
  const latest = latestImplementationRun(runs);
  return (
    <>
      <RunActionNote message={acted} />
      <ul class="runs" data-testid="runs">
        {runs.map((run) => {
          const line = runText(run, runs);
          const offer = runTabOffer(run, latest, active, workflowProblem, ticket);
          const sets = runSetsText(run);
          return (
            <li key={run.id} class={`run state-${run.state}`}>
              <span class="glyph" aria-hidden="true">
                {line.glyph}
              </span>
              <span class="what">{line.what}</span>
              <span class="state">{line.state}</span>
              <span class="when muted">{line.when}</span>
              {line.account !== "" && (
                <span class="note" data-testid="run-account">
                  {line.account}
                </span>
              )}
              {line.handoffs.map((text) => (
                <span key={text} class="note muted" data-testid="run-handoff">
                  {text}
                </span>
              ))}
              {line.note !== "" && <span class="note muted">{line.note}</span>}
              {sets !== "" && <span class="run-sets muted">{sets}</span>}
              {reachable(run) && (
                <a class="go" href={agentPath(run.id)}>
                  Go to agent
                </a>
              )}
              {offer.note !== null && (
                <p
                  class={`run-wait ${offer.error ? "problem" : "muted"}`}
                  role={offer.error ? "alert" : "status"}
                  data-testid="run-wait"
                >
                  {offer.note}
                </p>
              )}
              {offer.actions.length > 0 && (
                <RunActions
                  run={run.id}
                  subject={ticket.key}
                  hasTicket
                  actions={offer.actions}
                  restartSets={restartedSets(run, permissions?.requests ?? [])}
                  onMessage={setActed}
                  reload={reload}
                  onSessionEnded={onSessionEnded}
                />
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

// ── History ──────────────────────────────────────────────────────────────────

function HistoryTab({
  answer,
  error,
}: {
  answer: { history: StatusChange[] } | null;
  error: ApiFailure | null;
}) {
  if (answer === null) {
    return error ? (
      <p role="alert" class="problem">
        {error.message}
      </p>
    ) : (
      <p class="muted">Loading…</p>
    );
  }
  if (answer.history.length === 0) return <p class="muted">No history.</p>;
  return (
    <ul class="history" data-testid="history">
      {answer.history.map((change, index) => {
        const line = historyText(change);
        // Batched changes can share a time and a state (§5.6).
        return (
          <li key={`${index}-${change.at}-${change.to}`}>
            <span class="when">{line.when}</span>
            <span class="what">{line.what}</span>
            <span class="who muted">{line.who}</span>
          </li>
        );
      })}
    </ul>
  );
}
