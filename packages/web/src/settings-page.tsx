/**
 * Settings (§3.4): the engine's status (`/v1/health`), the global settings
 * of `config.toml` (§12.5: the engine's own, `[review]`, `[inbox.weights]`,
 * the nodes, the agent profiles, the account pool and the permission sets),
 * the nodes' reachability (`/v1/nodes`), the accounts' usage-limit marks
 * (`/v1/accounts`, §7.11), and signing out. The status and the settings follow the
 * change feed; the nodes are read when the page opens and after a save,
 * since each `GET /v1/nodes` asks herdr-core afresh for reachability, and
 * **Check now** checks each of them, readiness included (§13.3). The form is built from
 * `GET /v1/settings/schema`, its sections in the order of need, with a
 * search over them (`settings-guide.tsx`).
 */
import type { Health, PermissionSetView, SettingInfo } from "@herdr-board/core";
import { type SettingSection, settingSections } from "@herdr-board/core/settings-layout";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { AccountsSection } from "./accounts.tsx";
import { post } from "./api.ts";
import { useResource } from "./resource.ts";
import { healthView, type NodesAnswer, nodeRows, when } from "./settings.ts";
import { Field, RestartNotices, SaveBar, Section, useSettingsEditor } from "./settings-editor.tsx";
import { nodeFields, permissionFields, profileFields } from "./settings-form.ts";
import {
  Advanced,
  Found,
  foundSections,
  SearchField,
  SectionGuide,
  SettingsSearch,
} from "./settings-guide.tsx";
import { NamedTables } from "./settings-sections.tsx";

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
  // A saved change of the nodes checks them: the list loads again.
  const [nodeEdits, setNodeEdits] = useState(0);
  const editor = useSettingsEditor({
    file: "global",
    path: "/v1/settings",
    revision,
    onSessionEnded,
    onSaved: (answer) => {
      if (answer.changes.some((c) => c.setting.startsWith("nodes."))) setNodeEdits((n) => n + 1);
    },
  });
  // The schema doesn't change while the engine runs: loaded once.
  const schema = useResource<{ settings: SettingInfo[] }>(
    "/v1/settings/schema",
    revision > 0 ? 1 : 0,
    onSessionEnded,
  );
  // Which projects pre-approve each set, for the confirmation of a change to it.
  const sets = useResource<{ sets: PermissionSetView[] }>(
    "/v1/permissions",
    revision,
    onSessionEnded,
  );
  const fields = schema.data?.settings ?? null;
  const sections = useMemo(() => settingSections(fields ?? [], "global"), [fields]);
  const [text, setText] = useState("");
  const query = text.trim();
  const shown = new Set(foundSections(sections, query, editor).map((s) => s.id));
  const loaded = editor.data !== null && fields !== null;
  const field = (info: SettingInfo) => (
    <Field key={info.setting} editor={editor} info={info} path={info.setting} />
  );
  /** A section's content: what it is for, its plain settings, and its tables. */
  const content = (section: SettingSection) => {
    if (editor.data === null || fields === null) return null;
    const guide = (
      <SectionGuide file="global" section={section} effective={editor.data.effective} />
    );
    const plain = section.settings.filter((info) => !info.setting.includes("<name>"));
    switch (section.id) {
      case "nodes":
        return (
          <Nodes
            revision={revision}
            now={now}
            onSessionEnded={onSessionEnded}
            onChecked={onChecked}
            refresh={nodeEdits}
            guide={guide}
          >
            <Section id="node-settings" title="Node settings">
              <div class="fields">{plain.map(field)}</div>
              <NamedTables
                editor={editor}
                section="nodes"
                noun="node"
                fields={nodeFields(fields, "global")}
                fresh={{ roles: ["worker"] }}
              />
            </Section>
          </Nodes>
        );
      case "accounts":
        return (
          <AccountsSection
            revision={revision}
            now={now}
            editor={editor}
            fields={fields}
            onSessionEnded={onSessionEnded}
          >
            {guide}
          </AccountsSection>
        );
      case "advanced":
        return <Advanced section={section} editor={editor} field={field} />;
      default:
        return (
          <Section id={section.id} title={section.title}>
            {guide}
            {plain.length > 0 && <div class="fields">{plain.map(field)}</div>}
            {section.id === "profiles" && (
              <NamedTables
                editor={editor}
                section="agents"
                noun="profile"
                fields={profileFields(fields, "global")}
                fresh={{}}
              />
            )}
            {section.id === "permissions" && (
              <NamedTables
                editor={editor}
                section="permissions"
                noun="permission set"
                fields={permissionFields(fields)}
                fresh={{}}
              />
            )}
          </Section>
        );
    }
  };
  return (
    <SettingsSearch.Provider value={query}>
      <div class="settings">
        <h1>Settings</h1>
        {loaded && <SearchField text={text} onText={setText} found={shown.size > 0} />}
        <Found when={query === ""}>
          <Engine revision={revision + checks} now={now} onSessionEnded={onSessionEnded} />
        </Found>
        {editor.data && <RestartNotices pending={editor.data.restart_pending} />}
        {editor.error && editor.data === null ? (
          <p role="alert" class="problem" data-testid="settings-error">
            {editor.error.message}
          </p>
        ) : loaded ? (
          <p class="muted">
            Saved to <code>{editor.data?.file}</code>; edits by hand work too.
          </p>
        ) : (
          <p class="muted">Loading the settings…</p>
        )}
        {sections.map((section) => (
          <Found key={section.id} when={shown.has(section.id)}>
            {content(section)}
          </Found>
        ))}
        {!loaded && editor.error !== null && (
          // The nodes and the accounts' marks are there to see even so.
          <>
            <Nodes
              revision={revision}
              now={now}
              onSessionEnded={onSessionEnded}
              onChecked={onChecked}
              refresh={nodeEdits}
            />
            <AccountsSection
              revision={revision}
              now={now}
              editor={editor}
              fields={fields}
              onSessionEnded={onSessionEnded}
            />
          </>
        )}
        <Found when={query === ""}>
          <SignOut signOut={signOut} />
        </Found>
        <SaveBar
          editor={editor}
          approvedBy={(set) => sets.data?.sets.find((s) => s.name === set)?.approved_by ?? []}
        />
      </div>
    </SettingsSearch.Provider>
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
            {view.updates !== null && (
              <>
                <dt>Updates</dt>
                <dd data-testid="engine-updates">{view.updates}</dd>
              </>
            )}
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
  revision,
  now,
  onSessionEnded,
  onChecked,
  refresh,
  guide,
  children,
}: {
  revision: number;
  now: Date;
  onSessionEnded: () => void;
  onChecked: () => void;
  /** Goes up when a saved change checks nodes. */
  refresh: number;
  /** What the section is for. */
  guide?: ComponentChildren;
  /** The nodes' settings. */
  children?: ComponentChildren;
}) {
  // A new check only on request: every `GET /v1/nodes` asks herdr-core. It
  // starts at 1, so the section loads on open without waiting for the feed
  // (a resource at 0 waits for the feed's hello).
  const [check, setCheck] = useState(1);
  const { data, error } = useResource<NodesAnswer>("/v1/nodes", check + refresh, onSessionEnded);
  useEffect(() => {
    if (data !== null) onChecked();
  }, [data, onChecked]);
  // While a node is being checked, the feed's `nodes` change when the check
  // ends loads the list again (§13.3).
  const pending = data?.nodes.some((node) => node.check_pending) ?? false;
  const seen = useRef(revision);
  useEffect(() => {
    if (revision === seen.current) return;
    seen.current = revision;
    if (pending) setCheck((n) => n + 1);
  }, [revision, pending]);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const checkNow = async () => {
    setChecking(true);
    setProblem(null);
    try {
      await post("/v1/nodes/check");
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
    // The list then reads what the check found, or, signed out, says so.
    setCheck((n) => n + 1);
    setChecking(false);
  };
  const rows = data === null ? null : nodeRows(data);
  return (
    <section aria-labelledby="nodes-heading" data-testid="nodes">
      <h2 id="nodes-heading">Nodes</h2>
      {guide}
      {error?.status === 404 ? (
        <p class="muted">This engine doesn't check nodes.</p>
      ) : (
        error && (
          <p role="alert" class="problem">
            {error.message}
          </p>
        )
      )}
      {problem && (
        <p role="alert" class="problem">
          Not checked: {problem}
        </p>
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
                {row.problems.length > 0 && (
                  <ul class="node-problems">
                    {row.problems.map((problem) => (
                      <li key={problem}>{problem}</li>
                    ))}
                  </ul>
                )}
                {row.hint && <div class="node-message muted">{row.hint}</div>}
              </li>
            ))}
          </ul>
        </>
      )}
      {error?.status !== 404 && (
        <button type="button" disabled={checking} onClick={checkNow}>
          {checking ? "Checking…" : "Check now"}
        </button>
      )}
      {children}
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
