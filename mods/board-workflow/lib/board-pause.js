// Copied by mods/build.ts from mods/shared/board-pause.js; do not edit.
/**
 * Pause and Resume (spec §3.1, §7.1), of one project (the board, its
 * settings) or of every project (the pulse): what is paused, the question
 * about the running agents, and what came of it. What is said and sent is in
 * `lib/view-actions.js`, shared with the web board; the mod passes it in.
 */
import { h_flex, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { formButton } from "./board-form.js";

/** @typedef {typeof import("@herdr-board/core/view-actions")} Views */
/** @typedef {{ since: string; all?: boolean }} Paused */

const SMALL = 12;

export class PauseControl {
  /**
   * @param {import("./board-client.js").BoardClient} client
   * @param {Views} views `lib/view-actions.js`.
   * @param {string | null} project `null`: every project.
   * @param {() => Promise<unknown>} reload Reads again what says whether it is paused.
   */
  constructor(client, views, project, reload) {
    this.client = client;
    this.views = views;
    this.project = project;
    this.reload = reload;
    this.asking = false;
    this.busy = false;
    /** @type {{ text: string; error: boolean } | null} */
    this.message = null;
  }

  /** Another project is shown: its question and messages aren't this one's. @param {string | null} project */
  moveTo(project) {
    if (project === this.project) return;
    this.project = project;
    this.asking = false;
    this.message = null;
  }

  /** @param {string} failed @param {(project: string | null) => Promise<{ text: string; error: boolean }>} work */
  start(failed, cx, work) {
    if (this.busy) return;
    const { project } = this;
    this.busy = true;
    this.asking = false;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let message;
      try {
        message = await work(project);
      } catch (error) {
        message = this.views.projectFailed(failed, error);
      }
      this.busy = false;
      if (this.project === project) this.message = message;
      await this.reload();
      cx.notify();
    });
  }

  /** @param {"finish" | "end"} agents */
  pause(agents, cx) {
    this.start("Not paused", cx, async (project) => {
      const path = this.views.pausePath(project, "pause");
      const answer = await this.client.request("POST", path, { agents });
      return this.views.pauseDone(project, agents, /** @type {any} */ (answer));
    });
  }

  resume(cx) {
    this.start("Not resumed", cx, async (project) => {
      await this.client.request("POST", this.views.pausePath(project, "resume"), {});
      return this.views.resumeDone(project);
    });
  }

  /** Pause, or Resume; not for one project while everything is paused. @param {Paused | undefined} paused */
  button(t, paused) {
    const what = this.project === null ? " everything" : "";
    if (paused === undefined) {
      const ask = (cx) => {
        this.asking = true;
        cx.notify();
      };
      return formButton(t, "pause", this.busy ? "Sending…" : `Pause${what}`, ask, {
        disabled: this.busy,
      });
    }
    if (this.project !== null && paused.all !== false) return null;
    return formButton(
      t,
      "resume",
      this.busy ? "Sending…" : `Resume${what}`,
      (cx) => this.resume(cx),
      { disabled: this.busy },
    );
  }

  /** What is paused, the question and the last answer; `null` when there is nothing to say. */
  note(t, /** @type {Paused | undefined} */ paused) {
    const lines = [];
    if (paused !== undefined) {
      const where =
        this.project !== null && paused.all !== false ? " (resume everything in the pulse)" : "";
      const text = `⏸ ${this.views.pausedText(paused)}${where}`;
      lines.push(div().id("paused").text_color(t.blocked).child(text));
    }
    if (this.asking && paused === undefined) lines.push(this.question(t));
    if (this.message !== null) {
      const { text, error } = this.message;
      lines.push(
        div()
          .id("pause-message")
          .text_color(error ? t.blocked : t.muted)
          .child(text),
      );
    }
    if (lines.length === 0) return null;
    return v_flex().id("pause-note").gap(4).text_size(SMALL).children(lines);
  }

  question(t) {
    const asked = this.views.pauseQuestion(this.project);
    return v_flex()
      .gap(6)
      .child(div().min_w(0).whitespace_normal().child(asked.text))
      .child(
        h_flex()
          .gap(8)
          .flex_wrap()
          .child(
            formButton(t, "pause-keep", asked.keep, (cx) => {
              this.asking = false;
              cx.notify();
            }),
          )
          .child(formButton(t, "pause-finish", asked.finish, (cx) => this.pause("finish", cx)))
          .child(
            formButton(t, "pause-end", asked.end, (cx) => this.pause("end", cx), { danger: true }),
          ),
      );
  }
}
