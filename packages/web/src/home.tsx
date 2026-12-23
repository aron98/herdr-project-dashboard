/**
 * Home (§3.4): the pulse rows (§3.1 Level 0) above the inbox (§3.1 Level 1).
 * The start page on phones. `?project=` filters the inbox to one project, as
 * the pulse drawer's `⚑` does.
 */
import type { Pulse } from "@herdr-board/core";
import { inboxRunActions } from "@herdr-board/core/run-actions";
import { useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";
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
import { rowView, STATE_LABELS } from "./pulse.ts";
import { boardPath, homePath } from "./routes.ts";
import { type RunActionMessage, RunActionNote, RunActions } from "./run-actions.tsx";

export interface HomeProps {
  pulse: Pulse | null;
  inbox: InboxEntry[] | null;
  /** Why the last load failed, if it did; the last data stays shown. */
  error: string | null;
  /** The project the inbox is filtered to. */
  project: string | null;
  now: Date;
  /** Reload after a change made here. */
  reload: () => void;
  /** The session expired: back to sign-in. */
  onSessionEnded: () => void;
}

export function Home({ pulse, inbox, error, project, now, reload, onSessionEnded }: HomeProps) {
  return (
    <div class="home">
      {error && (
        <p role="alert" class="problem">
          {error}
        </p>
      )}
      <PulseRows pulse={pulse} now={now} />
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

function PulseRows({ pulse, now }: { pulse: Pulse | null; now: Date }) {
  return (
    <section class="pulse" aria-labelledby="pulse-heading">
      <h1 id="pulse-heading">Projects</h1>
      {pulse === null && <p class="muted">Loading…</p>}
      {pulse !== null && pulse.rows.length === 0 && (
        <p class="muted">
          No projects yet. Add one with <code>board project add</code>.
        </p>
      )}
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
                <span class="why">{why(item)}</span>
                <span class="age">{age(item.since, now)}</span>
                <span class="actions">
                  <a href={openPath(item)}>Open</a>
                  {agent !== null && <a href={agent}>Go to agent</a>}
                  {isDismissible(item.kind) && (
                    <button type="button" onClick={() => dismiss(item.id)}>
                      Dismiss
                    </button>
                  )}
                </span>
                {runActions.length > 0 && typeof item.run === "string" && (
                  <RunActions
                    run={item.run}
                    subject={subject(item)}
                    actions={runActions}
                    restartSets={item.restart_sets}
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
