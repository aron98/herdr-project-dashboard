/**
 * New from prompt (spec §3.1, §9.1): asks for the prompt and starts a
 * planning run, whose draft arrives in the inbox. board-ticket shows it
 * instead of a ticket with `props: {plan: true, project?}`: the board's
 * toolbar opens it as a dialog, the palette ("Board: new from prompt") as a
 * tab, where the project is picked first.
 */

import { v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { checking, closeOverlay, notify } from "herdr";
import { FormFields, formBar, formButton, formRow } from "./lib/board-form.js";
import { planOutcome, planPath } from "./lib/view-actions.js";
import { projectChips } from "./project-chips.js";

export class PlanPanel {
  /**
   * @param {string | null} project
   * @param {import("./lib/board-client.js").BoardClient} client
   * @param {{ overlay: string | null; handle: any; projects: import("./lib/board-client.js").Resource<any> }} host
   */
  constructor(project, client, host) {
    /** Whether the project came with the props, so there is none to pick. */
    this.fixed = project !== null;
    this.project = project;
    this.client = client;
    this.overlay = host.overlay;
    this.handle = host.handle;
    this.projects = host.projects;
    this.prompt = "";
    /** @type {{ text: string; error: boolean } | null} */
    this.message = null;
    /** Whether Esc is asking before the prompt is thrown away. */
    this.asking = false;
    this.busy = false;
    this.fields = new FormFields({
      edit: (_field, text, cx) => {
        this.prompt = text;
        this.message = null;
        this.asking = false;
        cx.notify();
      },
      leave: () => this.handle.focus(),
    });
    this.fields.add("prompt", "Add dark mode to the settings page, and tests for it", 10);
  }

  release() {
    this.fields.release();
  }

  ready() {
    return this.project !== null && this.prompt.trim() !== "" && !this.busy;
  }

  start(cx) {
    const project = this.project;
    if (project === null || !this.ready()) return;
    const prompt = this.prompt;
    this.busy = true;
    this.message = null;
    this.asking = false;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const answer = await this.client.request("POST", planPath(project), { prompt });
        const outcome = planOutcome(/** @type {any} */ (answer));
        this.message = outcome;
        if (outcome.error) return;
        // What was typed meanwhile is another prompt: it stays.
        if (this.prompt === prompt) {
          this.prompt = "";
          this.fields.show("prompt", "");
          if (this.overlay !== null) {
            if (!checking()) notify({ title: project, body: outcome.text, level: "info" });
            closeOverlay(this.overlay);
          }
        }
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        this.message = { text: why, error: true };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  /** Esc outside the field, or the Esc button: a typed prompt asks first. */
  escape(cx) {
    if (this.asking) this.asking = false;
    else if (this.prompt.trim() !== "") this.asking = true;
    else if (this.overlay !== null) closeOverlay(this.overlay);
    cx.notify();
  }

  render(t) {
    return v_flex()
      .id("board-plan")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(this.overlay !== null ? t.popover : t.surface)
      .text_color(t.foreground)
      .text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "enter" && (e.modifiers.platform || e.modifiers.control)) {
          cx.stop_propagation();
          this.start(cx);
        } else if (e.key === "escape" && this.overlay !== null) {
          cx.stop_propagation();
          this.escape(cx);
        }
      })
      .child(
        v_flex()
          .id("plan-form")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(16)
          .gap(10)
          .child(
            div()
              .text_size(16)
              .font_semibold()
              .child(this.fixed ? `New from prompt · ${this.project}` : "New from prompt"),
          )
          .child(
            div()
              .text_color(t.muted)
              .child(
                "A planning agent breaks it down into tickets; its draft arrives in the inbox.",
              ),
          )
          .when(!this.fixed, (el) =>
            el.child(
              formRow(
                t,
                "Project",
                projectChips(t, this.projects, this.project, (slug, cx) => {
                  this.project = slug;
                  cx.notify();
                }),
              ),
            ),
          )
          .child(div().text_color(t.muted).child("What should be done?"))
          .child(this.fields.control(t, "prompt")),
      )
      .children(
        checking() ? [this.askBar(t), this.bar(t)] : [this.asking ? this.askBar(t) : this.bar(t)],
      );
  }

  askBar(t) {
    return formBar(t, { text: "Close without sending the prompt?", error: true }, [
      formButton(t, "plan-keep", "Keep writing", (cx) => {
        this.asking = false;
        cx.notify();
      }),
      formButton(
        t,
        "plan-discard",
        "Discard and close",
        () => {
          if (this.overlay !== null) closeOverlay(this.overlay);
        },
        { danger: true },
      ),
    ]);
  }

  bar(t) {
    return formBar(t, this.message, [
      ...(this.overlay !== null ? [formButton(t, "plan-esc", "Esc", (cx) => this.escape(cx))] : []),
      formButton(
        t,
        "plan-start",
        this.busy ? "Starting…" : "Start planning",
        (cx) => this.start(cx),
        { primary: true, disabled: !this.ready() },
      ),
    ]);
  }
}
