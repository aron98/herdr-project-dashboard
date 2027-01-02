/**
 * How the settings pages guide a person (§3.4, §12.5): each section starts
 * with what it is for and what follows from its current state, **Advanced**
 * is closed until opened, and a search finds settings by name, explanation
 * or key. The sections and the words are the core's
 * (`@herdr-board/core/settings-layout`), which the mods show too.
 */
import type { SettingInfo, SettingsFile } from "@herdr-board/core";
import { problemsOf } from "@herdr-board/core/settings-editor";
import {
  type SettingSection,
  sectionMatches,
  sectionState,
  settingMatches,
} from "@herdr-board/core/settings-layout";
import { type ComponentChildren, createContext } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import type { SettingsEditor } from "./settings-editor.tsx";

/** What the person searches the page for; empty when they don't. */
export const SettingsSearch = createContext("");

/** Whether the page's search leaves a setting's field in: all do without one. */
export function useFinds(): (info: SettingInfo, path: string) => boolean {
  const query = useContext(SettingsSearch);
  return (info, path) => query === "" || settingMatches(info, path, query);
}

/** The search field, and that nothing was found. */
export function SearchField({
  text,
  onText,
  found,
}: {
  text: string;
  onText: (text: string) => void;
  found: boolean;
}) {
  return (
    <div class="settings-search">
      <input
        type="search"
        aria-label="Search the settings"
        placeholder="Search the settings"
        value={text}
        onInput={(event) => onText(event.currentTarget.value)}
      />
      {!found && (
        <p class="muted" role="status">
          No setting matches “{text.trim()}”.
        </p>
      )}
    </div>
  );
}

/** What a section is for, and what follows from its settings as they are in the file. */
export function SectionGuide({
  file,
  section,
  effective,
}: {
  file: SettingsFile;
  section: SettingSection;
  effective: unknown;
}) {
  const state = sectionState(file, section.id, effective);
  return (
    <div class="section-guide" data-testid={`guide-${section.id}`}>
      <p class="muted">{section.intro}</p>
      {state !== null && <p>{state}</p>}
    </div>
  );
}

/** The sections a search leaves on the page. */
export function foundSections(
  sections: readonly SettingSection[],
  query: string,
  editor: SettingsEditor,
  more: Readonly<Record<string, readonly string[]>> = {},
): SettingSection[] {
  if (query === "") return [...sections];
  const added: Record<string, string[]> = {};
  for (const unit of Object.keys(editor.edits)) {
    const [table, name] = unit.split(".");
    if (table !== undefined && name !== undefined) added[table] = [...(added[table] ?? []), name];
  }
  for (const [table, names] of Object.entries(more)) {
    added[table] = [...(added[table] ?? []), ...names];
  }
  return sections.filter((s) => sectionMatches(s, query, editor.data?.effective, added));
}

/**
 * A part of the page that is hidden while the search finds nothing in it;
 * it stays loaded, with what was typed into it.
 */
export function Found({ when, children }: { when: boolean; children: ComponentChildren }) {
  return (
    <div class="settings-part" hidden={!when}>
      {children}
    </div>
  );
}

/**
 * A fold that opens when it has an edit or a problem, and otherwise stays as
 * the person left it, so it doesn't fold shut when an edit is taken back.
 * While the person searches, it is open.
 */
export function Unfolding({
  open,
  children,
  ...attributes
}: {
  open: boolean;
  children: ComponentChildren;
  class?: string;
  "data-testid"?: string;
}) {
  const searching = useContext(SettingsSearch) !== "";
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) setShown(true);
  }, [open]);
  return (
    <details
      {...attributes}
      open={searching || shown}
      onToggle={(event) => {
        if (!searching) setShown(event.currentTarget.open);
      }}
    >
      {children}
    </details>
  );
}

/** The closed **Advanced** part: it opens for an edit or a problem of one of its settings. */
export function Advanced({
  section,
  editor,
  field,
}: {
  section: SettingSection;
  editor: SettingsEditor;
  field: (info: SettingInfo) => ComponentChildren;
}) {
  const finds = useFinds();
  const busy = section.settings.some(
    ({ setting }) =>
      Object.hasOwn(editor.edits, setting) || problemsOf(editor.problems, setting).length > 0,
  );
  return (
    <Unfolding class="settings-section" data-testid="section-advanced" open={busy}>
      <summary>
        <h2>{section.title}</h2>
      </summary>
      <div class="section-body">
        <SectionGuide file={editor.file} section={section} effective={editor.data?.effective} />
        {section.groups
          ?.filter((group) => group.settings.some((info) => finds(info, info.setting)))
          .map((group) => (
            <div key={group.id} class="fields" data-testid={`group-${group.id}`}>
              <h3>{group.title}</h3>
              {group.intro !== "" && <p class="muted">{group.intro}</p>}
              {group.settings.map(field)}
            </div>
          ))}
      </div>
    </Unfolding>
  );
}
