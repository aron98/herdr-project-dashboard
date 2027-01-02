/**
 * The issue sync on the web (§3.1, §3.4, §14): the Issue sync section of a
 * project's settings, the Ticket page's Issue line, a waiting conflict's
 * Keep board's and Take GitHub's, and Accept on a ticket made of an
 * outsider's issue (§14.7). Wording and rules come from
 * `@herdr-board/core/view-actions`, as in the mods.
 */
import {
  ACCEPT_LABEL,
  ACCEPT_NOTE,
  acceptDone,
  acceptFailed,
  acceptPath,
  type ConflictView,
  conflictViews,
  DIFF_LEGEND,
  issueLine,
  LINK_FIELD_INFO,
  type LinkCheck,
  type LinkConfirmation,
  type LinkField,
  type LinkRequest,
  type LinkText,
  type LinkWouldView,
  linkAsking,
  linkBody,
  linkCheck,
  linkChecked,
  linkConfirmation,
  linkDone,
  linkFields,
  linkFormDirty,
  linkProblems,
  linkRequest,
  linkText,
  resolveDone,
  resolveFailed,
  resolvePath,
  type SyncMessage,
  type SyncStatusView,
  syncFacts,
  syncFailed,
  syncNowDone,
  syncPath,
  syncPollMs,
  syncProblems,
  TAKE_LABELS,
  TAKES,
  type Take,
  unlinkDone,
  unlinkQuestion,
  withoutField,
  wouldLines,
} from "@herdr-board/core/view-actions";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";
import { FormRow } from "./form.tsx";
import { useResource } from "./resource.ts";
import { SYNC_SECTION } from "./routes.ts";
import { Confirm, RunActionNote } from "./run-actions.tsx";
import { Section } from "./settings-editor.tsx";
import type { TicketDetail } from "./ticket.tsx";
import "./sync.css";

// ── The project's Issue sync section ─────────────────────────────────────────

interface SyncSectionProps {
  project: string;
  revision: number;
  onSessionEnded: () => void;
  /** Says whether the link form holds edits, for the question on leaving. */
  onDirty: (dirty: boolean) => void;
  /** The project isn't linked, here or by someone else: edits of `[sync]` go (§12.5). */
  onUnlinked: () => void;
  /** What the section is for. */
  guide: ComponentChildren;
  /** The `[sync]` settings to edit, while the project is linked. */
  children: ComponentChildren;
}

export function SyncSection({
  project,
  revision,
  onSessionEnded,
  onDirty,
  onUnlinked,
  guide,
  children,
}: SyncSectionProps) {
  const { data, error, reload } = useResource<{ sync: SyncStatusView }>(
    syncPath(project),
    revision,
    onSessionEnded,
  );
  const [message, setMessage] = useState<SyncMessage | null>(null);
  const sync = data?.sync ?? null;

  // Every answer, or failure, asks for the next one.
  useEffect(() => {
    if (sync === null && error === null) return;
    const timer = setTimeout(reload, syncPollMs(sync));
    return () => clearTimeout(timer);
  }, [sync, error, reload]);

  const unlinked = sync?.linked === false;
  useEffect(() => {
    if (unlinked) onUnlinked();
  }, [unlinked, onUnlinked]);

  // `/projects/<slug>/settings#sync`, where a `sync_failed` item opens.
  const section = useRef<HTMLDivElement>(null);
  const ready = sync !== null || error !== null;
  useEffect(() => {
    if (ready && location.hash === `#${SYNC_SECTION}`) section.current?.scrollIntoView();
  }, [ready]);

  return (
    <div id={SYNC_SECTION} ref={section} class="sync-section">
      <Section id={SYNC_SECTION} title="Issue sync">
        {guide}
        {error !== null && (
          <p role="alert" class="problem">
            {error.message}
          </p>
        )}
        <RunActionNote message={message} />
        {sync === null && error === null && <p class="muted">Loading…</p>}
        {sync !== null && !sync.linked && (
          <LinkForm
            project={project}
            onMessage={setMessage}
            onDirty={onDirty}
            reload={reload}
            onSessionEnded={onSessionEnded}
          />
        )}
        {sync?.linked && (
          <>
            <SyncStatus sync={sync} />
            <LinkedActions
              // Unlink's question names the repository: it goes with it.
              key={sync.settings?.repo}
              project={project}
              repo={sync.settings?.repo ?? ""}
              onMessage={setMessage}
              onUnlinked={onUnlinked}
              reload={reload}
              onSessionEnded={onSessionEnded}
            />
            {children}
          </>
        )}
      </Section>
    </div>
  );
}

