/**
 * Deleting a project (spec §3.1 Settings view, §7.1): what it holds first,
 * then its name, then the deletion, and how to put it back. What is said and
 * sent is in `lib/view-actions.js`, shared with the web board.
 */

import { h_flex, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { FormFields, formButton, formChips, formRow } from "./lib/board-form.js";
import {
  projectFailed,
  projectPath,
  removalBody,
  removalChanged,
  removalDone,
  removalGoes,
  removalNamed,
  removalPath,
  removalStays,
  removalWarnings,
} from "./lib/view-actions.js";

/** @typedef {import("./lib/contract.js").RemovalPreview} RemovalPreview */
/** @typedef {import("./lib/contract.js").RemovalResult} RemovalResult */

const SMALL = 12;
const CLOSING = [
  { value: "keep", label: "leave them open" },
  { value: "close", label: "close them" },
];

export class DeletePanel {
  /**
   * @param {import("./lib/board-client.js").BoardClient} client
   * @param {{ handle: any; deleted: (result: RemovalResult, cx: any) => void }} host
   */
  constructor(client, host) {
    this.client = client;
    this.host = host;
    /** @type {string | null} */
    this.slug = null;
    /** @type {RemovalPreview | null} What the project holds, once asked. */
    this.preview = null;
    this.typed = "";
    this.closing = false;
    /** @type {"look" | "delete" | null} */
    this.busy = null;
    /** @type {{ text: string; error: boolean } | null} */
    this.message = null;
    this.fields = new FormFields({
      edit: (_field, text, cx) => {
        this.typed = text;
        cx.notify();
      },
      submit: (cx) => this.remove(cx),
      leave: () => host.handle.focus(),
    });
    this.fields.add("name", "the project's name");
  }

  release() {
    this.fields.release();
  }

  /** The project shown; the question is never another one's. @param {string | null} slug */
  show(slug) {
    if (slug === this.slug) return;
    this.slug = slug;
    this.keep();
  }

  keep() {
    this.preview = null;
    this.typed = "";
    this.closing = false;
    this.message = null;
    this.fields.show("name", "");
  }

  /**
   * @param {"look" | "delete"} busy
   * @param {string} failed
   * @param {(slug: string) => Promise<void>} work
   */
  start(busy, failed, cx, work) {
    const { slug } = this;
    if (slug === null || this.busy !== null) return;
    this.busy = busy;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await work(slug);
      } catch (error) {
        if (this.slug === slug) {
          this.preview = removalChanged(error) ?? this.preview;
          this.message = projectFailed(failed, error);
        }
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  look(cx) {
    this.start("look", "Not looked at", cx, async (slug) => {
      const preview = await this.client.request("GET", removalPath(slug));
      if (this.slug === slug) this.preview = /** @type {any} */ (preview);
    });
  }

  remove(cx) {
    const { preview, typed, closing } = this;
    if (preview === null || !removalNamed(preview, typed)) return;
    this.start("delete", "Not deleted", cx, async (slug) => {
      const body = removalBody(preview, typed, closing);
      const result = await this.client.request("DELETE", projectPath(slug), body);
      this.host.deleted(/** @type {any} */ (result), cx);
    });
  }

  render(t) {
    const { preview, busy, message } = this;
    const note =
      message === null
        ? []
        : [
            div()
              .text_size(SMALL)
              .text_color(message.error ? t.blocked : t.muted)
              .child(message.text),
          ];
    if (preview === null) {
      const label = busy === "look" ? "Looking at what it holds…" : "Delete project…";
      return v_flex()
        .id("delete-project")
        .gap(8)
        .child(
          h_flex().child(
            formButton(t, "delete-look", label, (cx) => this.look(cx), {
              danger: true,
              disabled: busy !== null,
            }),
          ),
        )
        .children(note);
    }
    const warnings = removalWarnings(preview);
    return v_flex()
      .id("delete-project")
      .gap(8)
      .child(list(t, `Deleting ${preview.name} takes away`, removalGoes(preview)))
      .when(warnings.length > 0, (el) => el.child(list(t, "Not merged", warnings, true)))
      .child(list(t, "These stay", removalStays(preview)))
      .when(preview.pull_requests.length > 0, (el) =>
        el.child(
          formRow(
            t,
            "Pull requests",
            formChips(
              t,
              "delete-pulls",
              CLOSING,
              (value) => (value === "close") === this.closing,
              (value, cx) => {
                this.closing = value === "close";
                cx.notify();
              },
            ),
          ),
        ),
      )
      .child(formRow(t, `Type ${preview.name}`, this.fields.control(t, "name", false)))
      .child(
        h_flex()
          .gap(8)
          .child(
            formButton(
              t,
              "delete-keep",
              "Keep it",
              (cx) => {
                this.keep();
                cx.notify();
              },
              { disabled: busy !== null },
            ),
          )
          .child(
            formButton(
              t,
              "delete-confirm",
              busy === "delete" ? "Deleting…" : "Delete project",
              (cx) => this.remove(cx),
              { danger: true, disabled: busy !== null || !removalNamed(preview, this.typed) },
            ),
          ),
      )
      .children(note);
  }
}

/** What is left of a project that was deleted: how to put it back. @param {RemovalResult} result */
export function deletedLines(result) {
  return v_flex()
    .id("deleted-project")
    .gap(4)
    .text_size(SMALL)
    .children(removalDone(result).map((text) => div().min_w(0).child(text)));
}

/** @param {string} title @param {string[]} lines */
function list(t, title, lines, problem = false) {
  return v_flex()
    .gap(2)
    .text_size(SMALL)
    .child(div().font_semibold().child(title))
    .children(
      lines.map((text) =>
        div()
          .min_w(0)
          .text_color(problem ? t.blocked : t.muted)
          .child(`• ${text}`),
      ),
    );
}
