/**
 * Project settings (§3.4, §12.5): a project's `project.toml`, its
 * `[integrate]`, `[review]`, `[cleanup]` and `[placement]`, its clones and
 * its own agent profiles, its issue sync (`sync.tsx`), and pausing and
 * deleting it (`projects.tsx`). Each field says
 * where its effective value comes from (built-in, `config.toml` or
 * `project.toml`) and can set or clear the project's own value. The `slug` and `key_prefix` stay as they are.
 */
import type { RemovalResult, SettingInfo } from "@herdr-board/core";
import { isSettingsTable } from "@herdr-board/core/settings-editor";
import { useCallback, useState } from "preact/hooks";
import { DeletedProject, ProjectActions } from "./projects.tsx";
import { useResource } from "./resource.ts";
import { SYNC_SECTION } from "./routes.ts";
import { Field, RestartNotices, SaveBar, Section, useSettingsEditor } from "./settings-editor.tsx";
import { fieldGroups, nodeFields, profileFields, type SettingsAnswer } from "./settings-form.ts";
import { Clones, NamedTables } from "./settings-sections.tsx";
import { SyncSection } from "./sync.tsx";

export function ProjectSettingsPage({
  project,
  revision,
  onSessionEnded,
}: {
  project: string;
  revision: number;
  onSessionEnded: () => void;
}) {
  // Whether the link form holds edits (§14.6).
  const [linking, setLinking] = useState(false);
  const [deleted, setDeleted] = useState<RemovalResult | null>(null);
  const editor = useSettingsEditor({
    file: "project",
    path: `/v1/projects/${encodeURIComponent(project)}`,
    revision,
    onSessionEnded,
  });
  // Saved after Unlink, an edit of a `[sync]` setting would link the project again.
  const { drop } = editor;
  const dropSyncEdits = useCallback(() => drop("sync"), [drop]);
  const schema = useResource<{ settings: SettingInfo[] }>(
    "/v1/settings/schema",
    revision > 0 ? 1 : 0,
    onSessionEnded,
  );
  // The nodes a clone can be for: those config.toml declares.
  const global = useResource<SettingsAnswer>("/v1/settings", revision, onSessionEnded);
  const nodes = global.data?.effective.nodes;
  const nodeNames = isSettingsTable(nodes) ? Object.keys(nodes) : [];
  const fields = schema.data?.settings ?? null;
  const data = editor.data;
  const clone = fields ? nodeFields(fields, "project")[0] : undefined;
  // Its settings are gone: what is left is how to put it back.
  if (deleted?.project === project) return <DeletedProject result={deleted} />;
  return (
    <div class="settings">
      <h1>Settings of {project}</h1>
      {editor.error && data === null && (
        <p role="alert" class="problem" data-testid="settings-error">
          {editor.error.message}
        </p>
      )}
      {(data === null || fields === null) && !editor.error && (
        <p class="muted">Loading the settings…</p>
      )}
      {data !== null && fields !== null && (
        <>
          <p class="muted">
            Saved to <code>{data.file}</code>; edits by hand work too. A setting not set here comes
            from <code>config.toml</code> or the built-in default.
          </p>
          <RestartNotices pending={data.restart_pending} />
          {fieldGroups(fields, "project").map((group) => {
            // A linked project's repository doesn't change (§14.1): its status names it.
            const shown = group.fields.filter((info) => info.setting !== "sync.repo");
            const rows = (
              <div class="fields">
                {shown.map((info) => (
                  <Field
                    key={info.setting}
                    editor={editor}
                    info={info}
                    path={info.setting}
                    // The slug isn't in project.toml: it is the folder's name.
                    {...(info.setting === "slug" ? { fallback: project } : {})}
                  />
                ))}
              </div>
            );
            return group.id === SYNC_SECTION ? (
              <SyncSection
                key={group.id}
                project={project}
                revision={revision}
                onSessionEnded={onSessionEnded}
                onDirty={setLinking}
                onUnlinked={dropSyncEdits}
              >
                {rows}
              </SyncSection>
            ) : (
              <Section key={group.id} id={group.id} title={group.title}>
                {rows}
              </Section>
            );
          })}
          {clone && (
            <Section id="clones" title="Clones">
              <p class="muted">Where the repository is cloned on each node; empty for none.</p>
              <Clones editor={editor} info={clone} nodes={nodeNames} />
            </Section>
          )}
          <ProjectActions
            key={project}
            project={project}
            paused={data.paused}
            reload={editor.reload}
            onDeleted={setDeleted}
            onSessionEnded={onSessionEnded}
          />
          <Section id="profiles" title="Agent profiles">
            <p class="muted">
              A profile set here replaces the global or built-in one of the same name as a whole.
            </p>
            <NamedTables
              editor={editor}
              section="agents"
              noun="profile"
              fields={profileFields(fields, "project")}
              fresh={{}}
            />
          </Section>
        </>
      )}
      <SaveBar editor={editor} unsaved={linking ? `linking ${project}` : null} />
    </div>
  );
}