function SyncStatus({ sync }: { sync: SyncStatusView }) {
  return (
    <>
      <dl class="facts" data-testid="sync-status">
        {syncFacts(sync).map((fact) => (
          <FactRow key={fact.label} label={fact.label} problem={fact.problem === true}>
            {fact.url === undefined ? (
              fact.text
            ) : (
              <a href={fact.url} target="_blank" rel="noopener noreferrer">
                {fact.text}
              </a>
            )}
          </FactRow>
        ))}
      </dl>
      {syncProblems(sync).map((line) => (
        <p key={line} class="problem">
          {line}
        </p>
      ))}
    </>
  );
}

function FactRow({
  label,
  problem,
  children,
}: {
  label: string;
  problem: boolean;
  children: ComponentChildren;
}) {
  return (
    <>
      <dt>{label}</dt>
      <dd class={problem ? "problem" : ""}>{children}</dd>
    </>
  );
}

interface ActionProps {
  onMessage: (message: SyncMessage) => void;
  reload: () => void | Promise<void>;
  onSessionEnded: () => void;
}

function LinkedActions({
  project,
  repo,
  onMessage,
  onUnlinked,
  reload,
  onSessionEnded,
}: ActionProps & { project: string; repo: string; onUnlinked: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const act = async (action: "now" | "unlink") => {
    setAsking(false);
    setBusy(true);
    try {
      await post(syncPath(project, action));
      if (action === "unlink") onUnlinked();
      onMessage(action === "now" ? syncNowDone(project) : unlinkDone(project));
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      onMessage(syncFailed(action === "now" ? "Not synced" : "Not unlinked", error));
    } finally {
      setBusy(false);
    }
    await reload();
  };
  return (
    <div class="run-actions">
      {asking ? (
        <Confirm
          label="Unlink"
          question={unlinkQuestion(project, repo)}
          keep={() => setAsking(false)}
          act={() => act("unlink")}
        />
      ) : (
        <>
          <button type="button" disabled={busy} onClick={() => act("now")}>
            Sync now
          </button>
          <button type="button" disabled={busy} onClick={() => setAsking(true)}>
            Unlink
          </button>
        </>
      )}
    </div>
  );
}

/** Links the project: a dry run of what the form says, then Link (§14.6). */
function LinkForm({
  project,
  onMessage,
  onDirty,
  reload,
  onSessionEnded,
}: ActionProps & { project: string; onDirty: (dirty: boolean) => void }) {
  const [text, setText] = useState<LinkText>({});
  const [problems, setProblems] = useState<ReadonlyMap<string, string[]>>(new Map());
  const [failed, setFailed] = useState<string | null>(null);
  const [check, setCheck] = useState<LinkCheck | null>(null);
  const [asking, setAsking] = useState<LinkConfirmation | null>(null);
  const [busy, setBusy] = useState<"check" | "link" | null>(null);

  const dirty = linkFormDirty(text);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  const refused = (error: unknown, what: string) => {
    if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
    const { message, fields } = linkProblems(error, what);
    setProblems(fields);
    setFailed(message);
  };
  const dryRun = async () => {
    setBusy("check");
    setFailed(null);
    try {
      const { would } = await post<{ would: LinkWouldView }>(syncPath(project, "link"), {
        ...linkBody(text),
        dry_run: true,
      });
      setCheck(linkCheck(text, would));
    } catch (error) {
      setCheck(null);
      refused(error, "Not checked");
    } finally {
      setBusy(null);
    }
  };
  const link = async (request: LinkRequest) => {
    setAsking(null);
    setBusy("link");
    setFailed(null);
    try {
      const { sync } = await post<{ sync: SyncStatusView }>(
        syncPath(project, "link"),
        request.body,
      );
      onMessage(linkDone(project, sync));
      await reload();
    } catch (error) {
      const confirmation = linkConfirmation(error, request);
      if (confirmation === null) refused(error, "Not linked");
      else setAsking(confirmation);
    } finally {
      setBusy(null);
    }
  };
  const edit = (field: LinkField, value: string) => {
    setText((current) => ({ ...current, [field]: value }));
    setProblems((current) => withoutField(current, field));
    setAsking(null);
  };

  const checked = linkChecked(text, check);
  const question = linkAsking(text, asking);
  return (
    <div class="link-form" data-testid="link-form">
      <p class="muted">
        Not linked. A link mirrors the tickets as the issues of a GitHub repository, and brings
        issues and their changes back.
      </p>
      <div class="fields">
        {linkFields(text).map((field) => (
          <LinkRow
            key={field}
            field={field}
            value={linkText(text, field)}
            problems={problems.get(field)}
            // A link under way takes what was sent, not what is typed since.
            disabled={busy !== null || question !== null}
            onEdit={(value) => edit(field, value)}
          />
        ))}
      </div>
      {failed !== null && (
        <p role="alert" class="problem">
          {failed}
        </p>
      )}
      {checked && (
        <pre class="would" role="status" data-testid="link-would">
          {wouldLines(check.would).join("\n")}
        </pre>
      )}
      <div class="run-actions">
        {question !== null ? (
          <Confirm
            label="Link"
            question={question.question}
            keep={() => setAsking(null)}
            act={() => link(question.request)}
          />
        ) : (
          <>
            <button type="button" disabled={busy !== null} onClick={dryRun}>
              {busy === "check" ? "Checking…" : "Dry run"}
            </button>
            <button
              type="button"
              class="primary"
              disabled={busy !== null || !checked}
              onClick={() => link(linkRequest(text))}
            >
              {busy === "link" ? "Linking…" : "Link"}
            </button>
            {!checked && <span class="muted">Link comes after a dry run of these settings.</span>}
          </>
        )}
      </div>
    </div>
  );
}

function LinkRow({
  field,
  value,
  problems,
  disabled,
  onEdit,
}: {
  field: LinkField;
  value: string;
  problems: readonly string[] | undefined;
  disabled: boolean;
  onEdit: (value: string) => void;
}) {
  const id = `link-${field}`;
  const { label, hint, choices } = LINK_FIELD_INFO[field];
  return (
    <FormRow id={id} label={label} problems={problems}>
      {choices === undefined ? (
        <input
          id={id}
          type="text"
          value={value}
          placeholder={hint}
          spellcheck={false}
          disabled={disabled}
          onInput={(event) => onEdit(event.currentTarget.value)}
        />
      ) : (
        <select
          id={id}
          value={value}
          disabled={disabled}
          onChange={(event) => onEdit(event.currentTarget.value)}
        >
          {choices.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.name}
            </option>
          ))}
        </select>
      )}
    </FormRow>
  );
}

