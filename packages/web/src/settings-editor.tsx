/**
 * The settings editors of the Settings and Project settings pages (§3.4,
 * §12.5). Edits stay on the page until Save. Before saving, the engine
 * checks the change without writing it (`dry_run`, §13.3): a refused
 * setting shows the engine's reason beside its field, and a valid change
 * shows in a sheet, every setting old and new, what it needs and the
 * file's diff, with the confirmation of an elevated setting. A setting
 * being edited that changed elsewhere shows both values, with Keep mine and
 * Take theirs; settings nobody is editing follow the file.
 */
import type { RestartPending, SettingInfo, SettingsFile } from "@herdr-board/core";
import {
  editedUnits,
  editedValue,
  editsPatch,
  type FieldProblem,
  inputText,
  inputValue,
  keepMine,
  problemsOf,
  type SettingConflict,
  type SettingEdits,
  sameSetting,
  setEdit,
  settingConflicts,
  settingText,
  TAKES_EFFECT_TEXT,
  takeTheirs,
  valueAt,
} from "@herdr-board/core/settings-editor";
import { settingKey, settingName } from "@herdr-board/core/settings-layout";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useId, useRef, useState } from "preact/hooks";
import { ApiFailure, send } from "./api.ts";
import { LeaveConfirm, useLeaveGuard } from "./leave.tsx";
import { useResource } from "./resource.ts";
import {
  confirmationText,
  RESTART_HOW,
  restartText,
  type SettingsAnswer,
  type SettingsWriteAnswer,
  sourceOf,
  sourceText,
  writeRefusal,
} from "./settings-form.ts";
import { useFinds } from "./settings-guide.tsx";

/** A write's answer the page shows after saving. */
export interface Saved {
  changes: SettingsWriteAnswer["changes"];
  warnings: FieldProblem[];
  checking: string[];
}

/** The review sheet: a dry run's answer, or the confirmations it waits for. */
type Sheet =
  | { kind: "change"; answer: SettingsWriteAnswer; confirm: string[] }
  | { kind: "confirm"; settings: string[]; confirm: string[] };

export interface SettingsEditor {
  file: SettingsFile;
  data: SettingsAnswer | null;
  error: ApiFailure | null;
  edits: SettingEdits;
  /** The units changed. */
  edited: string[];
  problems: FieldProblem[];
  /** Why the last review or save failed, when no field says it. */
  message: string | null;
  conflicts: SettingConflict[];
  sheet: Sheet | null;
  saved: Saved | null;
  busy: boolean;
  /** The value a setting shows: the edit's, or the file's. */
  value(path: string): unknown;
  set(path: string, value: unknown, start?: unknown): void;
  review(): Promise<void>;
  confirm(settings: string[]): Promise<void>;
  save(): Promise<void>;
  closeSheet(): void;
  discard(): void;
  /** Drops the edits of a table's settings (`sync`), with what was said of them. */
  drop(table: string): void;
  keepMine(): void;
  takeTheirs(): void;
  dismissSaved(): void;
}

/** How many times a review goes again on its own after a change elsewhere that touched none of its settings. */
const RETRIES = 5;

