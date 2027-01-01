/**
 * board-workflow: the workflow editor (§3.1, Workflow editor), opened from
 * the board's toolbar as a tab with `props: {project}`.
 *
 * - Canvas: states are boxes coloured by category, with their place in the
 *   board's column order; transitions are arrows labelled with their actors
 *   (H, A, S) and guard count. Boxes without a position are placed by
 *   category; moved boxes keep theirs in the file's `[layout]`.
 * - Editing: double-click on empty canvas (or "+ State") adds a state;
 *   double-click on a box renames it in place. Drag a box to move it; drag
 *   from a box's edge to another box to draw a transition. Click to select;
 *   the side panel edits the selection. Delete (or the panel) deletes it; a
 *   state with tickets asks where they go first.
 * - Validation runs on every edit (the shared model in
 *   `lib/workflow-editor.js`); problems are listed under the canvas and
 *   marked on the boxes and arrows. Save is disabled while there are any.
 * - Save (or ⌘S) sends `PUT /v1/projects/:slug/workflow` with the deleted
 *   states' ticket moves. Close asks inside the tab before dropping unsaved
 *   changes.
 * - A project without its own workflow shows the effective one read-only,
 *   with "Customise for this project", which copies it into the project's
 *   file.
 *
 * Props: `{ "project": "<slug>", "client_toml": "/path/client.toml" }`.
 */

import { h_flex, Input, InputState, v_flex } from "gpui-base";
import { div, PathBuilder, View } from "gpui-kit";
import { checking, focused, notify, panes, props, run, settings, theme } from "herdr";
import { createBoardClient, startBoardClient } from "./lib/board-io.js";
import { DEFAULT_WORKFLOW, GUARDS } from "./lib/contract.js";
import {
  addState,
  addTransition,
  deleteState,
  deleteTransition,
  isIdLocked,
  moveState,
  saveBody,
  setBoardOrder,
  ticketCount,
  updateState,
  updateTransition,
} from "./lib/workflow-editor.js";
import {
  ACTOR_NAMES,
  ACTOR_ORDER,
  arrowShapes,
  CATEGORIES,
  CATEGORY_COLOURS,
  canvasSize,
  closeAction,
  customiseBody,
  editorGraph,
  effectChoices,
  effectLabel,
  finishRenaming,
  hasEffect,
  isDirty,
  keepSelection,
  loadEditor,
  movedText,
  moveTargets,
  moveTo,
  needsTicketReload,
  newBoxPosition,
  ownTab,
  placeTickets,
  pressAt,
  projectFromProps,
  refreshEditor,
  releaseAt,
  saveBlocker,
  saveProblems,
  scheduleReferences,
  schedulesPath,
  signature,
  ticketCounts,
  ticketsPath,
  toggle,
  toggleEffect,
  transitionTitle,
  unplacedTickets,
  workflowFileProblems,
  workflowPath,
} from "./workflow.js";

/** @typedef {import("./workflow.js").Selection} Selection */
/** @typedef {import("./workflow.js").Gesture} Gesture */
/** @typedef {import("./workflow.js").WorkflowView} WorkflowView */
/** @typedef {import("./lib/workflow-editor.js").WorkflowEditor} WorkflowEditor */
/** @typedef {import("./lib/workflow-editor.js").EditResult} EditResult */

const TEXT = 13;
const SMALL = 11.5;
const TOOLBAR_H = 40;
const PANEL_W = 300;

const STATUS_TEXT = {
  starting: "Connecting…",
  offline: "Engine unreachable",
  unauthorized: "Token refused",
  unconfigured: "Not set up",
  stopped: "Stopped",
};

