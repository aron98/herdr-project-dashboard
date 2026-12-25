/**
 * The schedules view (spec §3.1 Schedules, §5.5, §10): a project's
 * schedules, one line each with a switch, and the schedule editor under
 * them. board-view shows it instead of the board with
 * `props: {project, view: "schedules"}`.
 *
 * Every write names the version it is based on, so the engine refuses one
 * based on an old schedule. A change made elsewhere to a field nobody edits
 * is followed; one to an edited field asks (Keep mine, Take theirs) before
 * Save. The rules are the web board's too (`lib/view-actions.js`).
 */

import { h_flex, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { checking } from "herdr";
import { FormFields, formBar, formButton, formChips, formRow } from "./lib/board-form.js";
import {
  deleteScheduleQuestion,
  editSchedule,
  followSchedule,
  isScheduleConflict,
  keepMySchedule,
  listed,
  SCHEDULE_FIELD_NAMES,
  SCHEDULE_HINTS,
  SCHEDULE_OWN_FIELDS,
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
} from "./lib/view-actions.js";

/** @typedef {import("./lib/view-actions.js").ScheduleField} ScheduleField */
/** @typedef {import("./lib/view-actions.js").ScheduleForm} ScheduleForm */

const SMALL = 12;
/** The editor's address of a schedule that isn't there yet. */
const NEW = "new";
/** @type {readonly ScheduleField[]} */
const FIELDS = [...SCHEDULE_OWN_FIELDS, ...TEMPLATE_FIELDS, "body"];

const workflowPath = (slug) => `/v1/projects/${encodeURIComponent(slug)}/workflow`;

export class SchedulesPanel {
  /**
   * @param {string | null} slug
   * @param {import("./lib/board-client.js").BoardClient} client
   * @param {any} handle The panel's focus handle.
   */
  constructor(slug, client, handle) {
    this.slug = slug;
    this.client = client;
    this.handle = handle;
    const mine = (change) => "project" in change && change.project === this.slug;
    /** @type {import("./lib/board-client.js").Resource<{ schedules: any[] }>} */
    this.list = client.resource(slug === null ? null : schedulesPath(slug), {
      // The next run follows a schedule's own tickets too (§10).
      affects: (c) => (c.kind === "schedule" || c.kind === "project") && mine(c),
    });
    /** @type {import("./lib/board-client.js").Resource<any>} The states a schedule can create in. */
    this.workflow = client.resource(slug === null ? null : workflowPath(slug), {
      affects: (c) => c.kind === "project" && mine(c),
    });
    /** @type {import("./lib/board-client.js").Resource<any>} The sets a ticket can ask for (§7.12). */
    this.sets = client.resource("/v1/permissions", {
      affects: (c) => c.kind === "settings" || c.kind === "project",
    });
    /** @type {string | null} The schedule open in the editor, `new` for a new one. */
    this.open = null;
    /** @type {ScheduleForm} */
    this.form = scheduleForm(null);
    /** @type {Map<string, string[]>} */
    this.problems = new Map();
    /** @type {{ text: string; error: boolean } | null} */
    this.message = null;
    /** @type {{ kind: "delete" } | { kind: "leave"; to: string | null } | null} */
    this.asking = null;
    this.busy = false;
    /** @type {string | null} The schedule being enabled or disabled. */
    this.switching = null;

    this.fields = new FormFields({
      edit: (field, text, cx) => this.edit(/** @type {ScheduleField} */ (field), text, cx),
      submit: (cx) => this.save(cx),
      leave: () => this.handle.focus(),
    });
    for (const field of FIELDS) {
      if (field === "permissions" || scheduleChoices(field, []) !== null) continue;
      if (field === "body") this.fields.add(field, "Markdown", 10);
      else this.fields.add(field, SCHEDULE_HINTS[field] ?? "");
    }
    if (checking()) this.preview();
  }

  release() {
    this.fields.release();
  }

  /** `herdr-app check` has no engine: a list and an editor with something of everything. */
  preview() {
    const schedule = (id, more) => ({
      id,
      cron: "0 6 * * 1",
      template: { type: "task", title: "Check" },
      body: "Check",
      next_run: "2999-01-01T06:00:00Z",
      version: "check",
      ...more,
    });
    this.slug = "check";
    this.list.data = { schedules: [schedule("check"), schedule("off", { enabled: false })] };
    this.workflow.data = {
      workflow: { states: [{ id: "todo", name: "To do", category: "todo" }] },
    };
    this.sets.data = { sets: [{ name: "registries", description: "Check" }] };
    this.open = "check";
    this.form = editSchedule(scheduleForm(this.list.data.schedules[0]), "cron", "0 7 * * 1");
    this.form = followSchedule(this.form, schedule("check", { cron: "0 8 * * 1" }));
    this.problems = new Map([["cron", ["Check"]]]);
    this.message = { text: "Check", error: true };
  }

  // ── State ──────────────────────────────────────────────────────────────────

  /** The project's schedules as last read; undefined while loading. */
  schedules() {
    return this.list.data?.schedules;
  }

  states() {
    return this.workflow.data?.workflow?.states ?? [];
  }

  /** The open schedule as last read. */
  loaded() {
    return this.schedules()?.find((schedule) => schedule.id === this.open);
  }

  /** The open schedule was deleted elsewhere. */
  gone() {
    return (
      this.open !== null &&
      this.form.base !== null &&
      this.schedules() !== undefined &&
      this.loaded() === undefined
    );
  }

  dirty() {
    return this.open !== null && !this.gone() && scheduleDirty(this.form);
  }

  /** Shows another project's schedules. */
  moveTo(slug, cx) {
    this.slug = slug;
    this.list.moveTo(schedulesPath(slug));
    this.workflow.moveTo(workflowPath(slug));
    this.show(null);
    cx.spawn(async (cx) => {
      await Promise.all([this.list.reload(), this.workflow.reload()]);
      this.sync();
      cx.notify();
    });
  }

  /** After a load: the editor follows the schedule, but for the fields being edited. */
  sync() {
    const read = this.loaded();
    if (read === undefined || this.form.base === null) return;
    const before = this.form;
    this.setForm(followSchedule(before, read), before);
  }

  /**
   * @param {ScheduleForm} form
   * @param {ScheduleForm | null} before Fields it showed the same in stay as typed; null: all are shown.
   */
  setForm(form, before = null) {
    this.form = form;
    const states = this.states();
    for (const field of FIELDS) {
      const text = scheduleText(form, field, states);
      if (before === null || scheduleText(before, field, states) !== text) {
        this.fields.show(field, text);
      }
    }
  }

  /** Opens a schedule, `new`, or none (`null`); unsaved edits ask first. */
  go(to, cx) {
    if (this.busy) return;
    if (to === this.open && to !== null) return;
    if (this.dirty()) this.asking = { kind: "leave", to };
    else this.show(to);
    cx.notify();
  }

  /** @param {string | null} to */
  show(to) {
    this.open = to;
    this.asking = null;
    this.problems = new Map();
    this.message = null;
    this.setForm(scheduleForm(this.loaded() ?? null));
  }

  /**
   * @param {ScheduleField} field
   * @param {string} text
   */
  edit(field, text, cx) {
    this.form = editSchedule(this.form, field, text, this.states());
    this.problems = withoutField(this.problems, field);
    this.message = null;
    this.asking = null;
    cx.notify();
  }

  // ── The engine ─────────────────────────────────────────────────────────────

  /** A line's switch. */
  toggle(schedule, cx) {
    const slug = this.slug;
    if (slug === null || this.switching !== null) return;
    this.switching = schedule.id;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.client.request("PATCH", schedulePath(slug, schedule), {
          enabled: schedule.enabled === false,
        });
      } catch (error) {
        this.message = { text: `${schedule.id} not changed: ${textOf(error)}`, error: true };
      }
      await this.read();
      this.switching = null;
      cx.notify();
    });
  }

  async read() {
    await this.list.reload();
    this.sync();
  }

  /** Why Save does nothing now, or null. */
  saveBlocker() {
    if (this.busy) return "Saving…";
    if (this.open === null || this.gone() || !scheduleDirty(this.form)) return "No changes";
    if (this.workflow.data === undefined) return "Loading…";
    if (scheduleConflicts(this.form).length > 0) return "Settle what changed elsewhere first";
    return null;
  }

  save(cx) {
    const slug = this.slug;
    if (slug === null || this.saveBlocker() !== null) return;
    const sent = this.form;
    this.busy = true;
    this.message = null;
    this.asking = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const { method, path, body } = scheduleRequest(slug, sent, this.states());
        const answer = /** @type {any} */ (await this.client.request(method, path, body));
        this.problems = new Map();
        this.open = answer.schedule.id;
        this.form = scheduleSaved(this.form, sent.edits, answer.schedule);
        this.message = { text: "Saved", error: false };
        await this.list.reload();
        this.setForm(this.form);
        this.sync();
      } catch (error) {
        const refused = scheduleProblems(error);
        this.problems = refused.fields;
        this.message = { text: refused.message, error: true };
        if (isScheduleConflict(error)) await this.read();
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  /** Delete, once confirmed. */
  remove(cx) {
    const slug = this.slug;
    const base = this.form.base;
    if (slug === null || base === null || this.busy) return;
    this.busy = true;
    this.asking = null;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.client.request("DELETE", schedulePath(slug, base));
        this.show(null);
        this.message = { text: `Deleted ${base.id}. The tickets it created stay.`, error: false };
        await this.list.reload();
      } catch (error) {
        this.message = { text: `Not deleted: ${textOf(error)}`, error: true };
        await this.read();
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  key(e, cx) {
    if (e.key === "s" && (e.modifiers.platform || e.modifiers.control)) {
      cx.stop_propagation();
      this.save(cx);
    } else if (e.key === "escape" && this.open !== null) {
      cx.stop_propagation();
      if (this.asking !== null) this.asking = null;
      else this.go(null, cx);
      cx.notify();
    }
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  render(t) {
    return v_flex()
      .id("schedules")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(t.canvas)
      .text_color(t.foreground)
      .text_size(13)
      .on_key_down((e, cx) => this.key(e, cx))
      .child(
        h_flex()
          .flex_none()
          .px(16)
          .py(10)
          .gap(10)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(div().flex_1().font_semibold().child(`Schedules · ${this.slug}`))
          .child(formButton(t, "schedule-new", "New schedule", (cx) => this.go(NEW, cx))),
      )
      .child(
        v_flex()
          .id("schedules-body")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(16)
          .gap(16)
          .child(this.lines(t))
          .when(this.open !== null, (el) => el.child(this.editor(t))),
      )
      .children(this.bars(t));
  }

  lines(t) {
    const schedules = this.schedules();
    const note = (text, error = false) =>
      div()
        .text_color(error ? t.blocked : t.dim)
        .child(text);
    const error = this.list.error ?? this.workflow.error;
    if (schedules === undefined) {
      const state = this.client.state;
      return note(error?.message ?? state.error ?? "Loading…", error !== null);
    }
    return v_flex()
      .gap(4)
      .when(error !== null, (el) => el.child(note(error?.message ?? "", true)))
      .when(schedules.length === 0, (el) =>
        el.child(note("No schedules. One creates a ticket from a template at set times.")),
      )
      .children(
        schedules.map((schedule) => {
          const line = scheduleLine(schedule);
          const small = (text) =>
            div().flex_none().text_size(SMALL).text_color(t.muted).child(text);
          return h_flex()
            .id(`schedule-${line.id}`)
            .px(10)
            .py(6)
            .gap(10)
            .items_center()
            .rounded(6)
            .border(1)
            .border_color(line.id === this.open ? t.accent : t.border)
            .bg(line.id === this.open ? t.selected : t.surface)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.go(line.id, cx))
            .child(
              formButton(
                t,
                `schedule-switch-${line.id}`,
                line.enabled ? "On" : "Off",
                (cx) => this.toggle(schedule, cx),
                { primary: line.enabled, disabled: this.switching !== null },
              ).tooltip(line.enabled ? `Disable ${line.id}` : `Enable ${line.id}`),
            )
            .child(div().flex_1().min_w(0).truncate().child(line.title))
            .child(small(`${line.id} · ${line.when}`))
            .child(small(line.next));
        }),
      );
  }

  editor(t) {
    const { base } = this.form;
    if (this.gone()) {
      return div().text_color(t.blocked).child(`There is no schedule ${this.open}.`);
    }
    const heading = (text) => div().pt(4).font_semibold().child(text);
    return v_flex()
      .id("schedule-editor")
      .gap(8)
      .pt(12)
      .border_t(1)
      .border_color(t.border)
      .child(heading(base?.id ?? "New schedule"))
      .when(base !== null, (el) =>
        el.child(
          div()
            .text_size(SMALL)
            .text_color(t.muted)
            .child(`Next run: ${base === null ? "" : scheduleLine(base).next}`),
        ),
      )
      .children(SCHEDULE_OWN_FIELDS.map((field) => this.row(t, field)))
      .child(heading("The ticket it creates"))
      .children(TEMPLATE_FIELDS.map((field) => this.row(t, field)))
      .child(this.row(t, "body"));
  }

  /** @param {ScheduleField} field */
  row(t, field) {
    const problems = this.problems.get(field);
    return formRow(t, SCHEDULE_FIELD_NAMES[field], this.control(t, field, problems !== undefined), {
      edited: field in this.form.edits,
      problems,
    });
  }

  /** @param {ScheduleField} field */
  control(t, field, problem) {
    const text = scheduleText(this.form, field, this.states());
    // The id names the file, so only a new schedule's is typed.
    if (field === "id" && this.form.base !== null) return div().pt(4).child(text);
    if (field === "permissions") {
      const asked = listed(text);
      const sets = setsToAskFor(this.sets.data?.sets);
      // One the schedule asks for shows even when config.toml no longer has it.
      const names = [...new Set([...sets.map((set) => set.name), ...asked])];
      if (names.length === 0) {
        return div().pt(4).text_color(t.dim).child("config.toml defines none");
      }
      return formChips(
        t,
        "schedule-set",
        names.map((name) => ({ value: name, label: name })),
        (name) => asked.includes(name),
        (name, cx) => this.edit(field, toggleListed(text, name), cx),
      );
    }
    const choices = scheduleChoices(field, this.states());
    if (choices === null) return this.fields.control(t, field, problem);
    const known = choices.some((choice) => choice.value === text);
    return formChips(
      t,
      `schedule-${field}`,
      known ? choices : [{ value: text, label: text }, ...choices],
      (value) => value === text,
      (value, cx) => this.edit(field, value, cx),
    );
  }

  /** What changed elsewhere, then the question or the editor's buttons. */
  bars(t) {
    if (checking()) return [this.conflicts(t), this.askBar(t, { kind: "delete" }), this.saveBar(t)];
    if (this.open === null) return this.message === null ? [] : [formBar(t, this.message, [])];
    const bar = this.asking === null ? this.saveBar(t) : this.askBar(t, this.asking);
    return scheduleConflicts(this.form).length > 0 ? [this.conflicts(t), bar] : [bar];
  }

  conflicts(t) {
    const settle = (id, label, step) =>
      formButton(t, id, label, (cx) => {
        this.setForm(step(this.form));
        this.message = null;
        cx.notify();
      });
    return v_flex()
      .id("schedule-conflict")
      .flex_none()
      .px(16)
      .py(8)
      .gap(4)
      .border_t(1)
      .border_color(t.blocked)
      .bg(t.surface)
      .text_size(SMALL)
      .child(div().font_semibold().child("Changed elsewhere while you edited:"))
      .children(
        scheduleConflicts(this.form).map((c) =>
          div().child(`${c.label}: now ${c.theirs || "empty"}; yours ${c.mine || "empty"}`),
        ),
      )
      .child(
        h_flex()
          .gap(8)
          .child(settle("schedule-keep-mine", "Keep mine", keepMySchedule))
          .child(settle("schedule-take-theirs", "Take theirs", takeTheirSchedule)),
      );
  }

  /** @param {{ kind: "delete" } | { kind: "leave"; to: string | null }} asking */
  askBar(t, asking) {
    const keep = (label) =>
      formButton(t, "schedule-keep", label, (cx) => {
        this.asking = null;
        cx.notify();
      });
    if (asking.kind === "delete") {
      const question = deleteScheduleQuestion(this.form.base?.id ?? "");
      return formBar(t, { text: question, error: true }, [
        keep("Keep it"),
        formButton(t, "schedule-delete-confirm", "Delete", (cx) => this.remove(cx), {
          danger: true,
        }),
      ]);
    }
    return formBar(t, { text: "Leave without saving this schedule?", error: true }, [
      keep("Stay"),
      formButton(
        t,
        "schedule-leave",
        "Discard the changes",
        (cx) => {
          this.show(asking.to);
          cx.notify();
        },
        { danger: true },
      ),
    ]);
  }

  saveBar(t) {
    const blocker = this.saveBlocker();
    const idle = this.busy || !this.dirty();
    return formBar(t, this.message, [
      ...(this.form.base === null || this.gone()
        ? []
        : [
            formButton(
              t,
              "schedule-delete",
              "Delete…",
              (cx) => {
                this.asking = { kind: "delete" };
                cx.notify();
              },
              { danger: true, disabled: this.busy },
            ),
          ]),
      formButton(
        t,
        "schedule-revert",
        "Revert",
        (cx) => {
          this.show(this.open);
          cx.notify();
        },
        { disabled: idle },
      ),
      formButton(t, "schedule-close", "Close", (cx) => this.go(null, cx), { disabled: this.busy }),
      formButton(t, "schedule-save", this.busy ? "Saving…" : "Save", (cx) => this.save(cx), {
        primary: true,
        disabled: blocker !== null,
      }),
    ]);
  }
}

function textOf(error) {
  return error instanceof Error ? error.message : String(error?.message ?? error);
}
