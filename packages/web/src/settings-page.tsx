/**
 * Settings (§3.4): the engine's status (`/v1/health`), the nodes and their
 * reachability (`/v1/nodes`), and signing out. The status follows the change
 * feed; the nodes are checked when the page opens and with **Check again**,
 * since each `GET /v1/nodes` asks herdr-core afresh for reachability (§13.3).
 */
import type { Health } from "@herdr-board/core";
import { useCallback, useEffect, useState } from "preact/hooks";
import { useResource } from "./resource.ts";
import { healthView, type NodesAnswer, nodeRows, when } from "./settings.ts";

export interface SettingsPageProps {
  revision: number;
  now: Date;
  onSessionEnded: () => void;
  signOut: () => Promise<void>;
}

export function SettingsPage({ revision, now, onSessionEnded, signOut }: SettingsPageProps) {
  // A node check changes the status's unreachable nodes but isn't a change in
  // the feed: the status loads again after each one.
  const [checks, setChecks] = useState(0);
  const onChecked = useCallback(() => setChecks((n) => n + 1), []);
  return (
    <div class="settings">
      <h1>Settings</h1>
      <Engine revision={revision + checks} now={now} onSessionEnded={onSessionEnded} />
      <Nodes now={now} onSessionEnded={onSessionEnded} onChecked={onChecked} />
      <SignOut signOut={signOut} />
    </div>
  );
}

function Engine({
  revision,
  now,
  onSessionEnded,
}: {
  revision: number;
  now: Date;
  onSessionEnded: () => void;
}) {
  const { data, error, reload } = useResource<Health>("/v1/health", revision, onSessionEnded);
  const view = data === null ? null : healthView(data, now);
  return (
    <section aria-labelledby="engine-heading" data-testid="engine">
      <h2 id="engine-heading">Engine</h2>
      {error && (
        <p role="alert" class="problem">
          {error.message}{" "}
          <button type="button" onClick={reload}>
            Try again
          </button>
        </p>
      )}
      {view === null && !error && <p class="muted">Loading…</p>}
      {view !== null && (
        <>
          <p class={`status tone-${view.tone}`} data-testid="engine-status">
            <span class="dot" aria-hidden="true" />
            {view.status}
          </p>
          <dl class="facts">
            <dt>Version</dt>
            <dd>{view.version}</dd>
            <dt>Running since</dt>
            <dd>{view.since}</dd>
            <dt>Nodes</dt>
            <dd>{view.nodes}</dd>
          </dl>
          {view.problems.length > 0 && (
            <>
              <h3>Problems</h3>
              <ul class="problems" data-testid="engine-problems">
                {view.problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

function Nodes({
  now,
  onSessionEnded,
  onChecked,
}: {
  now: Date;
  onSessionEnded: () => void;
  onChecked: () => void;
}) {
  // A new check only on request: every `GET /v1/nodes` asks herdr-core. It
  // starts at 1, so the section loads on open without waiting for the feed
  // (a resource at 0 waits for the feed's hello).
  const [check, setCheck] = useState(1);
  const { data, error } = useResource<NodesAnswer>("/v1/nodes", check, onSessionEnded);
  useEffect(() => {
    if (data !== null) onChecked();
  }, [data, onChecked]);
  const rows = data === null ? null : nodeRows(data);
  return (
    <section aria-labelledby="nodes-heading" data-testid="nodes">
      <h2 id="nodes-heading">Nodes</h2>
      {error?.status === 404 ? (
        <p class="muted">This engine doesn't check nodes.</p>
      ) : (
        error && (
          <p role="alert" class="problem">
            {error.message}
          </p>
        )
      )}
      {rows === null && !error && <p class="muted">Checking…</p>}
      {data !== null && rows !== null && (
        <>
          <p class="muted">
            Checked {when(data.checked_at, now)}.{" "}
            {data.running_agents_error && (
              <span>Running agents couldn't be counted: {data.running_agents_error}</span>
            )}
          </p>
          <ul class="nodes">
            {rows.map((row) => (
              <li key={row.node} class={`node tone-${row.tone}`} data-testid={`node-${row.node}`}>
                <div class="node-head">
                  <span class="dot" aria-hidden="true" />
                  <strong class="node-name">{row.node}</strong>
                  <span class="node-state">{row.state}</span>
                </div>
                <div class="muted">
                  {row.roles} · {row.agents}
                  {row.machine && <> · machine {row.machine}</>}
                </div>
                {row.message && <div class="node-message">{row.message}</div>}
              </li>
            ))}
          </ul>
        </>
      )}
      {error?.status !== 404 && (
        <button type="button" onClick={() => setCheck((n) => n + 1)}>
          Check again
        </button>
      )}
    </section>
  );
}

function SignOut({ signOut }: { signOut: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <section aria-labelledby="session-heading">
      <h2 id="session-heading">Session</h2>
      <p class="muted">
        Signing out ends this browser's session. The human token stays valid; sign in again with it.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await signOut();
          setBusy(false);
        }}
      >
        Sign out of this browser
      </button>
    </section>
  );
}
