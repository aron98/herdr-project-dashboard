/**
 * Project settings (§3.4, §12.5): a project's `project.toml`, its
 * `[integrate]`, `[review]`, `[cleanup]` and `[placement]`, its clones and
 * its own agent profiles. Each field says where its effective value comes
 * from (built-in, `config.toml` or `project.toml`) and can set or clear the
 * project's own value. The `slug` and `key_prefix` stay as they are.
 */
import type { SettingInfo } from "@herdr-board/core";
import { isSettingsTable } from "@herdr-board/core/settings-editor";
import { ElevationNotes } from "./elevation.tsx";
import { useResource } from "./resource.ts";
import { Field, RestartNotices, SaveBar, Section, useSettingsEditor } from "./settings-editor.tsx";
import { fieldGroups, nodeFields, profileFields, type SettingsAnswer } from "./settings-form.ts";
import { Clones, NamedTables } from "./settings-sections.tsx";

export function ProjectSettingsPage({
  project,
  revision,
  onSessionEnded,
}: {
  project: string;
  revision: number;
  onSessionEnded: () => void;
}) {
  const editor = useSettingsEditor({
    file: "project",
    path: `/v1/projects/${encodeURIComponent(project)}`,
    revision,
    onSessionEnded,
  });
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
          <ElevationNotes refusal={null} marks={data.marks ?? []} />
          {fieldGroups(fields, "project").map((group) => (
            <Section key={group.id} id={group.id} title={group.title}>
              <div class="fields">
                {group.fields.map((info) => (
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
            </Section>
          ))}
          {clone && (
            <Section id="clones" title="Clones">
              <p class="muted">Where the repository is cloned on each node; empty for none.</p>
              <Clones editor={editor} info={clone} nodes={nodeNames} />
            </Section>
          )}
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
      <SaveBar editor={editor} />
    </div>
  );
}
