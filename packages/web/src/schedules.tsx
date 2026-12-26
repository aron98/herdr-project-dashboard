/**
 * Schedules (§3.4, §3.1): the project's schedules, one line each with a
 * switch, and the schedule editor under them (`?id=<id>`, `?id=~new`). The
 * editor's rules are the schedules view's (`packages/core/view-actions`):
 * every write names the version it is based on, and a change made elsewhere
 * to an edited field asks before anything is sent over it.
 */
import type { PermissionSetView, ScheduleView, State } from "@herdr-board/core";
import {
  deleteScheduleQuestion,
  editSchedule,
  followSchedule,
  isScheduleConflict,
  keepMySchedule,
  listed,
  NEW_SCHEDULE,
  SCHEDULE_FIELD_NAMES,
  SCHEDULE_HINTS,
  SCHEDULE_OWN_FIELDS,
  type ScheduleField,
  scheduleChoices,
  scheduleConflicts,
  scheduleDirty,
  scheduleForm,
  scheduleLine,
  schedulePath,
  scheduleProblems,
  scheduleRequest,
  scheduleSaved,
  schedulesPath,
  scheduleText,
  setsToAskFor,
  TEMPLATE_FIELDS,
  takeTheirSchedule,
  toggleListed,
  withoutField,
} from "@herdr-board/core/view-actions";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { ApiFailure, send } from "./api.ts";
import { FormBar, type FormMessage, FormRow, useSaveKey } from "./form.tsx";
import { useLeaveGuard } from "./leave.tsx";
import { useResource } from "./resource.ts";
import { parseRoute, schedulesPagePath } from "./routes.ts";
import { Confirm } from "./run-actions.tsx";
import { Section } from "./settings-editor.tsx";
import type { WorkflowAnswer } from "./workflow.ts";

export interface SchedulesPageProps {
  project: string;
  /** The schedule open in the editor, `NEW_SCHEDULE` for a new one. */
  id: string | null;
  revision: number;
  navigate: (href: string) => void;
  onSessionEnded: () => void;
}

export function SchedulesPage({
  project,
  id,
  revision,
  navigate,
  onSessionEnded,
}: SchedulesPageProps) {
  const { data, error, reload } = useResource<{ schedules: ScheduleView[] }>(
    schedulesPath(project),
    revision,
    onSessionEnded,
  );
  const workflow = useResource<WorkflowAnswer>(
    `/v1/projects/${encodeURIComponent(project)}/workflow`,
    revision,
    onSessionEnded,
  );
  const [message, setMessage] = useState<FormMessage>(null);
  const [switching, setSwitching] = useState<string | null>(null);

  const toggle = async (schedule: ScheduleView) => {
    if (switching !== null) return;
    setSwitching(schedule.id);
    setMessage(null);
    try {
      await send("PATCH", schedulePath(project, schedule), { enabled: schedule.enabled === false });
    } catch (thrown) {
      if (thrown instanceof ApiFailure && thrown.signedOut) onSessionEnded();
      setMessage({
        text: `${schedule.id} not changed: ${thrown instanceof Error ? thrown.message : thrown}`,
        error: true,
      });
    }
    await reload();
    setSwitching(null);
  };

  const schedules = data?.schedules ?? null;
  const open = schedules?.find((schedule) => schedule.id === id) ?? null;
  const states = workflow.data?.workflow.states ?? null;
  return (
    <div class="ticket-page schedules" data-testid="schedules">
      <div class="section-head">
        <h1>Schedules</h1>
        <a href={schedulesPagePath(project, NEW_SCHEDULE)}>New schedule</a>
      </div>
      {(error ?? workflow.error) && (
        <p role="alert" class="problem">
          {(error ?? workflow.error)?.message}
        </p>
      )}
      {message && (
        <p role={message.error ? "alert" : "status"} class={message.error ? "problem" : "note"}>
          {message.text}
        </p>
      )}
      {schedules === null && !error && <p class="muted">Loading…</p>}
      {schedules?.length === 0 && (
        <p class="muted">No schedules. One creates a ticket from a template at set times.</p>
      )}
      {schedules !== null && schedules.length > 0 && (
        <ul class="schedule-list">
          {schedules.map((schedule) => {
            const line = scheduleLine(schedule);
            return (
              <li key={line.id} data-testid={`schedule-${line.id}`}>
                <button
                  type="button"
                  role="switch"
                  aria-label={`${line.id} enabled`}
                  aria-checked={line.enabled}
                  disabled={switching !== null}
                  onClick={() => toggle(schedule)}
                >
                  {line.enabled ? "On" : "Off"}
                </button>
                <a
                  href={schedulesPagePath(project, line.id)}
                  aria-current={line.id === id ? "true" : undefined}
                >
                  {line.title}
                </a>
                <span class="muted">
                  {line.id} · {line.when}
                </span>
                <span class="schedule-next">{line.next}</span>
              </li>
            );
          })}
        </ul>
      )}
      {id !== null && schedules !== null && states !== null && (
        <ScheduleEditor
          key={id}
          project={project}
          id={id}
          loaded={open}
          states={states}
          revision={revision}
          reload={reload}
          navigate={navigate}
          onDeleted={() =>
            setMessage({ text: `Deleted ${id}. The tickets it created stay.`, error: false })
          }
          onSessionEnded={onSessionEnded}
        />
      )}
    </div>
  );
}

