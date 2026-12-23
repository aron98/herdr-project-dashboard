/**
 * The draft view (spec §9.1): a planning run's breakdown as a tree with a
 * checkbox per proposed ticket. Clicking a ticket opens its title,
 * dependencies and body for editing under it. The permission sets a ticket
 * asks for (§7.12) show under its line, each with Drop: Accept grants none.
 * Accept creates the checked
 * tickets (sending the edited tree when anything changed); Discard, after
 * asking, deletes the draft. The engine's problems with an accept are shown
 * on the tickets they concern.
 *
 * board-ticket shows it instead of a ticket when its props name a draft
 * (`{ "draft": "<id>" }`); the inbox opens a `draft` item this way. The
 * logic is in `draft.js`.
 */

import { h_flex, Input, InputState, Textarea, TextareaState, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { closeOverlay } from "herdr";
import {
  acceptBody,
  acceptedText,
  acceptPath,
  checkedCount,
  checkedText,
  DRAFT_FIELDS,
  dependencyNames,
  draftEdited,
  draftFieldText,
  draftPath,
  draftProblems,
  draftProblemsAfterDrop,
  draftProblemsAfterEdit,
  draftRows,
  draftSets,
  draftViewAffects,
  draftViewState,
  dropDraftSet,
  isChecked,
  PERMISSIONS_PATH,
  setAllChecked,
  setDraftField,
  toggleChecked,
} from "./draft.js";
import { requestedSet } from "./sets.js";

/** @typedef {import("./draft.js").DraftField} DraftField */
/** @typedef {import("./lib/contract.js").Draft} Draft */
/** @typedef {import("./lib/contract.js").DraftTicket} DraftTicket */

const SMALL = 12;
const INDENT = 20;

const PLACEHOLDERS = /** @type {const} */ ({
  title: "Title",
  depends_on: "ref-a ref-b DASH-3",
});

const FIELD_LABELS = /** @type {const} */ ({
  title: "Title",
  depends_on: "Depends on",
  body: "Body",
});

export class DraftPanel {
  /**
   * @param {string} id
   * @param {import("./lib/board-client.js").BoardClient} client
   * @param {{ overlay: string | null; handle: any }} host
   */
  constructor(id, client, host) {
    this.id = id;
    this.client = client;
    this.overlay = host.overlay;
    this.handle = host.handle;
    /** @type {import("./lib/board-client.js").Resource<{ draft: Draft }>} */
    this.draft = client.resource(draftPath(id), { affects: draftViewAffects(id) });
    /** @type {import("./lib/board-client.js").Resource<any>} What each set adds. */
    this.sets = client.resource(PERMISSIONS_PATH, {
      affects: (c) => c.kind === "settings" || c.kind === "project",
    });
    /** @type {DraftTicket[] | null} The tree as the person edits it. */
    this.tickets = null;
    /** @type {Date | null} The load the tree was taken from. */
    this.syncedAt = null;
    /** @type {string | null} The ticket open for editing. */
    this.selected = null;
    /** @type {Map<string, string[]>} The engine's problems with the last accept, by ref. */
    this.problems = new Map();
    /** @type {{ text: string; error: boolean } | null} */
    this.message = null;
    /** @type {"discard" | "close" | null} What the footer is asking about. */
    this.asking = null;
    this.busy = false;
    /** Set once accepted or discarded here: the view only says so. */
    this.finished = false;

    /** @type {Record<"title" | "depends_on", any>} */
    this.inputs = {
      title: InputState.new({ placeholder: PLACEHOLDERS.title }),
      depends_on: InputState.new({ placeholder: PLACEHOLDERS.depends_on }),
    };
    for (const [field, state] of Object.entries(this.inputs)) {
      state.on("change", (_e, cx) =>
        this.edited(/** @type {DraftField} */ (field), state.value(), cx),
      );
    }
    this.body = TextareaState.new({ placeholder: "Markdown", rows: 10 });
    this.body.on("change", (_e, cx) => this.edited("body", this.body.value(), cx));
  }

  release() {
    for (const state of Object.values(this.inputs)) state.release();
    this.body.release();
  }

  // ── State ──────────────────────────────────────────────────────────────────

  /** @returns {Draft | undefined} */
  stored() {
    const view = this.view();
    return view.kind === "ready" ? view.draft : undefined;
  }

  /** What the view shows: a draft gone elsewhere reads as gone (§3.1). */
  view() {
    return draftViewState(this.draft, this.id);
  }

  dirty() {
    const stored = this.stored();
    return (
      stored !== undefined && this.tickets !== null && draftEdited(stored.tickets, this.tickets)
    );
  }

  /**
   * After a load of the draft: while the person hasn't edited it, the tree
   * shows it as it is (a planner can't change a submitted draft, so this is
   * only the first load in practice).
   */
  sync() {
    const stored = this.stored();
    if (stored === undefined || this.draft.loadedAt === this.syncedAt) return;
    this.syncedAt = this.draft.loadedAt;
    if (this.tickets !== null && this.dirty()) return;
    this.tickets = stored.tickets;
    this.fillInputs();
  }

  /** The inputs show the selected ticket. */
  fillInputs() {
    const ticket = this.selectedTicket();
    if (ticket === undefined) return;
    for (const [field, state] of Object.entries(this.inputs)) {
      const text = draftFieldText(ticket, /** @type {DraftField} */ (field));
      if (state.value() !== text) state.set_value(text);
    }
    if (this.body.value() !== ticket.body) this.body.set_value(ticket.body);
  }

  /** @returns {DraftTicket | undefined} */
  selectedTicket() {
    if (this.selected === null || this.tickets === null) return undefined;
    return draftRows(this.tickets).find((r) => r.ref === this.selected)?.ticket;
  }

  /** @param {string} ref */
  select(ref, cx) {
    this.selected = this.selected === ref ? null : ref;
    this.fillInputs();
    cx.notify();
  }

  /**
   * @param {DraftField} field
   * @param {string} text
   */
  edited(field, text, cx) {
    const ref = this.selected;
    const ticket = this.selectedTicket();
    if (ref === null || this.tickets === null || ticket === undefined) return;
    if (draftFieldText(ticket, field) === text) return;
    this.tickets = setDraftField(this.tickets, ref, field, text);
    // The engine's problems with the old text of this field no longer apply.
    this.problems = draftProblemsAfterEdit(this.problems, ref, field);
    this.changed();
    cx.notify();
  }

  /** @param {string} ref */
  toggle(ref, cx) {
    if (this.tickets === null || this.busy) return;
    this.tickets = toggleChecked(this.tickets, ref);
    this.changed();
    cx.notify();
  }

  /**
   * Drops a permission set a proposed ticket asks for.
   *
   * @param {string} ref
   * @param {string} set
   */
  dropSet(ref, set, cx) {
    if (this.tickets === null || this.busy) return;
    this.tickets = dropDraftSet(this.tickets, ref, set);
    this.problems = draftProblemsAfterDrop(this.problems, ref);
    this.changed();
    cx.notify();
  }

  /** @param {boolean} checked */
  checkAll(checked, cx) {
    if (this.tickets === null || this.busy) return;
    this.tickets = setAllChecked(this.tickets, checked);
    this.changed();
    cx.notify();
  }

  /** An edit clears a question and a stale success line. */
  changed() {
    this.asking = null;
    if (this.message !== null && !this.message.error) this.message = null;
  }

  /** Back to the stored draft. */
  revert(cx) {
    const stored = this.stored();
    if (stored === undefined) return;
    this.tickets = stored.tickets;
    this.problems = new Map();
    this.message = null;
    this.asking = null;
    this.fillInputs();
    cx.notify();
  }

  accept(cx) {
    const stored = this.stored();
    const tickets = this.tickets;
    if (stored === undefined || tickets === null || this.busy || this.finished) return;
    if (checkedCount(tickets).checked === 0) {
      this.message = { text: "Check at least one ticket to accept", error: true };
      cx.notify();
      return;
    }
    this.busy = true;
    this.asking = null;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const answer = /** @type {{ tickets?: { key: string; status?: string }[] }} */ (
          await this.client.request(
            "POST",
            acceptPath(this.id),
            acceptBody(stored.tickets, tickets),
          )
        );
        this.finished = true;
        this.problems = new Map();
        this.message = { text: acceptedText(answer), error: false };
        this.leave();
      } catch (error) {
        const problems = draftProblems(error, tickets);
        this.problems = problems.byRef;
        this.message = { text: problems.message, error: true };
        const first = problems.byRef.keys().next();
        if (!first.done) {
          this.selected = first.value;
          this.fillInputs();
        }
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  discard(cx) {
    if (this.busy || this.finished) return;
    if (this.asking !== "discard") {
      this.asking = "discard";
      cx.notify();
      return;
    }
    this.busy = true;
    this.asking = null;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.client.request("DELETE", draftPath(this.id));
        this.finished = true;
        this.message = { text: "Discarded", error: false };
        this.leave();
      } catch (error) {
        this.message = {
          text: `Couldn't discard: ${error instanceof Error ? error.message : String(error)}`,
          error: true,
        };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  /**
   * Esc (or the Esc button). Inside a field it only leaves the field; with
   * edits not yet accepted the footer asks before they are thrown away.
   *
   * @param {boolean} inField
   */
  escape(inField, cx) {
    if (inField) {
      this.handle.focus();
    } else if (this.asking !== null) {
      this.asking = null;
    } else if (this.dirty() && !this.finished) {
      this.asking = "close";
    } else {
      this.leave();
    }
    cx.notify();
  }

  /** Closes the dialog, when it is one. */
  leave() {
    if (this.overlay !== null) closeOverlay(this.overlay);
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  render(t) {
    const stored = this.stored();
    return v_flex()
      .id("board-draft")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(this.overlay !== null ? t.popover : t.surface)
      .text_color(t.foreground)
      .text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "enter" && (e.modifiers.platform || e.modifiers.control)) {
          cx.stop_propagation();
          this.accept(cx);
        } else if (e.key === "escape" && this.overlay !== null) {
          cx.stop_propagation();
          this.escape(false, cx);
        }
      })
      .child(this.header(t, stored))
      .child(
        v_flex()
          .id("draft-tree")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .px(16)
          .py(10)
          .child(this.content(t, stored)),
      )
      .child(this.footer(t, stored));
  }

  /** @param {Draft | undefined} stored */
  header(t, stored) {
    const counts = checkedText(this.view(), this.tickets, this.finished);
    return v_flex()
      .flex_none()
      .px(16)
      .pt(14)
      .pb(8)
      .gap(4)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(div().flex_none().text_color(t.dim).font_semibold().child("✎ Draft"))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(16)
              .font_semibold()
              .child(stored === undefined ? this.id : `${stored.project}: ${stored.prompt}`),
          )
          .when(counts !== null, (el) =>
            el.child(
              div()
                .flex_none()
                .px(8)
                .py(1)
                .rounded(10)
                .bg(t.raised)
                .text_size(SMALL)
                .text_color(t.muted)
                .child(counts ?? ""),
            ),
          )
          .when(this.overlay !== null, (el) =>
            el.child(button(t, "draft-esc", "Esc", (_e, cx) => this.escape(false, cx))),
          ),
      )
      .when(stored !== undefined && !this.finished, (el) =>
        el.child(
          h_flex()
            .gap(6)
            .items_center()
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(SMALL)
                .text_color(t.dim)
                .child(`${stored?.id} · run ${stored?.run}`),
            )
            .child(button(t, "draft-all", "Check all", (_e, cx) => this.checkAll(true, cx)))
            .child(button(t, "draft-none", "Uncheck all", (_e, cx) => this.checkAll(false, cx))),
        ),
      );
  }

  /** @param {Draft | undefined} stored */
  content(t, stored) {
    if (this.finished) {
      return note(t, this.message?.text ?? "Done");
    }
    if (stored === undefined || this.tickets === null) {
      const view = this.view();
      if (view.kind === "gone") return note(t, "This draft is gone: it was accepted or discarded.");
      if (view.kind === "failed") return note(t, view.message, true);
      return note(t, "Loading…");
    }
    const tickets = this.tickets;
    return v_flex()
      .gap(2)
      .children(draftRows(tickets).map((row) => this.row(t, tickets, row)));
  }

  /**
   * @param {DraftTicket[]} tickets
   * @param {import("./draft.js").DraftRow} row
   */
  row(t, tickets, row) {
    const { ref, ticket, depth } = row;
    const checked = isChecked(ticket);
    const open = ref === this.selected;
    const problems = this.problems.get(ref) ?? [];
    const deps = dependencyNames(tickets, ticket);
    const stored = this.stored();
    const sets = draftSets(
      ticket.permissions,
      this.sets.data?.sets,
      stored?.project ?? "",
      stored?.run ?? "",
    );
    return v_flex()
      .id(`draft-${ref}`)
      .pl(depth * INDENT)
      .child(
        h_flex()
          .id(`draft-row-${ref}`)
          .min_h(28)
          .px(6)
          .gap(8)
          .items_center()
          .rounded(5)
          .when(open, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .cursor_pointer()
          .on_click((_e, cx) => this.select(ref, cx))
          .child(
            div()
              .id(`draft-check-${ref}`)
              .w(18)
              .flex_none()
              .text_color(checked ? t.accent : t.dim)
              .cursor_pointer()
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.toggle(ref, cx);
              })
              .child(checked ? "☑" : "☐"),
          )
          .child(
            div()
              .flex_none()
              .px(6)
              .rounded(8)
              .bg(t.raised)
              .text_size(SMALL - 1)
              .text_color(t.muted)
              .child(ticket.type),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_color(checked ? t.foreground : t.dim)
              .when(problems.length > 0, (el) => el.text_color(t.blocked))
              .child(ticket.title.trim() === "" ? "(no title)" : ticket.title),
          )
          .when(deps.length > 0, (el) =>
            el.child(
              div()
                .flex_none()
                .max_w(260)
                .truncate()
                .text_size(SMALL)
                .text_color(t.dim)
                .child(`→ ${deps.join(", ")}`),
            ),
          ),
      )
      .when(problems.length > 0 && !open, (el) =>
        el.child(div().pl(32).text_size(SMALL).text_color(t.blocked).child(problems.join("; "))),
      )
      .when(sets.length > 0, (el) =>
        el.child(
          v_flex()
            .pl(32)
            .pr(6)
            .children(
              sets.map((set) =>
                requestedSet(t, `draft-set-${ref}-${set.set}`, set, {
                  button: button(t, `draft-drop-${ref}-${set.set}`, "Drop", (_e, cx) =>
                    this.dropSet(ref, set.set, cx),
                  ),
                }),
              ),
            ),
        ),
      )
      .when(open, (el) => el.child(this.editor(t, ref, problems)));
  }

  /**
   * The open ticket's title, dependencies and body.
   *
   * @param {string} ref
   * @param {string[]} problems
   */
  editor(t, ref, problems) {
    return v_flex()
      .id(`draft-editor-${ref}`)
      .ml(32)
      .my(6)
      .p(10)
      .gap(8)
      .rounded(6)
      .border(1)
      .border_color(problems.length > 0 ? t.blocked : t.border)
      .bg(t.background)
      .children(
        DRAFT_FIELDS.map((field) =>
          h_flex()
            .gap(10)
            .items_start()
            .child(
              div()
                .w(84)
                .flex_none()
                .pt(4)
                .text_size(SMALL)
                .text_color(t.muted)
                .child(FIELD_LABELS[field]),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .rounded(5)
                .border(1)
                .border_color(t.input)
                .bg(t.background)
                .px(6)
                .when(field === "body", (el) => el.py(6))
                .on_key_down((e, cx) => {
                  if (e.key !== "escape") return;
                  cx.stop_propagation();
                  this.escape(true, cx);
                })
                .child(field === "body" ? Textarea.new(this.body) : Input.new(this.inputs[field])),
            ),
        ),
      )
      .child(
        div()
          .pl(94)
          .text_size(SMALL)
          .text_color(t.dim)
          .child(`ref ${ref} · dependencies are refs of this draft or keys such as DASH-3`),
      )
      .when(problems.length > 0, (el) =>
        el.child(div().pl(94).text_size(SMALL).text_color(t.blocked).child(problems.join("; "))),
      );
  }

  /** @param {Draft | undefined} stored */
  footer(t, stored) {
    const gone = this.view().kind === "gone";
    if (stored === undefined && !this.finished && !gone && this.message === null) {
      return div().flex_none();
    }
    const message = this.message;
    const dirty = this.dirty();
    /** @type {{ text: string; error: boolean } | null} */
    const line =
      this.asking === "discard"
        ? { text: "Discard this draft? Its tickets won't be created.", error: true }
        : this.asking === "close"
          ? { text: "Close and lose your edits to the draft?", error: true }
          : (message ??
            (dirty ? { text: "Edited: Accept sends your changes", error: false } : null));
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
          .text_color(line?.error ? t.blocked : t.muted)
          .child(line?.text ?? ""),
      )
      .when(this.finished || stored === undefined, (el) =>
        el.when(this.overlay !== null, (el) =>
          el.child(button(t, "draft-close", "Close", () => this.leave())),
        ),
      )
      .when(!this.finished && stored !== undefined, (el) => {
        if (this.asking === "discard") {
          return el
            .child(
              button(t, "draft-keep", "Keep it", (_e, cx) => {
                this.asking = null;
                cx.notify();
              }),
            )
            .child(button(t, "draft-discard-yes", "Discard", (_e, cx) => this.discard(cx), true));
        }
        if (this.asking === "close") {
          return el
            .child(
              button(t, "draft-keep-editing", "Keep editing", (_e, cx) => {
                this.asking = null;
                cx.notify();
              }),
            )
            .child(
              button(t, "draft-close-anyway", "Close", (_e, cx) => {
                this.revert(cx);
                this.leave();
              }),
            );
        }
        return el
          .when(dirty, (el) =>
            el.child(button(t, "draft-revert", "Revert", (_e, cx) => this.revert(cx))),
          )
          .child(button(t, "draft-discard", "Discard…", (_e, cx) => this.discard(cx)))
          .child(
            button(
              t,
              "draft-accept",
              this.busy ? "Working…" : "Accept",
              (_e, cx) => this.accept(cx),
              true,
            ),
          );
      });
  }
}

function note(t, text, error = false) {
  return div()
    .py(10)
    .text_color(error ? t.blocked : t.dim)
    .child(text);
}

function button(t, id, label, onClick, primary = false) {
  return div()
    .id(id)
    .flex_none()
    .px(10)
    .py(3)
    .rounded(5)
    .text_size(SMALL)
    .bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground)
    .cursor_pointer()
    .hover((s) => (primary ? s.opacity(0.9) : s.bg(t.hover)))
    .on_click((e, cx) => {
      cx.stop_propagation();
      onClick(e, cx);
    })
    .child(label);
}