export function useSettingsEditor({
  file,
  path,
  revision,
  onSessionEnded,
  onSaved,
}: {
  file: SettingsFile;
  /** Where the settings are read and written (`/v1/settings`, `/v1/projects/:slug`). */
  path: string;
  revision: number;
  onSessionEnded: () => void;
  onSaved?: (answer: SettingsWriteAnswer) => void;
}): SettingsEditor {
  const { data, error, reload } = useResource<SettingsAnswer>(path, revision, onSessionEnded);
  const [edits, setEdits] = useState<SettingEdits>({});
  const [problems, setProblems] = useState<FieldProblem[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{
    list: SettingConflict[];
    settings: Record<string, unknown>;
  } | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [busy, setBusy] = useState(false);
  // The newest the page knows of the file: a reload, or a conflict's answer.
  const known = useRef<{ version: string | null; settings: Record<string, unknown> } | null>(null);
  useEffect(() => {
    if (data !== null) known.current = { version: data.version, settings: data.settings };
  }, [data]);
  const latest = useRef({ edits, onSaved, onSessionEnded });
  latest.current = { edits, onSaved, onSessionEnded };

  const settings = data?.settings ?? {};
  const set = useCallback(
    (at: string, value: unknown, start?: unknown) => {
      setEdits((current) =>
        setEdit(file, known.current?.settings ?? {}, current, at, value, start),
      );
      setSaved(null);
    },
    [file],
  );

  /** Handles a refused review or save; `true` when a change elsewhere means trying again. */
  const refused = useCallback(
    (thrown: unknown, confirm: string[]): boolean => {
      if (thrown instanceof ApiFailure && thrown.signedOut) {
        latest.current.onSessionEnded();
        return false;
      }
      const refusal = writeRefusal(thrown);
      switch (refusal.kind) {
        case "conflict":
          known.current = { version: refusal.version, settings: refusal.settings };
          reload();
          return true;
        case "confirm":
          setSheet({ kind: "confirm", settings: refusal.settings, confirm });
          return false;
        case "problems":
          setSheet(null);
          setProblems(refusal.problems);
          setMessage(refusal.message);
          return false;
        case "message":
          setSheet(null);
          setMessage(refusal.message);
          return false;
      }
    },
    [reload],
  );

  const review = useCallback(
    async (confirm: string[] = []) => {
      setBusy(true);
      setProblems([]);
      setMessage(null);
      setSaved(null);
      try {
        for (let attempt = 0; attempt < RETRIES; attempt++) {
          const now = known.current;
          if (now === null) return;
          const current = latest.current.edits;
          const list = settingConflicts(current, now.settings);
          if (list.length > 0) {
            setSheet(null);
            setConflict({ list, settings: now.settings });
            return;
          }
          try {
            const answer = await send<SettingsWriteAnswer>("PATCH", path, {
              patch: editsPatch(current),
              version: now.version,
              confirm,
              dry_run: true,
            });
            setSheet({ kind: "change", answer, confirm });
            return;
          } catch (thrown) {
            if (!refused(thrown, confirm)) return;
          }
        }
        setMessage("The settings keep changing elsewhere. Try again in a moment.");
      } finally {
        setBusy(false);
      }
    },
    [path, refused],
  );

  const save = useCallback(async () => {
    if (sheet?.kind !== "change") return;
    setBusy(true);
    try {
      let version = sheet.answer.version;
      for (let attempt = 0; attempt < RETRIES; attempt++) {
        const current = latest.current.edits;
        try {
          const answer = await send<SettingsWriteAnswer>("PATCH", path, {
            patch: editsPatch(current),
            version,
            confirm: sheet.confirm,
          });
          setSheet(null);
          setEdits({});
          setProblems([]);
          setMessage(null);
          setSaved({
            changes: answer.changes,
            warnings: answer.warnings,
            checking: answer.checking,
          });
          known.current = { version: answer.version, settings: answer.settings };
          latest.current.onSaved?.(answer);
          reload();
          return;
        } catch (thrown) {
          if (!refused(thrown, sheet.confirm)) return;
          // Changed elsewhere since the review. When none of the settings
          // being saved changed, the same change goes on the new version;
          // otherwise the conflict view shows them.
          const now = known.current;
          const list = now === null ? [] : settingConflicts(current, now.settings);
          if (now === null || list.length > 0) {
            setSheet(null);
            if (now !== null) setConflict({ list, settings: now.settings });
            return;
          }
          version = now.version;
        }
      }
      setSheet(null);
      setMessage("The settings keep changing elsewhere. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }, [sheet, path, refused, reload]);

  const drop = useCallback((table: string) => {
    const within = (path: string | undefined) => path?.startsWith(`${table}.`) === true;
    if (!Object.keys(latest.current.edits).some(within)) return;
    setEdits((current) =>
      Object.fromEntries(Object.entries(current).filter(([unit]) => !within(unit))),
    );
    setProblems((current) => current.filter((p) => !within(p.field)));
    setMessage(null);
    setConflict((current) => {
      const list = current?.list.filter((c) => !within(c.setting)) ?? [];
      return current === null || list.length === 0 ? null : { ...current, list };
    });
    // The review was of the dropped edits too.
    setSheet(null);
  }, []);

  return {
    file,
    data,
    error,
    edits,
    edited: editedUnits(edits),
    problems,
    message,
    conflicts: conflict?.list ?? [],
    sheet,
    saved,
    busy,
    value: (at) => editedValue(file, settings, edits, at),
    set,
    review: () => review(),
    confirm: (more) => review([...new Set([...(sheet?.confirm ?? []), ...more])]),
    save,
    closeSheet: () => setSheet(null),
    discard: () => {
      setEdits({});
      setProblems([]);
      setMessage(null);
      setConflict(null);
    },
    drop,
    keepMine: () => {
      if (conflict) setEdits((current) => keepMine(current, conflict.settings));
      setConflict(null);
    },
    takeTheirs: () => {
      if (conflict) setEdits((current) => takeTheirs(current, conflict.settings));
      setConflict(null);
    },
    dismissSaved: () => setSaved(null),
  };
}

// ── Fields ────────────────────────────────────────────────────────────────────

/**
 * One setting's field: its plain name and key, what it does, its value in
 * the file (or the edit), the effective
 * value it falls back to, where that comes from, and the engine's problems
 * with it. `start` is the table an edit of a profile's part starts from
 * when the file doesn't set the profile.
 */
export function Field({
  editor,
  info,
  path,
  start,
  label = settingName(info, path),
  fallback,
}: {
  editor: SettingsEditor;
  info: SettingInfo;
  path: string;
  start?: unknown;
  label?: string;
  /** What a read-only setting shows when the file doesn't hold it. */
  fallback?: unknown;
}) {
  const id = useId();
  const finds = useFinds();
  const data = editor.data;
  if (!finds(info, path)) return null;
  const value = editor.value(path);
  const effective = data === null ? undefined : valueAt(data.effective, path);
  const source = data === null ? undefined : sourceOf(data.sources, path);
  const problems = problemsOf(editor.problems, path);
  const changed = !sameSetting(value, valueAt(data?.settings, path));
  const placeholder =
    effective === undefined
      ? info.default === null || info.default === undefined
        ? ""
        : settingText(info.default)
      : settingText(effective);
  const onChange = (next: unknown) => editor.set(path, next, start);
  if (!info.editable) {
    return (
      <div class="field read-only" data-testid={`field-${path}`}>
        <span class="field-label">
          {label} <code>{settingKey(path)}</code>
        </span>
        {info.help && <span class="field-help">{info.help}</span>}
        <span class="field-value">{settingText(effective ?? value ?? fallback)}</span>
        <span class="field-note muted">
          <InFiles file={data?.file} line={data?.lines?.[path]} path={path} />
          Why: {info.why_not}.
        </span>
      </div>
    );
  }
  return (
    <div
      class={`field${changed ? " changed" : ""}${problems.length > 0 ? " refused" : ""}`}
      data-testid={`field-${path}`}
    >
      <label class="field-label" for={id}>
        {label} <code>{settingKey(path)}</code>
        {info.elevated && <span class="badge">confirm</span>}
      </label>
      {info.help && (
        <span class="field-help" id={`${id}-help`}>
          {info.help}
        </span>
      )}
      <Input id={id} info={info} value={value} placeholder={placeholder} onChange={onChange} />
      <span class="field-note muted">
        {changed
          ? "Edited"
          : value === undefined
            ? `Not set here: ${placeholder || "no value"} (${sourceText(source)})`
            : `Set in ${sourceText(source)}`}
        {value !== undefined && info.type !== "enum[]" && (
          <>
            {" "}
            <button type="button" class="link" onClick={() => onChange(undefined)}>
              Clear
            </button>
          </>
        )}
      </span>
      {problems.length > 0 && (
        <ul class="field-problems" role="alert">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Where a setting that stays in files is changed (§12.5): the file and its
 * line, or the file when it doesn't set it. A project's `slug` isn't in a
 * file: it is the project's folder name.
 */
function InFiles({
  file,
  line,
  path,
}: {
  file: string | undefined;
  line: number | undefined;
  path: string;
}) {
  if (path === "slug") {
    return <>Stays in files: it is the project's folder name, set once with the project. </>;
  }
  return line === undefined ? (
    <>
      Stays in files: set it in <code>{file}</code>.{" "}
    </>
  ) : (
    <>
      Stays in files: change it in <code>{file}</code>, line {line}.{" "}
    </>
  );
}

function Input({
  id,
  info,
  value,
  placeholder,
  onChange,
}: {
  id: string;
  info: SettingInfo;
  value: unknown;
  placeholder: string;
  onChange: (value: unknown) => void;
}) {
  if (info.type === "enum" || info.type === "boolean") {
    const options = info.type === "boolean" ? ["true", "false"] : (info.values ?? []);
    return (
      <select
        id={id}
        aria-describedby={`${id}-help`}
        value={inputText(value)}
        onChange={(event) => onChange(inputValue(info.type, event.currentTarget.value))}
      >
        <option value="">{placeholder ? `— (${placeholder})` : "—"}</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    );
  }
  if (info.type === "enum[]") {
    const chosen = Array.isArray(value) ? value.map(String) : [];
    return (
      <span class="choices" id={id}>
        {(info.values ?? []).map((option) => (
          <label key={option}>
            <input
              type="checkbox"
              checked={chosen.includes(option)}
              onChange={(event) => {
                const next = event.currentTarget.checked
                  ? [...chosen, option]
                  : chosen.filter((c) => c !== option);
                onChange(next.length === 0 ? undefined : next);
              }}
            />{" "}
            {option}
          </label>
        ))}
      </span>
    );
  }
  return (
    <TextInput
      id={id}
      type={info.type}
      value={value}
      placeholder={placeholder}
      onChange={onChange}
    />
  );
}

/** A text field that keeps what is typed ("1." stays "1."), following changes from outside. */
function TextInput({
  id,
  type,
  value,
  placeholder,
  onChange,
}: {
  id: string;
  type: string;
  value: unknown;
  placeholder: string;
  onChange: (value: unknown) => void;
}) {
  const [text, setText] = useState(() => inputText(value));
  useEffect(() => {
    if (!sameSetting(inputValue(type, text), value)) setText(inputText(value));
    // Only a change from outside resets the text.
  }, [value, type]);
  const update = (next: string) => {
    setText(next);
    onChange(inputValue(type, next));
  };
  if (type.endsWith("[]") || type === "env") {
    return (
      <textarea
        id={id}
        aria-describedby={`${id}-help`}
        rows={Math.max(2, text.split("\n").length)}
        value={text}
        placeholder={
          type === "env" ? "NAME=value, one per line" : placeholder.replaceAll(", ", "\n")
        }
        onInput={(event) => update(event.currentTarget.value)}
      />
    );
  }
  return (
    <input
      id={id}
      aria-describedby={`${id}-help`}
      type="text"
      inputMode={type === "integer" || type === "number" ? "decimal" : undefined}
      value={text}
      placeholder={placeholder}
      onInput={(event) => update(event.currentTarget.value)}
    />
  );
}

// ── Sections and notices ──────────────────────────────────────────────────────

/** A section that folds, as on phones (§3.4). */
export function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ComponentChildren;
}) {
  return (
    <details class="settings-section" open data-testid={`section-${id}`}>
      <summary>
        <h2>{title}</h2>
      </summary>
      <div class="section-body">{children}</div>
    </details>
  );
}

/** The settings written but not yet in use, and how to restart (§12.5). */
export function RestartNotices({ pending }: { pending: readonly RestartPending[] }) {
  if (pending.length === 0) return null;
  return (
    <div class="notice" role="status" data-testid="restart-notice">
      {pending.map((p) => (
        <p key={p.setting}>
          <strong>{restartText(p)}</strong> It runs with {settingText(p.running)}; the file says{" "}
          {settingText(p.file)}.
        </p>
      ))}
      <p>{RESTART_HOW}</p>
    </div>
  );
}

/** What a save did: each change and what it needs, the write's warnings, the nodes checked. */
function SavedNotice({ editor }: { editor: SettingsEditor }) {
  const saved = editor.saved;
  if (saved === null) return null;
  return (
    <div class="notice" role="status" data-testid="saved">
      <p>
        <strong>Saved.</strong>{" "}
        <button type="button" class="link" onClick={editor.dismissSaved}>
          Dismiss
        </button>
      </p>
      <Changes changes={saved.changes} />
      {saved.warnings.map((w) => (
        <p key={`${w.field}:${w.message}`} class="warning">
          {w.field ? `${w.field}: ` : ""}
          {w.message}
        </p>
      ))}
      {saved.checking.length > 0 && <p>Checking {saved.checking.join(", ")}…</p>}
    </div>
  );
}

function Changes({ changes }: { changes: SettingsWriteAnswer["changes"] }) {
  return (
    <ul class="changes">
      {changes.map((change) => (
        <li key={change.setting}>
          <code>{change.setting}</code>: {settingText(change.from)} → {settingText(change.to)}
          <span class="muted"> {TAKES_EFFECT_TEXT[change.takes_effect] ?? ""}</span>
        </li>
      ))}
    </ul>
  );
}

/** The bar at the bottom: the edits, Discard and Review, a refusal, and the question on leaving. */
export function SaveBar({
  editor,
  approvedBy = () => [],
  unsaved = null,
}: {
  editor: SettingsEditor;
  /** What leaving would lose besides the settings, such as `linking dash`. */
  unsaved?: string | null;
  /** The projects that pre-approve a permission set, for its confirmation. */
  approvedBy?: (set: string) => readonly string[];
}) {
  const count = editor.edited.length;
  const leaving = useLeaveGuard(
    count > 0 || unsaved !== null,
    (target) => target.pathname === location.pathname,
  );
  return (
    <>
      <SavedNotice editor={editor} />
      {editor.conflicts.length > 0 && <ConflictView editor={editor} />}
      {(count > 0 || editor.message || leaving.asking) && (
        <div class="save-bar settings-save" data-testid="save-bar">
          {editor.message && (
            <span role="alert" class="problem">
              {editor.message}
            </span>
          )}
          {editor.problems.length > 0 && (
            <ul class="problems" data-testid="refused">
              {editor.problems.map((p) => (
                <li key={`${p.field}:${p.message}`}>
                  {p.field ? <code>{p.field}</code> : null}
                  {p.field ? ": " : ""}
                  {p.message}
                </li>
              ))}
            </ul>
          )}
          <span class="spacer" />
          {leaving.asking ? (
            <LeaveConfirm
              leaving={leaving}
              edits={count > 0 ? "saving your settings" : (unsaved ?? "")}
            />
          ) : (
            count > 0 && (
              <>
                <span class="muted">
                  {count} setting{count === 1 ? "" : "s"} changed
                </span>
                <button type="button" onClick={editor.discard} disabled={editor.busy}>
                  Discard
                </button>
                <button
                  type="button"
                  class="primary"
                  onClick={editor.review}
                  disabled={editor.busy}
                >
                  Review and save
                </button>
              </>
            )
          )}
        </div>
      )}
      {editor.sheet && <ReviewSheet editor={editor} approvedBy={approvedBy} />}
    </>
  );
}

/** Settings being edited that changed elsewhere: both values, Keep mine or Take theirs (§12.5). */
function ConflictView({ editor }: { editor: SettingsEditor }) {
  return (
    <div class="notice conflict" role="alert" data-testid="conflict">
      <p>
        <strong>Changed elsewhere while you edited:</strong>
      </p>
      <ul>
        {editor.conflicts.map((c) => (
          <li key={c.setting}>
            <code>{c.setting}</code>: now {settingText(c.theirs)}; yours {settingText(c.mine)}
          </li>
        ))}
      </ul>
      <div class="actions">
        <button type="button" onClick={editor.keepMine}>
          Keep mine
        </button>
        <button type="button" onClick={editor.takeTheirs}>
          Take theirs
        </button>
      </div>
    </div>
  );
}

/** The change before it is saved: a sheet, full screen on phones (§3.4). */
function ReviewSheet({
  editor,
  approvedBy,
}: {
  editor: SettingsEditor;
  approvedBy: (set: string) => readonly string[];
}) {
  const sheet = editor.sheet;
  const first = useRef<HTMLButtonElement>(null);
  // The first button takes the focus when the sheet opens, and again when it
  // turns from the confirmation into the change.
  const kind = sheet?.kind;
  useEffect(() => {
    if (kind !== undefined) first.current?.focus();
  }, [kind]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") editor.closeSheet();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editor.closeSheet]);
  if (sheet === null) return null;
  return (
    <div class="sheet-backdrop">
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
        {sheet.kind === "confirm" ? (
          <>
            <h2 id="sheet-title">Confirm</h2>
            <ul class="confirmations">
              {sheet.settings.map((s) => (
                <li key={s}>
                  {confirmationText(
                    s,
                    editor.value(s),
                    approvedBy(s.replace(/^permissions\./, "")),
                  )}
                </li>
              ))}
            </ul>
            <div class="actions">
              <button type="button" onClick={editor.closeSheet} ref={first}>
                Cancel
              </button>
              <button
                type="button"
                class="danger"
                disabled={editor.busy}
                onClick={() => editor.confirm(sheet.settings)}
              >
                Confirm
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 id="sheet-title">Save these changes?</h2>
            {sheet.answer.changes.length === 0 ? (
              <p class="muted">Nothing changes in the file.</p>
            ) : (
              <Changes changes={sheet.answer.changes} />
            )}
            {sheet.answer.warnings.map((w) => (
              <p key={`${w.field}:${w.message}`} class="warning">
                {w.field ? `${w.field}: ` : ""}
                {w.message}
              </p>
            ))}
            {sheet.answer.diff && (
              <pre class="diff" data-testid="diff">
                {sheet.answer.diff.split("\n").map((line, i) => (
                  <span
                    key={i}
                    class={
                      line.startsWith("+") && !line.startsWith("+++")
                        ? "add"
                        : line.startsWith("-") && !line.startsWith("---")
                          ? "del"
                          : undefined
                    }
                  >
                    {line}
                    {"\n"}
                  </span>
                ))}
              </pre>
            )}
            <div class="actions">
              <button type="button" onClick={editor.closeSheet} ref={first}>
                Cancel
              </button>
              <button type="button" class="primary" disabled={editor.busy} onClick={editor.save}>
                Save
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** The units of a section (`agents`, `nodes`) the edits add, so a new profile or node shows. */
export function addedNames(editor: SettingsEditor, section: string, known: string[]): string[] {
  const names = new Set(known);
  for (const unit of Object.keys(editor.edits)) {
    const [head, name] = unit.split(".");
    if (head === section && name !== undefined && editor.edits[unit]?.value !== undefined) {
      names.add(name);
    }
  }
  return [...names];
}