function ScheduleEditor({
  project,
  id,
  loaded,
  states,
  revision,
  reload,
  navigate,
  onDeleted,
  onSessionEnded,
}: {
  project: string;
  id: string;
  /** The schedule as last read; `null` for a new one, or one that is gone. */
  loaded: ScheduleView | null;
  states: State[];
  revision: number;
  reload: () => Promise<void>;
  navigate: (href: string) => void;
  onDeleted: () => void;
  onSessionEnded: () => void;
}) {
  const [form, setForm] = useState(() => scheduleForm(loaded));
  const [problems, setProblems] = useState<ReadonlyMap<string, string[]>>(new Map());
  const [message, setMessage] = useState<FormMessage>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  /** Where to go once the form holds nothing to lose. */
  const [next, setNext] = useState<string | null>(null);
  const sets = useResource<{ sets: PermissionSetView[] }>(
    "/v1/permissions",
    revision,
    onSessionEnded,
  );
  const latest = useRef(form);
  latest.current = form;
  useEffect(() => {
    if (loaded !== null) setForm((current) => followSchedule(current, loaded));
  }, [loaded]);
  useEffect(() => {
    if (next !== null) navigate(next);
  }, [next, navigate]);

  const isNew = id === NEW_SCHEDULE && form.base === null;
  // Another address of an id that names no schedule, or one deleted elsewhere.
  const gone = !isNew && loaded === null;
  const dirty = scheduleDirty(form);
  const leaving = useLeaveGuard(dirty && !gone && next === null, (target) => {
    const route = parseRoute(target.pathname, target.search);
    return route.page === "schedules" && route.project === project && route.id === id;
  });
  const conflicts = scheduleConflicts(form);

  const failed = useCallback(
    async (thrown: unknown) => {
      if (thrown instanceof ApiFailure && thrown.signedOut) onSessionEnded();
      const refused = scheduleProblems(thrown);
      setProblems(refused.fields);
      setMessage({ text: refused.message, error: true });
      if (isScheduleConflict(thrown)) await reload();
    },
    [onSessionEnded, reload],
  );

  const save = async () => {
    const sent = latest.current;
    if (busy || next !== null || gone || !scheduleDirty(sent) || conflicts.length > 0) return;
    setBusy(true);
    setMessage(null);
    try {
      const { method, path, body } = scheduleRequest(project, sent, states);
      const answer = await send<{ schedule: ScheduleView }>(method, path, body);
      setProblems(new Map());
      if (sent.base === null) {
        // The list has it by the time its own address opens.
        await reload();
        setNext(schedulesPagePath(project, answer.schedule.id));
      } else {
        setForm((current) => scheduleSaved(current, sent.edits, answer.schedule));
        setMessage({ text: "Saved", error: false });
        await reload();
      }
    } catch (thrown) {
      await failed(thrown);
    } finally {
      setBusy(false);
    }
  };
  useSaveKey(save);

  const remove = async () => {
    const { base } = latest.current;
    setAsking(false);
    if (base === null || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await send("DELETE", schedulePath(project, base));
      onDeleted();
      setNext(schedulesPagePath(project));
      await reload();
    } catch (thrown) {
      await failed(thrown);
      setMessage({
        text: `Not deleted: ${thrown instanceof Error ? thrown.message : thrown}`,
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };

  if (gone) {
    if (next !== null) return null;
    return (
      <p role="alert" class="problem">
        There is no schedule {id}.
      </p>
    );
  }
  const edit = (field: ScheduleField, text: string) => {
    setForm((current) => editSchedule(current, field, text, states));
    setProblems((current) => withoutField(current, field));
    setMessage(null);
  };
  const row = (field: ScheduleField) => {
    const domId = `schedule-field-${field}`;
    const text = scheduleText(form, field, states);
    const choices = scheduleChoices(field, states);
    return (
      <FormRow
        key={field}
        id={domId}
        label={SCHEDULE_FIELD_NAMES[field]}
        edited={field in form.edits}
        problems={problems.get(field)}
      >
        {field === "id" && form.base !== null ? (
          <span id={domId} class="readonly">
            {form.base.id}
          </span>
        ) : field === "permissions" ? (
          <SetChoices
            id={domId}
            text={text}
            sets={setsToAskFor(sets.data?.sets).map((set) => set.name)}
            onText={(value) => edit(field, value)}
          />
        ) : choices !== null ? (
          <select
            id={domId}
            value={text}
            onChange={(event) => edit(field, event.currentTarget.value)}
          >
            {!choices.some((choice) => choice.value === text) && (
              <option value={text}>{text}</option>
            )}
            {choices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={domId}
            type="text"
            value={text}
            placeholder={SCHEDULE_HINTS[field]}
            spellcheck={field === "title"}
            onInput={(event) => edit(field, event.currentTarget.value)}
          />
        )}
      </FormRow>
    );
  };
  return (
    <section class="schedule-editor" aria-labelledby="schedule-editor-heading">
      <h2 id="schedule-editor-heading">{form.base?.id ?? "New schedule"}</h2>
      {form.base !== null && <p class="muted">Next run: {scheduleLine(form.base).next}</p>}
      <Section id="schedule" title="Schedule">
        <div class="fields">{SCHEDULE_OWN_FIELDS.map(row)}</div>
      </Section>
      <Section id="template" title="The ticket it creates">
        <div class="fields">
          {TEMPLATE_FIELDS.map(row)}
          <FormRow
            id="schedule-field-body"
            label={SCHEDULE_FIELD_NAMES.body}
            edited={"body" in form.edits}
            problems={problems.get("body")}
          >
            <textarea
              id="schedule-field-body"
              rows={10}
              value={scheduleText(form, "body")}
              placeholder="Markdown"
              onInput={(event) => edit("body", event.currentTarget.value)}
            />
          </FormRow>
        </div>
      </Section>
      {conflicts.length > 0 && (
        <div class="notice conflict" role="alert" data-testid="schedule-conflict">
          <p>
            <strong>Changed elsewhere while you edited:</strong>
          </p>
          <ul>
            {conflicts.map((c) => (
              <li key={c.field}>
                {c.label}: now {c.theirs || "empty"}; yours {c.mine || "empty"}
              </li>
            ))}
          </ul>
          <div class="actions">
            <button type="button" onClick={() => setForm(keepMySchedule)}>
              Keep mine
            </button>
            <button type="button" onClick={() => setForm(takeTheirSchedule)}>
              Take theirs
            </button>
          </div>
        </div>
      )}
      <FormBar message={message} leaving={leaving} unsaved="saving this schedule">
        {form.base !== null && (
          <button type="button" class="danger" disabled={busy} onClick={() => setAsking(true)}>
            Delete…
          </button>
        )}
        <button
          type="button"
          disabled={!dirty || busy}
          onClick={() => {
            setForm(scheduleForm(loaded));
            setProblems(new Map());
            setMessage(null);
          }}
        >
          Revert
        </button>
        <button
          type="button"
          class="primary"
          disabled={!dirty || busy || conflicts.length > 0}
          onClick={save}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </FormBar>
      {asking && !leaving.asking && (
        <div class="sheet-backdrop">
          <div class="sheet">
            <h2>Delete {id}</h2>
            <div class="actions">
              <Confirm
                label="Delete"
                question={{ text: deleteScheduleQuestion(id), keep: "Keep it", act: "Delete" }}
                keep={() => setAsking(false)}
                act={remove}
              />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/** The permission sets the schedule's tickets ask for (§7.12), each with a box. */
function SetChoices({
  id,
  text,
  sets,
  onText,
}: {
  id: string;
  text: string;
  /** The sets config.toml defines; one the schedule asks for shows even when it is gone. */
  sets: string[];
  onText: (text: string) => void;
}) {
  const asked = listed(text);
  const names = [...new Set([...sets, ...asked])];
  return (
    <span class="choices" id={id}>
      {names.length === 0 && <span class="hint">config.toml defines none</span>}
      {names.map((name) => (
        <label key={name}>
          <input
            type="checkbox"
            checked={asked.includes(name)}
            onChange={() => onText(toggleListed(text, name))}
          />{" "}
          {name}
        </label>
      ))}
    </span>
  );
}
