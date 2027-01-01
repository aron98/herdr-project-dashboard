// Copied by mods/build.ts from mods/shared/board-form.js; do not edit.
/**
 * The pieces the forms of the board mods are drawn from (New ticket, New
 * from prompt, New project, Schedules, Chat): fields that keep their input
 * states, rows with the engine's problems under them, chips and buttons.
 * What a form means (its fields, what it sends, how a refusal reads) is in
 * `lib/view-actions.js`, shared with the web board.
 */
import { h_flex, Input, InputState, Textarea, TextareaState, v_flex } from "gpui-base";
import { div } from "gpui-kit";

const SMALL = 12;
const LABEL_W = 110;

/** The typed fields of a form, each with its input state. */
export class FormFields {
  /**
   * @param {{
   *   edit: (field: string, text: string, cx: any) => void;
   *   submit?: (cx: any) => void;
   *   leave: (field: string) => void;
   * }} on `submit`: Enter in a one-line field. `leave`: Esc in a field.
   */
  constructor(on) {
    this.on = on;
    /** @type {Map<string, { state: any; rows: number; text: string }>} `text`: what it last showed. */
    this.fields = new Map();
  }

  /**
   * Adds a field that isn't there yet. Never while drawing: the app makes
   * input states only outside `render`.
   *
   * @param {string} field
   * @param {string} placeholder
   * @param {number} [rows] More than one line: a text area.
   */
  add(field, placeholder, rows = 1) {
    if (this.fields.has(field)) return;
    const state =
      rows > 1 ? TextareaState.new({ placeholder, rows }) : InputState.new({ placeholder });
    const entry = { state, rows, text: "" };
    this.fields.set(field, entry);
    state.on("change", (_e, cx) => {
      const text = state.value();
      // What the view itself put in is no edit.
      if (text === entry.text) return;
      entry.text = text;
      this.on.edit(field, text, cx);
    });
    if (rows === 1) state.on("submit", (_e, cx) => this.on.submit?.(cx));
  }

  /** @param {string} field @param {string} text */
  show(field, text) {
    const entry = this.fields.get(field);
    if (entry === undefined || entry.text === text) return;
    entry.text = text;
    entry.state.set_value(text);
  }

  /** What the field holds. @param {string} field */
  text(field) {
    return this.fields.get(field)?.text ?? "";
  }

  /** @param {string} field */
  focus(field) {
    this.fields.get(field)?.state.focus();
  }

  /** The field's control; Esc in it only leaves the field. */
  control(t, field, problem = false) {
    const entry = this.fields.get(field);
    if (entry === undefined) return div();
    return div()
      .rounded(5)
      .border(1)
      .border_color(problem ? t.blocked : t.input)
      .bg(t.background)
      .px(6)
      .child(entry.rows > 1 ? Textarea.new(entry.state) : Input.new(entry.state))
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        this.on.leave(field);
        cx.notify();
      });
  }

  release() {
    for (const { state } of this.fields.values()) state.release();
  }
}

/**
 * A label, its control and the engine's problems with it.
 *
 * @param {any} t
 * @param {string} label
 * @param {any} control
 * @param {{ edited?: boolean; problems?: readonly string[] | undefined }} [options]
 */
export function formRow(t, label, control, { edited = false, problems = [] } = {}) {
  return h_flex()
    .gap(8)
    .items_start()
    .child(
      div()
        .w(LABEL_W)
        .flex_none()
        .pt(4)
        .text_color(edited ? t.foreground : t.muted)
        .child(label),
    )
    .child(
      v_flex()
        .flex_1()
        .min_w(0)
        .gap(2)
        .child(control)
        .children(problems.map((p) => div().text_size(SMALL).text_color(t.blocked).child(p))),
    );
}

/**
 * Values to pick from.
 *
 * @param {any} t
 * @param {string} id
 * @param {readonly { value: string; label: string; tooltip?: string }[]} choices
 * @param {(value: string) => boolean} isOn
 * @param {(value: string, cx: any) => void} pick
 */
export function formChips(t, id, choices, isOn, pick) {
  return h_flex()
    .gap(4)
    .flex_wrap()
    .children(
      choices.map(({ value, label, tooltip }) => {
        const on = isOn(value);
        return div()
          .id(`${id}-${value || "unset"}`)
          .px(8)
          .py(2)
          .rounded(10)
          .border(1)
          .border_color(on ? t.accent : t.border)
          .bg(on ? t.selected : t.background)
          .text_color(on ? t.foreground : t.muted)
          .text_size(SMALL)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .when(tooltip !== undefined, (el) => el.tooltip(tooltip))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            pick(value, cx);
          })
          .child(label);
      }),
    );
}

/**
 * @param {any} t
 * @param {string} id
 * @param {string} label
 * @param {(cx: any) => void} onClick
 * @param {{ primary?: boolean; danger?: boolean; disabled?: boolean }} [options]
 */
export function formButton(t, id, label, onClick, options = {}) {
  const { primary = false, danger = false, disabled = false } = options;
  return div()
    .id(id)
    .flex_none()
    .px(10)
    .py(3)
    .rounded(5)
    .text_size(SMALL)
    .bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : danger ? t.blocked : t.foreground)
    .when(disabled, (el) => el.opacity(0.45))
    .when(!disabled, (el) =>
      el
        .cursor_pointer()
        .hover((s) => (primary ? s.opacity(0.9) : s.bg(t.hover)))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        }),
    )
    .child(label);
}

/**
 * The bar under a form: what it says, then its buttons.
 *
 * @param {any} t
 * @param {{ text: string; error: boolean } | null} message
 * @param {any[]} buttons
 */
export function formBar(t, message, buttons) {
  return h_flex()
    .flex_none()
    .px(16)
    .py(8)
    .gap(8)
    .items_center()
    .border_t(1)
    .border_color(t.border)
    .child(
      div()
        .flex_1()
        .min_w(0)
        .text_size(SMALL)
        .text_color(message?.error ? t.blocked : t.muted)
        .child(message?.text ?? ""),
    )
    .children(buttons);
}