export default class WorkflowEditorView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.slug = projectFromProps(p);
    this.client = createBoardClient(
      typeof p.client_toml === "string" ? { configPath: p.client_toml } : {},
    );
    const mine = (change) => "project" in change && change.project === this.slug;
    /** @type {import("./lib/board-client.js").Resource<WorkflowView>} */
    this.view = this.client.resource(this.slug === null ? null : workflowPath(this.slug), {
      affects: (change) => change.kind === "project" && mine(change),
    });
    this.tickets = this.client.resource(this.slug === null ? null : ticketsPath(this.slug), {
      affects: (change) => change.kind === "ticket" && mine(change),
    });
    /** @type {import("./lib/board-client.js").Resource<any>} The engine's problems with the files. */
    this.health = this.client.resource("/v1/health", {
      affects: (change) => change.kind === "project",
    });
    this.schedules = this.client.resource(this.slug === null ? null : schedulesPath(this.slug), {
      affects: (change) => change.kind === "schedule" && mine(change),
    });

    /** @type {WorkflowEditor | null} */
    this.editor = null;
    /** The signature of the editor as loaded or last saved. */
    this.baseline = "";
    /** The loads the editor was made from, to see a newer one. */
    this.loadedFrom = /** @type {unknown[]} */ ([]);
    /** @type {import("./lib/contract.js").Workflow | null} The saved workflow the editor was loaded from. */
    this.loadedWorkflow = null;
    /** Whether the saved workflow changed elsewhere while there were unsaved changes. */
    this.changedElsewhere = false;
    /** @type {Selection | null} */
    this.selection = null;
    /** @type {Gesture | null} */
    this.gesture = null;
    /** @type {string | null} The state being renamed in place. */
    this.renaming = null;
    /** @type {string | null} The state whose tickets need a target before it is deleted. */
    this.deleting = null;
    this.asking = false;
    this.saving = false;
    /** @type {{ text: string; error: boolean } | null} */
    this.message = null;
    /** @type {string[]} The engine's problems with the last save. */
    this.saveErrors = [];
    /** The canvas's visible area, in written px. */
    this.area = { width: 0, height: 0 };

    this.handle = cx.focus_handle();
    this.nameInput = InputState.new({ placeholder: "State name" });
    this.nameInput.on("submit", (_e, cx) => this.finishRename(cx));

    if (checking()) {
      this.preview();
      return;
    }
    startBoardClient(this.client, cx, () => this.sync());
  }

  async close() {
    this.nameInput.release();
    await this.client.stop();
  }

  /**
   * During `herdr-app check` there is no engine: draw the default workflow,
   * editable, with a state selected and a box being moved, so the check
   * goes through the canvas and the side panel.
   */
  preview() {
    this.view.data = {
      project: "check",
      workflow: DEFAULT_WORKFLOW,
      customised: true,
      global: false,
      profiles: ["implementer", "reviewer"],
    };
    this.health.data = {
      problems: { invalid_files: [{ path: "workflow.toml", field: "states.0", message: "Check" }] },
    };
    this.editor = loadEditor(this.view.data, { refined: 2 }, { refined: ["schedule nightly"] });
    this.baseline = "";
    this.selection = { kind: "state", id: "refined" };
    this.deleting = "refined";
    this.gesture = {
      kind: "connect",
      from: "todo",
      start: { x: 0, y: 0 },
      point: { x: 200, y: 200 },
      moved: true,
    };
    this.asking = true;
    this.message = { text: "Check", error: false };
  }

  // ── State ──────────────────────────────────────────────────────────────────

  customised() {
    return this.view.data?.customised === true;
  }

  editable() {
    return this.customised() && !this.saving;
  }

  dirty() {
    return this.editor !== null && isDirty(this.editor, this.baseline);
  }

  /**
   * After a load: (re)builds the editor from the engine's answers. Unsaved
   * changes are kept: the editor then takes only the new ticket counts and
   * references, and notes when the saved workflow changed elsewhere.
   */
  sync() {
    const view = this.view.data;
    if (view === undefined || this.tickets.data === undefined) return;
    if (this.schedules.data === undefined && this.schedules.error === null) return;
    const from = [this.view.loadedAt, this.tickets.loadedAt, this.schedules.loadedAt];
    if (from.every((x, i) => x === this.loadedFrom[i])) return;
    this.loadedFrom = from;
    const tickets = ticketCounts(this.tickets.data);
    const references = scheduleReferences(this.schedules.data);
    if (this.editor !== null && this.loadedWorkflow !== null && this.dirty()) {
      const fresh = refreshEditor(this.editor, view, tickets, references, this.loadedWorkflow);
      this.editor = fresh.editor;
      this.changedElsewhere = fresh.changedElsewhere;
      this.selection = keepSelection(this.selection, this.editor);
      return;
    }
    this.editor = loadEditor(view, tickets, references);
    this.loadedWorkflow = view.workflow;
    this.changedElsewhere = false;
    this.baseline = signature(this.editor);
    this.selection = keepSelection(this.selection, this.editor);
    this.deleting = null;
  }

  /**
   * Applies an edit: the new editor, or the reason it was refused (a toast).
   *
   * @param {EditResult} result
   */
  apply(result, cx) {
    if (!result.ok) {
      this.message = { text: result.error.message, error: true };
    } else {
      this.editor = result.editor;
      this.selection = keepSelection(this.selection, this.editor);
      this.message = null;
      this.saveErrors = [];
      this.asking = false;
    }
    cx.notify();
  }

  /** @param {(editor: WorkflowEditor) => EditResult} edit */
  edit(edit, cx) {
    if (this.editor === null || !this.editable()) return;
    this.apply(edit(this.editor), cx);
  }

  addStateAt(position, cx) {
    if (this.editor === null) return;
    const result = addState(this.editor, { name: "New state", position });
    if (result.ok) {
      const before = new Set(this.editor.workflow.states.map((s) => s.id));
      const added = result.editor.workflow.states.find((s) => !before.has(s.id));
      this.apply(result, cx);
      if (added) {
        this.selection = { kind: "state", id: added.id };
        this.startRename(added.id);
      }
      return;
    }
    this.apply(result, cx);
  }

  startRename(id) {
    const state = this.editor?.workflow.states.find((s) => s.id === id);
    if (!state || !this.editable()) return;
    this.renaming = id;
    this.nameInput.set_value(state.name);
    this.nameInput.focus();
  }

  /**
   * Ends renaming in place, by Enter or by a press elsewhere on the canvas
   * (whose release redraws, so it passes no `cx`).
   */
  finishRename(cx) {
    const id = this.renaming;
    if (id === null || this.editor === null) return;
    this.renaming = null;
    const done = finishRenaming(this.editor, id, this.nameInput.value(), this.editable());
    if (done.ok) {
      // The id may follow the name: the selection follows the state.
      this.editor = done.editor;
      this.selection = done.selection;
      this.message = null;
      this.saveErrors = [];
      this.asking = false;
    } else {
      this.message = { text: done.message, error: true };
    }
    this.handle.focus();
    cx?.notify();
  }

  cancelRename(cx) {
    this.renaming = null;
    this.handle.focus();
    cx.notify();
  }

  /** Deletes the selection (the Delete key or the panel). */
  deleteSelection(cx) {
    const editor = this.editor;
    const selection = this.selection;
    if (editor === null || selection === null || !this.editable()) return;
    if (selection.kind === "transition") {
      this.apply(deleteTransition(editor, selection.index), cx);
      return;
    }
    if (ticketCount(editor, selection.id) > 0) {
      // Where its tickets go is chosen in the panel first (§3.1).
      this.deleting = selection.id;
      cx.notify();
      return;
    }
    this.apply(deleteState(editor, selection.id), cx);
  }

  /** Deletes the state being deleted, its tickets going to `target`. */
  deleteInto(target, cx) {
    const id = this.deleting;
    if (id === null) return;
    this.deleting = null;
    this.edit((e) => deleteState(e, id, { ticketsTo: target }), cx);
  }

  revert(cx) {
    this.loadedFrom = [];
    this.editor = null;
    this.asking = false;
    this.message = null;
    this.saveErrors = [];
    this.renaming = null;
    this.deleting = null;
    this.changedElsewhere = false;
    this.sync();
    cx.notify();
  }

  save(cx) {
    const editor = this.editor;
    const slug = this.slug;
    if (editor === null || slug === null) return;
    const blocker = saveBlocker({
      editor,
      baseline: this.baseline,
      customised: this.customised(),
      saving: this.saving,
    });
    if (blocker !== null) {
      this.message = { text: blocker, error: blocker !== "No changes" };
      cx.notify();
      return;
    }
    this.put(slug, saveBody(editor), "Saved", cx);
  }

  /** "Customise for this project": copies the effective workflow into the project's file. */
  customise(cx) {
    const editor = this.editor;
    const slug = this.slug;
    if (editor === null || slug === null || this.customised()) return;
    this.put(slug, customiseBody(editor), "Customised", cx);
  }

  put(slug, body, done, cx) {
    this.saving = true;
    this.message = null;
    this.saveErrors = [];
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const answer = /** @type {any} */ (
          await this.client.request("PUT", workflowPath(slug), body)
        );
        if (slug !== this.slug) return;
        const moved = movedText(answer?.moved);
        if (moved !== null && !checking()) notify({ title: done, body: moved, level: "info" });
        // Read everything again; the editor starts afresh from the saved file.
        this.editor = null;
        this.loadedFrom = [];
        await Promise.all([this.view.reload(), this.tickets.reload(), this.schedules.reload()]);
        this.sync();
        this.message = { text: moved ?? done, error: false };
      } catch (error) {
        this.saveErrors = saveProblems(error);
        this.message = { text: "The engine refused the workflow", error: true };
        // Tickets got into a state the edits take away since the last load:
        // read them again, so the editor asks where they go.
        if (slug === this.slug && needsTicketReload(error)) {
          await this.tickets.reload();
          this.sync();
        }
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  /** The Close button, or Esc on the canvas. */
  requestClose(cx) {
    switch (closeAction({ dirty: this.dirty(), asking: this.asking })) {
      case "ask":
        this.asking = true;
        break;
      case "keep-editing":
        this.asking = false;
        break;
      case "close":
        this.closeTab();
        break;
    }
    cx.notify();
  }

  discardAndClose(cx) {
    this.revert(cx);
    this.closeTab();
  }

  closeTab() {
    if (checking()) return;
    const tab = ownTab(focused(), panes());
    if (tab !== null) {
      run("tab.close", { id: tab, confirmed: true });
    } else {
      this.message = { text: "Nothing unsaved: close the tab", error: false };
    }
  }

  // ── Pointer ────────────────────────────────────────────────────────────────

  pointOf(event) {
    const local = event.local_position;
    if (!local) return null;
    const zoom = Number(settings()?.zoom);
    const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    return { x: local.x / z, y: local.y / z };
  }

  press(event, graph, shapes) {
    this.handle.focus();
    if (this.renaming !== null) this.finishRename(null);
    const p = this.pointOf(event);
    if (p === null) return;
    this.gesture = pressAt(graph, shapes, p, this.editable());
  }

  drag(event, cx) {
    if (this.gesture === null) return;
    const p = this.pointOf(event);
    if (p === null) return;
    const next = moveTo(this.gesture, p);
    const changed =
      next.moved && (next.kind === "move" || next.kind === "connect" || !this.gesture.moved);
    this.gesture = next;
    if (changed) cx.notify();
  }

  release(event, graph, shapes, cx) {
    const g = this.gesture;
    this.gesture = null;
    if (g === null) return;
    const p = this.pointOf(event) ?? g.start;
    const action = releaseAt(g, graph, shapes, p);
    const clicks = event.click_count ?? 1;
    switch (action.kind) {
      case "select":
        this.selection = action.selection;
        this.deleting = null;
        if (clicks >= 2 && this.editable()) {
          if (action.selection === null) this.addStateAt(newBoxPosition(p), cx);
          else if (action.selection.kind === "state") this.startRename(action.selection.id);
        }
        break;
      case "move":
        this.edit((e) => moveState(e, action.id, action.position), cx);
        break;
      case "connect":
        this.edit((e) => addTransition(e, { from: action.from, to: action.to }), cx);
        if (this.editor !== null) {
          this.selection = {
            kind: "transition",
            index: this.editor.workflow.transitions.length - 1,
          };
        }
        break;
      case "refused":
        this.message = { text: action.message, error: true };
        break;
    }
    cx.notify();
  }

  /** The graph to draw: a box being moved is where the pointer has it. */
  displayGraph() {
    const graph = editorGraph(/** @type {WorkflowEditor} */ (this.editor));
    const g = this.gesture;
    if (g?.kind !== "move" || !g.moved) return graph;
    return {
      ...graph,
      boxes: graph.boxes.map((b) => (b.id === g.id ? { ...b, ...g.position } : b)),
    };
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  render() {
    const t = theme();
    return v_flex()
      .id("board-workflow")
      .track_focus(this.handle)
      .size_full()
      .bg(t.canvas)
      .text_color(t.foreground)
      .text_size(TEXT)
      .on_key_down((e, cx) => this.key(e, cx))
      .child(this.toolbar(t))
      .child(
        this.editor === null
          ? this.placeholder(t)
          : h_flex()
              .flex_1()
              .min_h(0)
              .child(v_flex().flex_1().min_w(0).child(this.canvas(t)).child(this.problemList(t)))
              .child(this.panel(t)),
      )
      .when(this.asking && this.dirty(), (el) => el.child(this.askBar(t)));
  }

  key(e, cx) {
    const command = e.modifiers.platform || e.modifiers.control;
    if (e.key === "s" && command) {
      cx.stop_propagation();
      this.save(cx);
      return;
    }
    // Keys typed into an input are the input's.
    if (!this.handle.is_focused()) return;
    if (e.key === "delete" || e.key === "backspace") {
      cx.stop_propagation();
      this.deleteSelection(cx);
    } else if (e.key === "escape") {
      cx.stop_propagation();
      if (this.deleting !== null) {
        this.deleting = null;
        cx.notify();
      } else if (this.selection !== null) {
        this.selection = null;
        cx.notify();
      } else {
        this.requestClose(cx);
      }
    }
  }

  toolbar(t) {
    const status = this.client.state.status;
    const view = this.view.data;
    const dirty = this.dirty();
    const editable = this.editable();
    const blocker =
      this.editor === null
        ? "Loading…"
        : saveBlocker({
            editor: this.editor,
            baseline: this.baseline,
            customised: this.customised(),
            saving: this.saving,
          });
    return h_flex()
      .h(TOOLBAR_H)
      .flex_none()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        div()
          .font_semibold()
          .child(`Workflow · ${this.slug ?? "no project"}`),
      )
      .when(view !== undefined, (el) =>
        el.child(
          chip(
            t,
            view.customised
              ? "Project's own workflow"
              : view.global
                ? "Global workflow (read-only)"
                : "Default workflow (read-only)",
            false,
          ),
        ),
      )
      .when(dirty, (el) => el.child(div().text_color(t.muted).text_size(SMALL).child("• unsaved")))
      .child(div().flex_1())
      .when(this.client.state.status !== "live", (el) =>
        el.child(
          div()
            .text_color(t.muted)
            .text_size(SMALL)
            .child(STATUS_TEXT[status] ?? status),
        ),
      )
      .when(view !== undefined && !view.customised, (el) =>
        el.child(
          button(t, "customise", "Customise for this project", (_e, cx) => this.customise(cx), {
            primary: true,
            disabled: this.saving || this.editor === null,
          }),
        ),
      )
      .when(view?.customised === true, (el) =>
        el
          .child(
            button(
              t,
              "add-state",
              "+ State",
              (_e, cx) => {
                const graph = editorGraph(/** @type {WorkflowEditor} */ (this.editor));
                const bottom = graph.boxes.reduce((y, b) => Math.max(y, b.y + b.height), 0);
                this.addStateAt({ x: 40, y: bottom + 40 }, cx);
              },
              { disabled: !editable || this.editor === null },
            ),
          )
          .child(
            button(t, "revert", "Revert", (_e, cx) => this.revert(cx), {
              disabled: !dirty || this.saving,
            }),
          )
          .child(
            button(t, "save", this.saving ? "Saving…" : "Save", (_e, cx) => this.save(cx), {
              primary: true,
              disabled: blocker !== null,
              tooltip: blocker ?? "Save (⌘S)",
            }),
          ),
      )
      .child(button(t, "close", "Close", (_e, cx) => this.requestClose(cx)));
  }

  /** The engine's problems with the project's workflow files (`board workflow validate`). */
  fileProblems() {
    if (this.slug === null) return [];
    return workflowFileProblems(this.slug, this.health.data?.problems?.invalid_files ?? []);
  }

  placeholder(t) {
    const state = this.client.state;
    const text =
      this.slug === null
        ? "No project: open the workflow from a board"
        : (this.view.error?.message ??
          this.tickets.error?.message ??
          (state.status !== "live" && state.status !== "starting"
            ? (state.error ?? STATUS_TEXT[state.status])
            : "Loading…"));
    return div()
      .flex_1()
      .flex()
      .items_center()
      .justify_center()
      .text_color(this.view.error ? t.blocked : t.dim)
      .child(
        v_flex()
          .gap(4)
          .child(text)
          .children(this.fileProblems().map((p) => div().text_color(t.blocked).child(p))),
      );
  }

  canvas(t) {
    const editor = /** @type {WorkflowEditor} */ (this.editor);
    const graph = this.displayGraph();
    const shapes = arrowShapes(graph);
    const size = canvasSize(graph, this.area);
    const selected = this.selection;
    const content = div()
      .id("workflow-canvas")
      .relative()
      .w(size.width)
      .h(size.height)
      .on_mouse_down("left", (event) => this.press(event, graph, shapes))
      .on_window_mouse_move((event, cx) => this.drag(event, cx))
      .on_window_mouse_up("left", (event, cx) => this.release(event, graph, shapes, cx))
      .children(this.arrows(t, graph, shapes))
      .children(
        graph.arrows.map((arrow) => {
          const s = shapes.find((x) => x.index === arrow.index);
          if (!s) return div();
          const on = selected?.kind === "transition" && selected.index === arrow.index;
          return div()
            .absolute()
            .left(s.label.x - 20)
            .top(s.label.y - 8)
            .w(40)
            .h(16)
            .flex()
            .items_center()
            .justify_center()
            .text_size(SMALL - 1)
            .text_color(arrow.problems.length > 0 ? t.blocked : on ? t.accent : t.muted)
            .child(arrow.label);
        }),
      )
      .children(graph.boxes.map((box) => this.box(t, editor, box)))
      .when(this.gesture?.kind === "connect" && this.gesture.moved, (el) =>
        el.child(connectPreview(t, /** @type {any} */ (this.gesture))),
      );
    return div()
      .id("workflow-scroll")
      .flex_1()
      .min_h(0)
      .overflow_scroll()
      .on_size_change((s, cx) => {
        const zoom = Number(settings()?.zoom);
        const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
        const area = { width: s.width / z, height: s.height / z };
        if (area.width === this.area.width && area.height === this.area.height) return;
        this.area = area;
        cx.notify();
      })
      .child(content);
  }

  /** The arrows' lines and heads, one path per colour. */
  arrows(t, graph, shapes) {
    const selected = this.selection;
    /** @type {Record<string, { lines: any[]; heads: any[] }>} */
    const groups = {};
    for (const s of shapes) {
      const arrow = graph.arrows.find((a) => a.index === s.index);
      const colour =
        arrow && arrow.problems.length > 0
          ? t.blocked
          : selected?.kind === "transition" && selected.index === s.index
            ? t.accent
            : t.muted;
      groups[colour] ??= { lines: [], heads: [] };
      groups[colour].lines.push(s);
      groups[colour].heads.push(s.head);
    }
    const elements = [];
    for (const [colour, group] of Object.entries(groups)) {
      let line = PathBuilder.stroke(1.5);
      for (const s of group.lines)
        line = line.move_to(s.start.x, s.start.y).line_to(s.end.x, s.end.y);
      elements.push(window.paint_path(line.build(), colour).absolute().top(0).left(0).size_full());
      let heads = PathBuilder.fill();
      for (const h of group.heads)
        heads = heads.add_polygon(
          h.map((p) => [p.x, p.y]),
          true,
        );
      elements.push(window.paint_path(heads.build(), colour).absolute().top(0).left(0).size_full());
    }
    return elements;
  }

  box(t, editor, box) {
    const selected = this.selection?.kind === "state" && this.selection.id === box.id;
    const colour = t[CATEGORY_COLOURS[box.category]] ?? t.muted;
    const problem = box.problems.length > 0;
    const tickets = ticketCount(editor, box.id);
    const renaming = this.renaming === box.id;
    return v_flex()
      .id(`box-${box.id}`)
      .absolute()
      .left(box.x)
      .top(box.y)
      .w(box.width)
      .h(box.height)
      .px(8)
      .py(6)
      .gap(2)
      .rounded(6)
      .bg(selected ? t.selected : t.surface)
      .border(selected || problem ? 2 : 1)
      .border_color(problem ? t.blocked : selected ? t.accent : t.border)
      .when(box.hidden_on_board, (el) => el.border_dashed())
      .when(problem, (el) => el.tooltip(box.problems.join("\n")))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().w(8).h(8).rounded(4).flex_none().bg(colour))
          .child(
            renaming
              ? div()
                  .flex_1()
                  .min_w(0)
                  .on_key_down((e, cx) => {
                    if (e.key !== "escape") return;
                    cx.stop_propagation();
                    this.cancelRename(cx);
                  })
                  .child(Input.new(this.nameInput))
              : div().flex_1().min_w(0).truncate().font_semibold().child(box.name),
          )
          .child(div().flex_none().text_size(SMALL).text_color(t.dim).child(String(box.order))),
      )
      .child(
        h_flex()
          .gap(6)
          .text_size(SMALL)
          .text_color(t.muted)
          .child(div().flex_1().truncate().child(box.id))
          .when(tickets > 0, (el) => el.child(div().child(`${tickets} tickets`))),
      )
      .child(
        div()
          .text_size(SMALL - 1)
          .text_color(t.dim)
          .truncate()
          .child(
            [
              box.category,
              box.collapsed ? "collapsed" : null,
              box.hidden_on_board ? "hidden" : null,
            ]
              .filter(Boolean)
              .join(" · "),
          ),
      );
  }

  problemList(t) {
    const editor = /** @type {WorkflowEditor} */ (this.editor);
    const problems = editor.problems.map((p) => (p.path ? `${p.path}: ${p.message}` : p.message));
    const inFiles = this.fileProblems();
    const warnings = editor.warnings.map((w) => w.message);
    const message = this.message;
    const unplaced = this.customised() ? unplacedTickets(editor) : [];
    const elsewhere = this.changedElsewhere && this.dirty();
    if (
      problems.length === 0 &&
      inFiles.length === 0 &&
      warnings.length === 0 &&
      this.saveErrors.length === 0 &&
      unplaced.length === 0 &&
      !elsewhere &&
      !message
    ) {
      return div().flex_none();
    }
    return v_flex()
      .id("workflow-problems")
      .flex_none()
      .max_h(140)
      .overflow_y_scrollbar()
      .px(12)
      .py(6)
      .gap(2)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(SMALL)
      .when(message !== null, (el) =>
        el.child(
          div()
            .text_color(message.error ? t.blocked : t.muted)
            .child(message.text),
        ),
      )
      .when(elsewhere, (el) =>
        el.child(
          div()
            .text_color(t.working)
            .child(
              "! The workflow changed elsewhere since this tab loaded it: Save overwrites that change, Revert loads it",
            ),
        ),
      )
      .children(unplaced.map((u) => this.unplacedRow(t, editor, u)))
      .children(this.saveErrors.map((text) => div().text_color(t.blocked).child(text)))
      .children(inFiles.map((text) => div().text_color(t.blocked).child(`⚠ ${text}`)))
      .children(problems.map((text) => div().text_color(t.blocked).child(`⚠ ${text}`)))
      .children(warnings.map((text) => div().text_color(t.working).child(`! ${text}`)));
  }

  /**
   * Tickets that got into a state the edits take away while editing: where
   * they go is chosen here before Save.
   *
   * @param {{ id: string; tickets: number }} u
   */
  unplacedRow(t, editor, u) {
    const n = u.tickets;
    return h_flex()
      .gap(6)
      .items_center()
      .flex_wrap()
      .child(
        div()
          .text_color(t.blocked)
          .child(
            `${n} ticket${n === 1 ? " is" : "s are"} in ${u.id}, which the edits take away. Move them to:`,
          ),
      )
      .child(
        chips(
          t,
          editor.workflow.states.map((s) => ({
            id: `place-${u.id}-${s.id}`,
            label: s.name,
            on: false,
            click: this.editable()
              ? (_e, cx) => {
                  if (this.editor !== null) this.editor = placeTickets(this.editor, u.id, s.id);
                  cx.notify();
                }
              : null,
          })),
        ),
      );
  }

  // ── Side panel ─────────────────────────────────────────────────────────────

  panel(t) {
    const editor = /** @type {WorkflowEditor} */ (this.editor);
    const selection = this.selection;
    const body =
      selection?.kind === "state"
        ? this.statePanel(t, editor, selection.id)
        : selection?.kind === "transition"
          ? this.transitionPanel(t, editor, selection.index)
          : this.hint(t);
    return v_flex()
      .id("workflow-panel")
      .w(PANEL_W)
      .flex_none()
      .h_full()
      .overflow_y_scrollbar()
      .p(12)
      .gap(10)
      .bg(t.surface)
      .border_l(1)
      .border_color(t.border)
      .child(body);
  }

  hint(t) {
    const lines = this.editable()
      ? [
          "Double-click empty canvas to add a state; double-click a box to rename it.",
          "Drag a box to move it. Drag from a box's edge to another box to draw a transition.",
          "Click a box or an arrow to edit it here; Delete removes it.",
        ]
      : [
          "This project uses the default workflow, read-only.",
          "Customise for this project copies it into the project's own workflow.toml, which you can then edit.",
        ];
    return v_flex()
      .gap(6)
      .text_color(t.muted)
      .text_size(SMALL)
      .children(lines.map((l) => div().child(l)));
  }

  statePanel(t, editor, id) {
    const state = editor.workflow.states.find((s) => s.id === id);
    if (!state) return this.hint(t);
    const editable = this.editable();
    const order = editor.workflow.states.indexOf(state) + 1;
    const tickets = ticketCount(editor, id);
    const refs = editor.references[id] ?? [];
    const locked = isIdLocked(editor, id);
    const on_enter = state.on_enter ?? [];
    const set = (changes) => (_e, cx) => this.edit((e) => updateState(e, id, changes), cx);
    return v_flex()
      .gap(10)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().flex_1().font_semibold().text_size(15).truncate().child(state.name))
          .when(editable, (el) =>
            el.child(
              button(t, "rename", "Rename", (_e, cx) => {
                this.startRename(id);
                cx.notify();
              }),
            ),
          ),
      )
      .child(
        field(
          t,
          "Id",
          div()
            .text_color(t.muted)
            .child(
              locked
                ? `${id} (fixed: ${[tickets > 0 ? `${tickets} tickets` : null, ...refs].filter(Boolean).join(", ")})`
                : `${id} (follows the name)`,
            ),
        ),
      )
      .child(
        field(
          t,
          "Category",
          chips(
            t,
            CATEGORIES.map((c) => ({
              id: `category-${c}`,
              label: c,
              on: state.category === c,
              click: editable ? set({ category: c }) : null,
            })),
          ),
        ),
      )
      .child(
        field(
          t,
          "Board order",
          h_flex()
            .gap(6)
            .items_center()
            .child(
              button(
                t,
                "order-up",
                "←",
                (_e, cx) => this.edit((e) => setBoardOrder(e, id, order - 1), cx),
                { disabled: !editable || order <= 1 },
              ),
            )
            .child(div().w(24).text_center().child(String(order)))
            .child(
              button(
                t,
                "order-down",
                "→",
                (_e, cx) => this.edit((e) => setBoardOrder(e, id, order + 1), cx),
                { disabled: !editable || order >= editor.workflow.states.length },
              ),
            ),
        ),
      )
      .child(
        field(
          t,
          "On the board",
          chips(t, [
            {
              id: "hidden",
              label: "hidden_on_board",
              on: state.hidden_on_board === true,
              click: editable ? set({ hidden_on_board: !state.hidden_on_board }) : null,
            },
            {
              id: "collapsed",
              label: "collapsed",
              on: state.collapsed === true,
              click: editable ? set({ collapsed: !state.collapsed }) : null,
            },
          ]),
        ),
      )
      .child(
        field(
          t,
          "On enter",
          chips(
            t,
            effectChoices(editor.profiles).map((effect) => ({
              id: `effect-${effectLabel(effect).replace(/[^a-z0-9]+/gi, "-")}`,
              label: effectLabel(effect),
              on: hasEffect(on_enter, effect),
              click: editable ? set({ on_enter: toggleEffect(on_enter, effect) }) : null,
            })),
          ),
        ),
      )
      .children(
        editorGraph(editor)
          .boxes.find((b) => b.id === id)
          ?.problems.map((p) => div().text_size(SMALL).text_color(t.blocked).child(`⚠ ${p}`)) ?? [],
      )
      .when(editable, (el) => el.child(this.deletePart(t, editor, id, tickets)));
  }

  deletePart(t, editor, id, tickets) {
    if (this.deleting !== id) {
      return button(t, "delete-state", "Delete state", (_e, cx) => this.deleteSelection(cx), {
        danger: true,
      });
    }
    return v_flex()
      .gap(6)
      .p(8)
      .rounded(6)
      .border(1)
      .border_color(t.blocked)
      .child(
        div()
          .text_size(SMALL)
          .child(
            `${tickets} ticket${tickets === 1 ? " is" : "s are"} in this state. Move them to:`,
          ),
      )
      .child(
        chips(
          t,
          moveTargets(editor, id).map((s) => ({
            id: `move-to-${s.id}`,
            label: s.name,
            on: false,
            click: (_e, cx) => this.deleteInto(s.id, cx),
          })),
        ),
      )
      .child(
        button(t, "cancel-delete", "Cancel", (_e, cx) => {
          this.deleting = null;
          cx.notify();
        }),
      );
  }

  transitionPanel(t, editor, index) {
    const transition = editor.workflow.transitions[index];
    if (!transition) return this.hint(t);
    const editable = this.editable();
    const set = (changes) => (_e, cx) => this.edit((e) => updateTransition(e, index, changes), cx);
    const guards = transition.guards ?? [];
    const problems = editorGraph(editor).arrows[index]?.problems ?? [];
    return v_flex()
      .gap(10)
      .child(div().font_semibold().text_size(15).child(transitionTitle(editor, index)))
      .child(
        field(
          t,
          "Actors",
          chips(
            t,
            ACTOR_ORDER.map((actor) => ({
              id: `actor-${actor}`,
              label: ACTOR_NAMES[actor],
              on: transition.actor.includes(actor),
              click: editable ? set({ actor: toggle(transition.actor, actor, ACTOR_ORDER) }) : null,
            })),
          ),
        ),
      )
      .child(
        field(
          t,
          "Guards (all must hold)",
          chips(
            t,
            GUARDS.map((guard) => ({
              id: `guard-${guard}`,
              label: guard,
              on: guards.includes(guard),
              click: editable ? set({ guards: toggle(guards, guard, GUARDS) }) : null,
            })),
          ),
        ),
      )
      .children(problems.map((p) => div().text_size(SMALL).text_color(t.blocked).child(`⚠ ${p}`)))
      .when(editable, (el) =>
        el.child(
          button(
            t,
            "delete-transition",
            "Delete transition",
            (_e, cx) => this.deleteSelection(cx),
            { danger: true },
          ),
        ),
      );
  }

  askBar(t) {
    return h_flex()
      .flex_none()
      .px(16)
      .py(8)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .child(
        div()
          .flex_1()
          .min_w(0)
          .text_size(SMALL)
          .text_color(t.blocked)
          .child("Close and discard the unsaved changes?"),
      )
      .child(
        button(t, "keep-editing", "Keep editing", (_e, cx) => {
          this.asking = false;
          cx.notify();
        }),
      )
      .child(
        button(t, "discard", "Discard and close", (_e, cx) => this.discardAndClose(cx), {
          primary: true,
        }),
      );
  }
}

