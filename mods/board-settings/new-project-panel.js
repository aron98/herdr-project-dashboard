/**
 * New project (spec §3.1 Settings view): the settings `board project add`
 * takes and a clone path per node, with Create (`POST /v1/projects`). The
 * engine's problems show under the fields; the new project's board opens.
 */

import { h_flex, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { FormFields, formButton, formChips, formRow } from "./lib/board-form.js";
import {
  cloneField,
  missingProjectFields,
  newProjectBody,
  newProjectProblems,
  PROJECT_FIELD_INFO,
  PROJECT_FIELDS,
  PROJECTS_PATH,
  projectFieldLabel,
  projectFormDirty,
  withoutField,
} from "./lib/view-actions.js";

/** @typedef {import("./lib/view-actions.js").ProjectField} ProjectField */

const SMALL = 12;

export class NewProjectPanel {
  /**
   * @param {import("./lib/board-client.js").BoardClient} client
   * @param {{ handle: any; created: (slug: string, cx: any) => void }} host
   */
  constructor(client, host) {
    this.client = client;
    this.host = host;
    /** @type {import("./lib/view-actions.js").ProjectText} */
    this.text = {};
    /** @type {string[]} */
    this.nodes = [];
    /** @type {Map<string, string[]>} */
    this.problems = new Map();
    /** @type {{ text: string; error: boolean } | null} */
    this.message = null;
    this.busy = false;
    this.fields = new FormFields({
      edit: (field, text, cx) => this.edit(/** @type {ProjectField} */ (field), text, cx),
      submit: (cx) => this.create(cx),
      leave: () => this.host.handle.focus(),
    });
    for (const field of PROJECT_FIELDS) {
      if (field !== "default_node") this.fields.add(field, PROJECT_FIELD_INFO[field].hint);
    }
  }

  release() {
    this.fields.release();
  }

  /** The nodes a clone can be on. Never while drawing: a new one gets its input. */
  setNodes(nodes) {
    this.nodes = [...nodes];
    for (const node of nodes) {
      this.fields.add(cloneField(node), "where the repository is cloned on this node");
    }
  }

  dirty() {
    return projectFormDirty(this.text);
  }

  /**
   * @param {ProjectField} field
   * @param {string} text
   */
  edit(field, text, cx) {
    this.text = { ...this.text, [field]: text };
    this.problems = withoutField(this.problems, field);
    this.message = null;
    cx.notify();
  }

  clear() {
    for (const field of Object.keys(this.text)) this.fields.show(field, "");
    this.text = {};
    this.problems = new Map();
    this.message = null;
  }

  create(cx) {
    if (this.busy || missingProjectFields(this.text).length > 0) return;
    this.busy = true;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const answer = /** @type {any} */ (
          await this.client.request("POST", PROJECTS_PATH, newProjectBody(this.text))
        );
        this.clear();
        this.host.created(answer.project.slug, cx);
      } catch (error) {
        const refused = newProjectProblems(error);
        this.problems = refused.fields;
        this.message = { text: refused.message, error: true };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  render(t) {
    const missing = missingProjectFields(this.text);
    return v_flex()
      .id("new-project")
      .gap(8)
      .child(div().text_size(16).font_semibold().child("New project"))
      .children(PROJECT_FIELDS.map((field) => this.row(t, field)))
      .children(this.nodes.map((node) => this.row(t, cloneField(node))))
      .child(
        h_flex()
          .pt(8)
          .gap(8)
          .items_center()
          .child(
            formButton(
              t,
              "project-create",
              this.busy ? "Creating…" : "Create",
              (cx) => this.create(cx),
              { primary: true, disabled: this.busy || missing.length > 0 },
            ),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .text_size(SMALL)
              .text_color(this.message?.error ? t.blocked : t.muted)
              .child(
                this.message?.text ?? (missing.length > 0 ? `Needs ${missing.join(", ")}` : ""),
              ),
          ),
      );
  }

  /** @param {ProjectField} field */
  row(t, field) {
    const problems = this.problems.get(field);
    const control =
      field === "default_node"
        ? formChips(
            t,
            "project-node",
            [
              { value: "", label: PROJECT_FIELD_INFO.default_node.hint },
              ...this.nodes.map((node) => ({ value: node, label: node })),
            ],
            (node) => node === (this.text.default_node ?? ""),
            (node, cx) => this.edit("default_node", node, cx),
          )
        : this.fields.control(t, field, problems !== undefined);
    return formRow(t, projectFieldLabel(field), control, {
      edited: (this.text[field] ?? "") !== "",
      problems,
    });
  }
}
