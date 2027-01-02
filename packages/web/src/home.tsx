/**
 * Home (§3.4): the pulse rows (§3.1 Level 0) above the inbox (§3.1 Level 1).
 * With an account pool, the accounts marked after a usage limit stand above
 * the rows (§7.11), and Pause everything below them (§7.1). The start page on phones. `?project=` filters the inbox to one project, as
 * the pulse drawer's `⚑` does.
 */
import type { AccountsView, Pulse } from "@herdr-board/core";
import {
  ACCOUNTS_PATH,
  earliestReset,
  markedAccounts,
  waitLines,
} from "@herdr-board/core/account-views";
import { inboxRunActions } from "@herdr-board/core/run-actions";
import { offersAccept } from "@herdr-board/core/view-actions";
import { useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";
import { EndWaitingChat } from "./chat.tsx";
import { Elevation } from "./elevation.tsx";
import {
  age,
  agentLink,
  dismissPath,
  GLYPHS,
  type InboxEntry,
  isDismissible,
  openPath,
  subject,
  tone,
  why,
} from "./inbox.ts";
import { askForNotifications, notificationPermission } from "./notify.ts";
import { PauseControl } from "./projects.tsx";
import { rowView, STATE_LABELS } from "./pulse.ts";
import { useResource } from "./resource.ts";
import {
  ACCOUNTS_SECTION_PATH,
  boardPath,
  chatPagePath,
  homePath,
  NEW_PROJECT_PATH,
  ticketPath,
} from "./routes.ts";
import { type RunActionMessage, RunActionNote, RunActions } from "./run-actions.tsx";
import { Accept, Conflicts } from "./sync.tsx";

export interface HomeProps {
  pulse: Pulse | null;
  inbox: InboxEntry[] | null;
  /** Why the last load failed, if it did; the last data stays shown. */
  error: string | null;
  /** The project the inbox is filtered to. */
  project: string | null;
  now: Date;
  /** Goes up with every change of the feed; 0 until its hello. */
  revision: number;
  /** Reload after a change made here. */
  reload: () => void;
  /** The session expired: back to sign-in. */
  onSessionEnded: () => void;
}

export function Home({
  pulse,
  inbox,
  error,
  project,
  now,
  revision,
  reload,
  onSessionEnded,
}: HomeProps) {
  const accounts = useResource<AccountsView>(ACCOUNTS_PATH, revision, onSessionEnded);
  return (
    <div class="home">
      {error && (
        <p role="alert" class="problem">
          {error}
        </p>
      )}
      <PulseRows
        pulse={pulse}
        accounts={accounts.data}
        now={now}
        reload={reload}
        onSessionEnded={onSessionEnded}
      />
      <InboxList
        items={inbox}
        project={project}
        now={now}
        reload={reload}
        onSessionEnded={onSessionEnded}
      />
      <NotificationsOffer />
    </div>
  );
}

function PulseRows({
  pulse,
  accounts,
  now,
  reload,
  onSessionEnded,
}: {
  pulse: Pulse | null;
  accounts: AccountsView | null;
  now: Date;
  reload: () => void;
  onSessionEnded: () => void;
}) {
  const marked = markedAccounts(accounts, now);
  return (
    <section class="pulse" aria-labelledby="pulse-heading">
      <h1 id="pulse-heading">Projects</h1>
      {marked.length > 0 && (
        <a class="pulse-accounts" href={ACCOUNTS_SECTION_PATH} data-testid="pulse-accounts">
          <strong>Accounts</strong>
          {marked.map((account) => (
            <span key={account.name}>{account.text}</span>
          ))}
        </a>
      )}
      {pulse === null && <p class="muted">Loading…</p>}
      {pulse !== null && pulse.rows.length === 0 && <p class="muted">No projects yet.</p>}
      {pulse !== null && pulse.rows.length > 0 && (
        <ul class="pulse-rows" data-testid="pulse">
          {pulse.rows.map((row) => {
            const view = rowView(row, now);
            return (
              <li
                key={view.project}
                class={`pulse-row state-${view.state}`}
                data-testid={`pulse-${view.project}`}
              >
                <span class="dot" title={STATE_LABELS[view.state]}>
                  <span class="visually-hidden">{STATE_LABELS[view.state]}</span>
                </span>
                <a class="project" href={boardPath(view.project)}>
                  {view.project}
                </a>
                <span class="progress">
                  <span class="bar-track">
                    <span class="bar-fill" style={{ width: `${Math.round(view.fill * 100)}%` }} />
                  </span>
                  <span class="percent">{view.percent}</span>
                </span>
                <span class="counts">
                  <a
                    class={`count inbox-count${view.inbox > 0 ? " some" : ""}`}
                    href={homePath(view.project)}
                    title="Open inbox items"
                  >
                    ⚑ {view.inbox}
                  </a>
                  <span
                    class={`count running${view.running > 0 ? " some" : ""}`}
                    title="Agent runs"
                  >
                    ● {view.running}
                  </span>
                  {view.blocked > 0 && (
                    <span class="count blocked" title="Blocked tickets">
                      ⛔ {view.blocked}
                    </span>
                  )}
                  {view.schedule && <span class="count schedule">{view.schedule}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <div class="pulse-actions">
        <a href={NEW_PROJECT_PATH}>New project</a>
        {pulse !== null && pulse.rows.length > 0 && (
          <PauseControl
            project={null}
            paused={pulse.paused}
            reload={reload}
            onSessionEnded={onSessionEnded}
          />
        )}
      </div>
    </section>
  );
}

interface InboxListProps {
  items: InboxEntry[] | null;
  project: string | null;
  now: Date;
  reload: () => void;
  onSessionEnded: () => void;
}

function InboxList({ items, project, now, reload, onSessionEnded }: InboxListProps) {
  const [problem, setProblem] = useState<string | null>(null);
  // What the last run action did: it stays after its item has gone.
  const [acted, setActed] = useState<RunActionMessage | null>(null);
  const shown = items?.filter((item) => project === null || item.project === project) ?? null;
  const dismiss = async (id: string) => {
    setProblem(null);
    try {
      await post(dismissPath(id));
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      // An item no longer open has gone already: the reload shows that.
      if (!(error instanceof ApiFailure && error.status === 404)) {
        setProblem(error instanceof Error ? error.message : String(error));
      }
    }
    reload();
  };
  return (
    <section class="inbox" aria-labelledby="inbox-heading">
      <div class="section-head">
        <h2 id="inbox-heading">
          Inbox{project !== null && <span class="filter"> · {project}</span>}
          {shown !== null && <span class="total"> ⚑ {shown.length}</span>}
        </h2>
        {project !== null && (
          <a class="show-all" href={homePath()}>
            All projects
          </a>
        )}
      </div>
      {problem && (
        <p role="alert" class="problem">
          {problem}
        </p>
      )}
      <RunActionNote message={acted} />
      {shown === null && <p class="muted">Loading…</p>}
      {shown !== null && shown.length === 0 && <p class="muted">Nothing waits on you.</p>}
      {shown !== null && shown.length > 0 && (
        <ul class="inbox-items" data-testid="inbox">
          {shown.map((item) => {
            const agent = agentLink(item);
            const runActions = inboxRunActions(item);
            return (
              <li key={item.id} class={`inbox-item tone-${tone(item.kind)}`} data-kind={item.kind}>
                <span class="glyph" aria-hidden="true">
                  {GLYPHS[item.kind] ?? "•"}
                </span>
                <a class="subject" href={openPath(item)}>
                  {subject(item)}
                </a>
                <span class="title">{item.title ?? ""}</span>
                <span class="why">{why(item, now)}</span>
                <span class="age">
                  {item.paused && <span class="paused">⏸ paused </span>}
                  {age(item.since, now)}
                </span>
                <span class="actions">
                  <a href={openPath(item)}>Open</a>
                  {agent !== null && <a href={agent}>Go to agent</a>}
                  {isDismissible(item.kind) && (
                    <button type="button" onClick={() => dismiss(item.id)}>
                      Dismiss
                    </button>
                  )}
                </span>
                {item.kind === "accounts_exhausted" && (
                  <Waiting
                    item={item}
                    now={now}
                    onMessage={setActed}
                    reload={reload}
                    onSessionEnded={onSessionEnded}
                  />
                )}
                {runActions.length > 0 && typeof item.run === "string" && (
                  <RunActions
                    run={item.run}
                    subject={subject(item)}
                    hasTicket={item.ticket !== null}
                    actions={runActions}
                    restartSets={item.restart_sets}
                    onMessage={setActed}
                    reload={reload}
                    onSessionEnded={onSessionEnded}
                  />
                )}
                {item.kind === "sync_conflict" && item.ticket !== null && (
                  <Conflicts
                    ticket={item.ticket}
                    conflicts={item.conflicts}
                    onMessage={setActed}
                    reload={reload}
                    onSessionEnded={onSessionEnded}
                  />
                )}
                {offersAccept(item) && item.ticket !== null && (
                  <Accept
                    ticket={item.ticket}
                    onMessage={setActed}
                    reload={reload}
                    onSessionEnded={onSessionEnded}
                  />
                )}
                {item.elevation !== undefined && item.ticket !== null && (
                  <Elevation
                    ticket={item.ticket}
                    view={item.elevation}
                    onMessage={setActed}
                    reload={reload}
                    onSessionEnded={onSessionEnded}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * What an `accounts_exhausted` item lists (§3.1): the earliest reset and
 * each thing that waits, opening its ticket or chat; a planning run, which
 * has neither, offers Cancel run here, and a chat End chat (§9.3).
 */
function Waiting({
  item,
  now,
  onMessage,
  reload,
  onSessionEnded,
}: {
  item: InboxEntry;
  now: Date;
  onMessage: (message: RunActionMessage) => void;
  reload: () => void;
  onSessionEnded: () => void;
}) {
  return (
    <div class="waiting" data-testid="accounts-waiting">
      <p class="muted">{earliestReset(item, now)}</p>
      <ul>
        {waitLines(item, now).map((line) => (
          <li key={line.id}>
            {line.chat !== null ? (
              <a class="subject" href={chatPagePath(projectOf(item, line.chat), line.chat)}>
                {line.subject}
              </a>
            ) : line.ticket === null ? (
              <span class="subject">{line.subject}</span>
            ) : (
              <a class="subject" href={ticketPath(line.ticket, line.tab)}>
                {line.subject}
              </a>
            )}
            {line.title !== "" && <span>{line.title}</span>}
            <span class="muted">{line.text}</span>
            {line.chat !== null && (
              <EndWaitingChat
                chat={{
                  id: line.chat,
                  project: projectOf(item, line.chat),
                  title: line.title || line.subject,
                }}
                onMessage={onMessage}
                reload={reload}
                onSessionEnded={onSessionEnded}
              />
            )}
            {line.cancel !== null && (
              <RunActions
                run={line.cancel}
                subject={line.subject}
                hasTicket={line.ticket !== null}
                actions={["cancel"]}
                onMessage={onMessage}
                reload={reload}
                onSessionEnded={onSessionEnded}
              />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The project of a chat an `accounts_exhausted` item lists. */
function projectOf(item: InboxEntry, chat: string): string {
  return item.waiting?.find((wait) => wait.chat === chat)?.project ?? "";
}

/** Offers browser notifications over HTTPS until the person answers (§3.4). */
function NotificationsOffer() {
  const [permission, setPermission] = useState(notificationPermission());
  if (permission !== "default") return null;
  return (
    <p class="notifications-offer">
      <button type="button" onClick={async () => setPermission(await askForNotifications())}>
        Turn on notifications
      </button>{" "}
      <span class="muted">for new items while this page is open.</span>
    </p>
  );
}