/** The line drawn from a box's edge to the pointer while drawing a transition. */
function connectPreview(t, gesture) {
  const path = PathBuilder.stroke(1.5)
    .move_to(gesture.start.x, gesture.start.y)
    .line_to(gesture.point.x, gesture.point.y)
    .dash_array([4, 4])
    .build();
  return window.paint_path(path, t.accent).absolute().top(0).left(0).size_full();
}

function field(t, label, control) {
  return v_flex()
    .gap(4)
    .child(div().text_size(SMALL).text_color(t.muted).child(label))
    .child(control);
}

function chip(t, label, on) {
  return div()
    .px(8)
    .py(2)
    .rounded(10)
    .border(1)
    .border_color(on ? t.accent : t.border)
    .bg(on ? t.selected : t.background)
    .text_color(on ? t.foreground : t.muted)
    .text_size(SMALL)
    .child(label);
}

/**
 * @param {{ id: string; label: string; on: boolean; click: ((e: any, cx: any) => void) | null }[]} items
 */
function chips(t, items) {
  return h_flex()
    .gap(4)
    .flex_wrap()
    .children(
      items.map((item) =>
        chip(t, item.label, item.on)
          .id(item.id)
          .when(item.click !== null, (el) =>
            el
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((e, cx) => {
                cx.stop_propagation();
                item.click?.(e, cx);
              }),
          )
          .when(item.click === null, (el) => el.opacity(item.on ? 0.9 : 0.6)),
      ),
    );
}

/**
 * @param {{ primary?: boolean; danger?: boolean; disabled?: boolean; tooltip?: string }} [options]
 */
function button(t, id, label, onClick, options = {}) {
  const { primary = false, danger = false, disabled = false, tooltip } = options;
  return div()
    .id(id)
    .flex_none()
    .px(10)
    .py(3)
    .rounded(5)
    .text_size(SMALL)
    .bg(primary ? t.solid : t.raised)
    .text_color(danger ? t.blocked : primary ? t.solid_foreground : t.foreground)
    .when(tooltip !== undefined, (el) => el.tooltip(tooltip))
    .when(disabled, (el) => el.opacity(0.45))
    .when(!disabled, (el) =>
      el
        .cursor_pointer()
        .hover((s) => (primary ? s.opacity(0.9) : s.bg(t.hover)))
        .on_click((e, cx) => {
          cx.stop_propagation();
          onClick(e, cx);
        }),
    )
    .child(label);
}
