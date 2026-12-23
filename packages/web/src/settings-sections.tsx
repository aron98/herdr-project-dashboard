/**
 * The parts of the settings pages that hold named tables (§12.5): the agent
 * profiles (global and a project's), the nodes, accounts and permission sets of
 * `config.toml`, and a project's clones. A profile or node is written as a whole; each of its
 * settings is a field of its own.
 */
import type { SettingInfo } from "@herdr-board/core";
import { isSettingsTable, problemsOf, valueAt } from "@herdr-board/core/settings-editor";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { addedNames, Field, type SettingsEditor } from "./settings-editor.tsx";
import { pathFor, sourceText } from "./settings-form.ts";

/** A profile's, node's, account's or permission set's name, as config.toml takes one (an id). */
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

function tableOf(value: unknown): Record<string, unknown> {
  return isSettingsTable(value) ? value : {};
}

/**
 * The tables of a section (`agents`, `nodes`, `accounts`, `permissions`) in use, each with its fields,
 * where it comes from, Remove, and Add.
 */
export function NamedTables({
  editor,
  section,
  noun,
  fields,
  fresh,
  order,
  onAdd,
  onRemove,
}: {
  editor: SettingsEditor;
  section: "agents" | "nodes" | "accounts" | "permissions";
  /** "profile", "node", "account" or "permission set". */
  noun: string;
  fields: SettingInfo[];
  /** A new table's first value. */
  fresh: Record<string, unknown>;
  /** The order to list them in, the others after it; by name without one. */
  order?: readonly string[];
  /** Called with a name as it is added, or a removed one is kept after all. */
  onAdd?: (name: string) => void;
  /** Called with a name as it is taken out. */
  onRemove?: (name: string) => void;
}) {
  const data = editor.data;
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  if (data === null) return null;
  const inUse = tableOf(valueAt(data.effective, section));
  const names = addedNames(editor, section, Object.keys(inUse)).sort();
  const removedNames = Object.keys(editor.edits)
    .filter((unit) => unit.startsWith(`${section}.`) && editor.edits[unit]?.value === undefined)
    .map((unit) => unit.slice(section.length + 1));
  const place = (n: string) => {
    const at = order?.indexOf(n) ?? -1;
    return at === -1 ? Number.POSITIVE_INFINITY : at;
  };
  const all = [...new Set([...names, ...removedNames])]
    .sort()
    .sort((a, b) => (place(a) === place(b) ? 0 : place(a) - place(b)));
  const add = (event: Event) => {
    event.preventDefault();
    const wanted = name.trim();
    if (!NAME.test(wanted)) {
      setProblem(`A ${noun}'s name is lower-case letters, digits, - and _.`);
      return;
    }
    if (all.includes(wanted)) {
      setProblem(`There is a ${noun} ${wanted} already.`);
      return;
    }
    editor.set(`${section}.${wanted}`, structuredClone(fresh));
    onAdd?.(wanted);
    setName("");
    setProblem(null);
  };
  return (
    <>
      <ul class="tables">
        {all.map((n) => {
          const unit = `${section}.${n}`;
          const own = valueAt(data.settings, unit);
          const edit = Object.hasOwn(editor.edits, unit) ? editor.edits[unit] : undefined;
          const removed = edit !== undefined && edit.value === undefined;
          const added = edit !== undefined && own === undefined && !removed;
          // A profile the file doesn't set, copied whole by an edit (§12.5).
          const copied = added && Object.hasOwn(inUse, n);
          const source = data.sources[unit] ?? (section === "agents" ? undefined : "global");
          const here = editor.file === "global" ? "config.toml" : "project.toml";
          return (
            <li
              key={n}
              class={`table-item${removed ? " removed" : ""}`}
              data-testid={`${section}-${n}`}
            >
              <Unfolding open={edit !== undefined || problemsOf(editor.problems, unit).length > 0}>
                <summary>
                  <strong>{n}</strong>{" "}
                  <span class="muted">
                    {removed
                      ? "removed on save"
                      : added
                        ? `new, in ${here}`
                        : own === undefined
                          ? `from ${sourceText(source)}`
                          : `in ${here}`}
                  </span>
                </summary>
                {removed ? (
                  <p class="muted">
                    Saving removes it from {here}.{" "}
                    <button
                      type="button"
                      class="link"
                      onClick={() => {
                        editor.set(unit, own);
                        onAdd?.(n);
                      }}
                    >
                      Keep it
                    </button>
                  </p>
                ) : (
                  <div class="fields">
                    {copied && (
                      <p class="muted" data-testid={`${section}-${n}-copy`}>
                        Saving copies this {noun} whole into {here}. A setting cleared in the copy
                        takes the value from {sourceText(source)} again; to leave it out of the
                        copy, save the copy first, then clear the setting.
                      </p>
                    )}
                    {fields.map((info) => (
                      <Field
                        key={info.setting}
                        editor={editor}
                        info={info}
                        path={pathFor(info, n)}
                        start={inUse[n]}
                      />
                    ))}
                    {(own !== undefined || added) && (
                      <button
                        type="button"
                        class="danger"
                        onClick={() => {
                          editor.set(unit, undefined);
                          onRemove?.(n);
                        }}
                      >
                        Remove {noun} {n}
                      </button>
                    )}
                  </div>
                )}
              </Unfolding>
            </li>
          );
        })}
      </ul>
      <form class="add-table" onSubmit={add}>
        <input
          type="text"
          aria-label={`New ${noun}'s name`}
          placeholder={`New ${noun}'s name`}
          value={name}
          onInput={(event) => setName(event.currentTarget.value)}
        />
        <button type="submit">Add {noun}</button>
        {problem && (
          <span role="alert" class="problem">
            {problem}
          </span>
        )}
      </form>
    </>
  );
}

/**
 * A table's fold: it opens when it has an edit or a problem, and otherwise
 * stays as the person left it, so it doesn't fold shut when an edit is
 * taken back.
 */
function Unfolding({ open, children }: { open: boolean; children: ComponentChildren }) {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) setShown(true);
  }, [open]);
  return (
    <details open={shown} onToggle={(event) => setShown(event.currentTarget.open)}>
      {children}
    </details>
  );
}

/** A project's clones: one per node (`[nodes.<name>] clone`, §12.2). */
export function Clones({
  editor,
  info,
  nodes,
}: {
  editor: SettingsEditor;
  info: SettingInfo;
  /** The nodes config.toml declares. */
  nodes: string[];
}) {
  const data = editor.data;
  if (data === null) return null;
  const own = Object.keys(tableOf(valueAt(data.settings, "nodes")));
  const names = [...new Set([...nodes, ...own])].sort();
  return (
    <div class="fields">
      {names.map((n) => (
        <Field
          key={n}
          editor={editor}
          info={info}
          path={pathFor(info, n)}
          label={nodes.includes(n) ? n : `${n} (not in config.toml)`}
        />
      ))}
    </div>
  );
}