// ── Conflicts and Accept, on the Issue line and in the inbox ─────────────────

export interface TicketActionProps extends ActionProps {
  /** The ticket's key. */
  ticket: string;
}

/** Each waiting field with both values, and whose to keep (§14.5). */
export function Conflicts({
  ticket,
  conflicts,
  onMessage,
  reload,
  onSessionEnded,
}: TicketActionProps & { conflicts: Parameters<typeof conflictViews>[0] }) {
  const [busy, setBusy] = useState(false);
  const views = conflictViews(conflicts);
  if (views.length === 0) return null;
  const resolve = async (field: string, take: Take) => {
    setBusy(true);
    try {
      await post(resolvePath(ticket), { field, take });
      onMessage(resolveDone(ticket, field, take));
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      onMessage(resolveFailed(ticket, field, error));
    } finally {
      setBusy(false);
    }
    await reload();
  };
  return (
    <ul class="sync-conflicts" data-testid="sync-conflicts">
      {views.map((view) => (
        <li key={view.field} data-field={view.field}>
          <strong>{view.label}</strong>
          <ConflictValues view={view} />
          <span class="run-actions">
            {TAKES.map((take) => (
              <button
                key={take}
                type="button"
                disabled={busy}
                aria-label={`${TAKE_LABELS[take]} ${view.field}`}
                onClick={() => resolve(view.field, take)}
              >
                {TAKE_LABELS[take]}
              </button>
            ))}
          </span>
        </li>
      ))}
    </ul>
  );
}

