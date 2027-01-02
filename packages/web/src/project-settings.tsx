/**
 * Project settings (§3.4, §12.5): a project's `project.toml`, its clones,
 * its own agent profiles and its issue sync (`sync.tsx`) included, in
 * sections by need with a search over them (`settings-guide.tsx`). Each field says
 * where its effective value comes from (built-in, `config.toml` or
 * `project.toml`) and can set or clear the project's own value. The `slug` and `key_prefix` stay as they are.
 */
import type { SettingInfo } from "@herdr-board/core";
import { isSettingsTable } from "@herdr-board/core/settings-editor";
import { type SettingSection, settingSections } from "@herdr-board/core/settings-layout";
import { useCallback, useMemo, useState } from "preact/hooks";
import { useResource } from "./resource.ts";
import { SYNC_SECTION } from "./routes.ts";
import { Field, RestartNotices, SaveBar, Section, useSettingsEditor } from "./settings-editor.tsx";
import { nodeFields, profileFields, type SettingsAnswer } from "./settings-form.ts";
import {
  Advanced,
  Found,
  foundSections,
  SearchField,
  SectionGuide,
  SettingsSearch,
} from "./settings-guide.tsx";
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
  const sections = useMemo(() => settingSections(fields ?? [], "project"), [fields]);
  const [text, setText] = useState("");
  const query = text.trim();
  const shown = new Set(
    foundSections(sections, query, editor, { nodes: nodeNames }).map((s) => s.id),
  );
  const field = (info: SettingInfo) => (
    <Field
      key={info.setting}
      editor={editor}
      info={info}
      path={info.setting}
      // The slug isn't in project.toml: it is the folder's name.
      {...(info.setting === "slug" ? { fallback: project } : {})}
    />
  );
  /** A section's content: what it is for, its plain settings, and its tables. */
  const content = (section: SettingSection) => {
    if (data === null || fields === null) return null;
    const guide = <SectionGuide file="project" section={section} effective={data.effective} />;
    // A linked project's repository doesn't change (§14.1): its status names it.
    const plain = section.settings.filter(
      (info) => !info.setting.includes("<name>") && info.setting !== "sync.repo",
    );
    const rows = plain.length > 0 && <div class="fields">{plain.map(field)}</div>;
    if (section.id === SYNC_SECTION) {
      return (
        <SyncSection
          project={project}
          revision={revision}
          onSessionEnded={onSessionEnded}
          onDirty={setLinking}
          onUnlinked={dropSyncEdits}
          guide={guide}
        >
          {rows}
        </SyncSection>
      );
    }
    if (section.id === "advanced") {
      return <Advanced section={section} editor={editor} field={field} />;
    }
    return (
      <Section id={section.id} title={section.title}>
        {guide}
        {rows}
        {section.id === "nodes" && clone && (
          <Clones editor={editor} info={clone} nodes={nodeNames} />
        )}
        {section.id === "profiles" && (
          <NamedTables
            editor={editor}
            section="agents"
            noun="profile"
            fields={profileFields(fields, "project")}
            fresh={{}}
          />
        )}
      </Section>
    );
  };
  return (
    <SettingsSearch.Provider value={query}>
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
              Saved to <code>{data.file}</code>; edits by hand work too. A setting not set here
              comes from <code>config.toml</code> or the built-in default.
            </p>
            <RestartNotices pending={data.restart_pending} />
            <SearchField text={text} onText={setText} found={shown.size > 0} />
            {sections.map((section) => (
              <Found key={section.id} when={shown.has(section.id)}>
                {content(section)}
              </Found>
            ))}
          </>
        )}
        <SaveBar editor={editor} unsaved={linking ? `linking ${project}` : null} />
      </div>
    </SettingsSearch.Provider>
  );
}