function ConflictValues({ view }: { view: ConflictView }) {
  if (view.diff === null) {
    return (
      <span class="conflict-values">
        <span>
          <span class="muted">Board:</span> {view.board}
        </span>
        <span>
          <span class="muted">GitHub:</span> {view.github}
        </span>
      </span>
    );
  }
  return (
    <div class="body-diff">
      <p class="muted">{DIFF_LEGEND}</p>
      <pre>
        {view.diff.map((line, i) => (
          <span key={i} class={`diff-${line.kind}`}>
            {line.mark} {line.text}
            {"\n"}
          </span>
        ))}
      </pre>
    </div>
  );
}

export function Accept({ ticket, onMessage, reload, onSessionEnded }: TicketActionProps) {
  const [busy, setBusy] = useState(false);
  const accept = async () => {
    setBusy(true);
    try {
      await post(acceptPath(ticket));
      onMessage(acceptDone(ticket));
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      onMessage(acceptFailed(ticket, error));
    } finally {
      setBusy(false);
    }
    await reload();
  };
  return (
    <div class="run-actions sync-accept" data-testid="accept">
      <span class="muted">{ACCEPT_NOTE}</span>
      <button type="button" disabled={busy} onClick={accept} aria-label={`Accept ${ticket}`}>
        {ACCEPT_LABEL}
      </button>
    </div>
  );
}

// ── The ticket's Issue line ──────────────────────────────────────────────────

/** The Issue line of the Details tab (§3.1). */
export function IssueField({
  detail,
  reload,
  onSessionEnded,
}: {
  detail: TicketDetail;
  reload: () => Promise<void>;
  onSessionEnded: () => void;
}) {
  const [message, setMessage] = useState<SyncMessage | null>(null);
  const line = issueLine(detail);
  if (line === null) return null;
  const actions = { ticket: detail.ticket.key, onMessage: setMessage, reload, onSessionEnded };
  return (
    <div class="field" data-testid="issue">
      <span class="label">Issue</span>
      <div class="field-input">
        <span>
          {line.issue !== null && (
            <a href={line.issue.url} target="_blank" rel="noopener noreferrer" class="readonly">
              {line.issue.label}
            </a>
          )}{" "}
          <span class="hint">{line.summary}</span>
        </span>
        <RunActionNote message={message} />
        {line.accept && <Accept {...actions} />}
        <Conflicts {...actions} conflicts={detail.sync?.conflicts} />
        {line.notes.map((note) => (
          <span key={note} class="hint">
            {note}
          </span>
        ))}
        {line.outside.length > 0 && (
          <span class="hint">
            Relates to{" "}
            {line.outside.map(({ url, label }, i) => (
              <>
                {i > 0 && ", "}
                <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                  {label}
                </a>
              </>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}
