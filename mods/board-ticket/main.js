/**
 * board-ticket: the ticket dialog (spec §3.1 Ticket dialog), with the tabs
 * Details, Dependencies, Review, Runs and History.
 *
 * - Details: the editable fields (title, type, parent, labels, priority,
 *   risk, agent policy, not before, due) and the markdown body, shown with
 *   `TextView.markdown` and edited in place. Save sends the changed fields
 *   to `PATCH /v1/tickets/:key`; the engine validates them, and its
 *   problems are shown under the fields they concern. The state changes
 *   only through a transition (drag the card on the board). The permission
 *   sets the ticket asks for (§7.12) show with their state and what they
 *   add; Remove and Ask for change them on Save.
 * - Dependencies: a small graph of what the ticket depends on and what
 *   depends on it, with their states, and its children; `depends_on` is
 *   edited here. Clicking a ticket shows it (Back returns).
 * - Review: the review rounds, the latest first (§3.1, §8.4): verdict,
 *   risk, findings grouped by severity, the acceptance-criteria checklist,
 *   then Diff (a terminal tab with `git diff` of the commits the round read,
 *   in the ticket's worktree). Once posted on the pull request, a round
 *   links to its review there (§8.5). Approve, Request changes (with a comment)
 *   and Cancel send `POST /v1/tickets/:key/decision`; the person's earlier
 *   decisions are listed under them.
 * - Runs: the ticket's runs, newest first (profile, node, state, start and
 *   end time), each with "Go to agent" (§7.10: `agent.focus` when the app
 *   shows its terminal, else a pane with `board attach <KEY>`) and "Peek"
 *   (`terminal.peek`) when the app shows it. The latest implementation run
 *   offers Restart, Take over and Cancel run (§7.8, `runTabOffer`); Take
 *   over, Cancel run and a Restart that approves permission sets again ask
 *   first, and the engine's refusals are shown with
 *   their reason.
 * - History: the state changes, with who made them and when
 *   (`GET /v1/tickets/:key/history`).
 *
 * Opened as a dialog (the board's cards, the inbox) or as a tab named after
 * the ticket (a toast, D54). A toast's tab that finds another tab with the
 * same name and this mod in the shown space shows that one and closes
 * itself.
 *
 * With `{ "draft": "<id>" }` instead of a ticket it shows the draft view
 * (spec §9.1, `draft-panel.js`): a planning run's breakdown as a checkbox
 * tree with editable titles, bodies and dependencies, and Accept and
 * Discard. The inbox opens a `draft` item this way.
 *
 * With `{ "new": true }` it is **New ticket** (spec §3.1): Details and
 * Dependencies of an empty ticket, with Create (or ⌘S); the engine's
 * problems show under the fields, and the dialog then shows the new ticket.
 * With `{ "plan": true }` it is **New from prompt** (`plan-panel.js`). Both
 * take a `project`, or ask for one (the palette).
 *
 * Props: `{ "ticket": "DASH-42", "tab": "details" | "dependencies" | "review"
 * | "runs" | "history", "client_toml": "/path/client.toml" }` or `{ "draft":
 * "2026-11-29-pulse", "client_toml": … }`; `tab` and `client_toml` are
 * optional.
 */

import { h_flex, Input, InputState, Textarea, TextareaState, TextView, v_flex } from "gpui-base";
import { div, View } from "gpui-kit";
import {
  agents,
  checking,
  closeOverlay,
  nextCommand,
  panes,
  props,
  run,
  spaces,
  terminals,
  theme,
} from "herdr";
import { draftFromProps, PERMISSIONS_PATH } from "./draft.js";
import { DraftPanel } from "./draft-panel.js";
import { goToAgent, peekCommand, runsPath } from "./lib/board-agent.js";
import { createBoardClient, takeAgentRoute } from "./lib/board-io.js";
import { acceptRow, conflictRows } from "./lib/board-sync.js";
import { TICKET_MOD } from "./lib/board-toasts.js";
import {
  ACCEPT_LABEL,
  ACCEPT_NOTE,
  acceptDone,
  acceptFailed,
  acceptPath,
  DIFF_LEGEND,
  issueLine,
  localLabelsNote,
  newTicketPath,
  PROJECTS_PATH,
  resolveDone,
  resolveFailed,
  resolvePath,
  TAKE_LABELS,
} from "./lib/view-actions.js";
import { PlanPanel } from "./plan-panel.js";
import { projectChips } from "./project-chips.js";
import { requestedSet } from "./sets.js";
import {
  asksFirst,
  buildPatch,
  CANCEL_QUESTION,
  CHOICES,
  changeSet,
  changesField,
  choiceLabel,
  createBlocker,
  createProblems,
  decisionClick,
  decisionLines,
  decisionMessage,
  decisionNotice,
  decisionPath,
  decisionRequest,
  dependencyGraph,
  diffCommand,
  duplicateTicketTab,
  EMPTY_TICKET,
  editsAfterSave,
  escapeAction,
  FIELD_NAMES,
  fieldText,
  findingPlace,
  fixLines,
  historyPath,
  historyText,
  inActiveState,
  keyFromProps,
  latestImplementationRun,
  markedTabs,
  NEW_TICKET_TABS,
  NODE_GLYPHS,
  newTicketBody,
  newTicketDetail,
  pendingEdits,
  problemsAfterEdit,
  pullRequestView,
  RUN_ACTION_LABELS,
  restartedSets,
  reviewRounds,
  runActionDone,
  runActionFailed,
  runActionPath,
  runActionQuestion,
  runSetsText,
  runsNewestFirst,
  runTabOffer,
  runText,
  saveProblems,
  setsChange,
  startFromProps,
  TAB_NAMES,
  TABS,
  tabFromProps,
  ticketDetailAffects,
  ticketPath,
  ticketViewAffects,
  workflowPath,
} from "./ticket.js";

/** @typedef {import("./ticket.js").Field} Field */
/** @typedef {import("./ticket.js").TabId} TabId */
/** @typedef {import("./ticket.js").GraphNode} GraphNode */
/** @typedef {import("./ticket.js").StatusChange} StatusChange */

/** How long a new ticket tab waits for the app to show it before looking for a duplicate (ms). */
const REUSE_DELAY_MS = 150;
const LABEL_W = 96;
const SMALL = 12;

/** The single-line fields, and what their inputs suggest. */
const INPUTS = /** @type {const} */ ({
  title: "Title",
  parent: "DASH-7",
  labels: "area:mods, node:gpu-box",
  depends_on: "DASH-3 DASH-4",
  not_before: "2026-12-05",
  due: "2026-12-20",
});

const STATUS_TEXT = {
  starting: "Connecting…",
  live: "Live",
  offline: "Engine unreachable",
  unauthorized: "Token refused",
  unconfigured: "Not set up",
  stopped: "Stopped",
};

/** The linked ticket whose Issue line `herdr-app check` draws. */
const CHECK_LINKED = {
  ticket: { key: "CHECK-1", from_outside: "waiting" },
  sync: {
    issue: { number: 1, url: "https://github.com/example/check/issues/1" },
    last_synced: null,
    conflicts: [
      { field: "priority", board: 1, github: 2 },
      { field: "body", board: "Check\n", github: "Checked\n" },
    ],
    outside: ["https://github.com/example/other/issues/2"],
    github_only: [],
    left: [],
    pending: ["parent"],
    held: false,
    local_comments: 1,
  },
};

export default class BoardTicket extends View {
  init(_props, cx) {
    const p = props() ?? {};
    /** @type {string | null} */
    this.key = keyFromProps(p);
    /** @type {TabId} */
    this.tab = tabFromProps(p);
    /** @type {string | null} */
    this.overlay = typeof p.overlay === "string" ? p.overlay : null;
    this.client = createBoardClient(
      typeof p.client_toml === "string" ? { configPath: p.client_toml } : {},
    );
    const sameProject = ticketViewAffects(() => this.detail?.data);
    this.detail = this.client.resource(this.key === null ? null : ticketPath(this.key), {
      affects: ticketDetailAffects(() => this.detail?.data),
    });
    this.history = this.client.resource(this.historyWanted(), { affects: sameProject });
    // What waits for an account comes with an inbox change, which names no project (§7.11).
    this.runs = this.client.resource(this.runsWanted(), {
      affects: (change) => change.kind === "inbox" || sameProject(change),
    });
    /** The ticket's project's workflow: whether its state takes a decision (§8.4). */
    this.workflow = this.client.resource(null, {
      affects: (change) => change.kind === "project" && sameProject(change),
    });

    const start = this.key === null ? startFromProps(p) : null;
    /**
     * A ticket that isn't created yet, and the project it is for.
     * @type {{ project: string | null; fixed: boolean } | null}
     */
    this.creating =
      start?.kind === "new" ? { project: start.project, fixed: start.project !== null } : null;
    /** The projects to pick from, when the props name none. */
    this.projects = this.client.resource(
      start !== null && start.project === null ? PROJECTS_PATH : null,
      { affects: (change) => change.kind === "project" },
    );
    /** The permission sets a new ticket can ask for (§7.12). */
    this.sets = this.client.resource(this.creating === null ? null : PERMISSIONS_PATH, {
      affects: (change) => change.kind === "settings" || change.kind === "project",
    });

    /** @type {Partial<Record<Field, string>>} The form's text where it differs from the ticket. */
    this.edits = {};
    /** @type {Map<string, string[]> | null} The engine's problems with the last save, by field. */
    this.problems = null;
    /** Whether the last save failed for something not under a field (the footer says what). */
    this.otherProblems = false;
    /** Whether Esc with unsaved edits is asking to discard them. */
    this.asking = false;
    /** @type {{ text: string; error: boolean } | null} */
    this.message = null;
    this.saving = false;
    this.editingBody = this.creating !== null;
    /** @type {string[]} The tickets shown before this one (Dependencies' links). */
    this.back = [];
    /** @type {Date | null} The load of the ticket the inputs show. */
    this.syncedAt = null;

    this.handle = cx.focus_handle();
    /** @type {Record<string, any>} */
    this.inputs = {};
    for (const [field, placeholder] of Object.entries(INPUTS)) {
      const state = InputState.new({ placeholder });
      state.on("change", (_e, cx) => this.edited(/** @type {Field} */ (field), state.value(), cx));
      state.on("submit", (_e, cx) => this.save(cx));
      this.inputs[field] = state;
    }
    this.body = TextareaState.new({ placeholder: "Markdown", rows: 18 });
    this.body.on("change", (_e, cx) => this.edited("body", this.body.value(), cx));
    /** The comment for a decision on the Review tab (Request changes needs one). */
    this.comment = TextareaState.new({
      placeholder: "What to change (for Request changes)",
      rows: 4,
    });
    /** @type {import("./ticket.js").DecisionKind | null} The decision being sent. */
    this.deciding = null;
    /** Whether the decision box is asking before Cancel is sent. */
    this.confirmingCancel = false;
    /** @type {{ run: string; action: import("./ticket.js").RunAction } | null} The run action that asks first. */
    this.runConfirming = null;
    /** @type {{ run: string; action: import("./ticket.js").RunAction } | null} The run action under way. */
    this.runActing = null;
    /** Whether a conflict's choice or Accept is under way (§14.5, §14.7). */
    this.settling = false;

    const draft = draftFromProps(p);
    /** @type {DraftPanel | null} The draft view, when the props name a draft. */
    this.draftPanel =
      draft === null || this.key !== null
        ? null
        : new DraftPanel(draft, this.client, { overlay: this.overlay, handle: this.handle });
    /** @type {PlanPanel | null} New from prompt, when the props ask for it. */
    this.planPanel =
      start?.kind === "plan" || checking()
        ? new PlanPanel(start?.project ?? null, this.client, {
            overlay: this.overlay,
            handle: this.handle,
            projects: this.projects,
          })
        : null;

    if (this.overlay !== null) this.handle.focus();
    if (checking()) {
      this.preview();
      return;
    }
    // `startBoardClient`, and the workflow follows the loaded ticket's project.
    cx.spawn(async (cx) => {
      await this.client.run({
        sleep: (ms) => cx.sleep(ms),
        notify: () => {
          this.sync();
          this.draftPanel?.sync();
          if (this.followWorkflow()) void this.workflow.reload().then(() => cx.notify());
          cx.notify();
        },
      });
    });
    if (this.key !== null && this.overlay === null) this.reuseOpenTab(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) === "focus") this.handle.focus();
        cx.notify();
      }
    });
  }

  async close() {
    for (const state of Object.values(this.inputs)) state.release();
    this.body.release();
    this.draftPanel?.release();
    this.planPanel?.release();
    this.comment.release();
    await this.client.stop();
  }

  /**
   * A toast opens its ticket with `tab.new`, every time it is clicked: when
   * this view's new tab duplicates one already open, show that one and
   * close this one (`duplicateTicketTab`, D54).
   */
  reuseOpenTab(cx) {
    const key = this.key;
    if (key === null) return;
    cx.timer.after(REUSE_DELAY_MS, () => {
      const duplicate = duplicateTicketTab(spaces(), panes(), key, TICKET_MOD);
      if (duplicate === null) return;
      run("tab.select", { id: duplicate.keep });
      run("tab.close", { id: duplicate.close, confirmed: true });
    });
  }

  // ── State ──────────────────────────────────────────────────────────────────

  /** Points the workflow at the loaded ticket's project; whether it moved. */
  followWorkflow() {
    const project = this.ticket() === undefined ? undefined : this.detail.data?.project;
    const path = typeof project === "string" ? workflowPath(project) : null;
    if (path === null || path === this.workflow.path) return false;
    this.workflow.moveTo(path);
    return true;
  }

  /** The history is read only while its tab is shown (it walks the git history). */
  historyWanted() {
    return this.tab === "history" && this.key !== null ? historyPath(this.key) : null;
  }

  /** The runs are read while their tab, or the Review tab (for Diff's worktree), is shown. */
  runsWanted() {
    return (this.tab === "runs" || this.tab === "review") && this.key !== null
      ? runsPath(this.key)
      : null;
  }

  /**
   * `herdr-app check` has no engine: New ticket is drawn, with projects to
   * pick, permission sets, an edit and a refusal, New from prompt, and a
   * linked ticket's Issue line.
   */
  preview() {
    this.creating = { project: null, fixed: false };
    this.projects.data = { projects: [{ slug: "check", name: "Check" }] };
    this.sets.data = { sets: [{ name: "registries", description: "Check" }] };
    this.edits = { title: "Check", permissions: changeSet("", "registries", true, false) };
    this.problems = new Map([["title", ["Check"]]]);
    this.message = { text: "Check", error: true };
  }

  /** What the tabs show: the ticket as read, or the empty one being made. */
  shownDetail() {
    if (this.creating !== null) return newTicketDetail(this.creating.project, this.sets.data);
    return this.ticket() === undefined ? undefined : this.detail.data;
  }

  ticket() {
    if (this.creating !== null) return EMPTY_TICKET;
    const data = this.detail.data;
    return data !== undefined && data.ticket.key === this.key ? data.ticket : undefined;
  }

  dirty() {
    return Object.keys(this.edits).length > 0;
  }

  /**
   * After a load of the ticket: edits that now match it are dropped, and
   * the fields not being edited show the ticket as it is.
   */
  sync() {
    const ticket = this.ticket();
    if (ticket === undefined || this.detail.loadedAt === this.syncedAt) return;
    this.syncedAt = this.detail.loadedAt;
    this.edits = pendingEdits(ticket, this.edits);
    for (const [field, state] of Object.entries(this.inputs)) {
      if (field in this.edits) continue;
      const text = fieldText(ticket, /** @type {Field} */ (field));
      // Text that stands for the same value (`a,b` for `a, b`) is left as typed.
      if (changesField(ticket, /** @type {Field} */ (field), state.value())) state.set_value(text);
    }
    if (!("body" in this.edits) && this.body.value() !== ticket.body) {
      this.body.set_value(ticket.body);
    }
  }

  /**
   * @param {Field} field
   * @param {string} text
   */
  edited(field, text, cx) {
    const ticket = this.ticket();
    if (ticket === undefined) return;
    if (changesField(ticket, field, text)) this.edits[field] = text;
    else delete this.edits[field];
    this.asking = false;
    // A problem the engine had with the field's old text no longer applies.
    this.problems = problemsAfterEdit(this.problems, field);
    const stale = this.problems !== null && this.problems.size === 0 && !this.otherProblems;
    if (this.message !== null && (!this.message.error || stale)) this.message = null;
    cx.notify();
  }

  /** **Create** (§3.1): sends the new ticket, then shows it. */
  create(cx) {
    const creating = this.creating;
    if (creating === null || this.saving) return;
    const blocker = createBlocker(creating.project, this.edits);
    if (blocker !== null || creating.project === null) {
      this.message = { text: blocker ?? "", error: true };
      cx.notify();
      return;
    }
    const path = newTicketPath(creating.project);
    const sent = { ...this.edits };
    const body = newTicketBody(sent);
    this.saving = true;
    this.message = null;
    this.asking = false;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const answer = /** @type {any} */ (await this.client.request("POST", path, body));
        const key = answer.ticket.key;
        this.creating = null;
        this.key = key;
        this.editingBody = false;
        this.problems = null;
        this.otherProblems = false;
        this.detail.moveTo(ticketPath(key));
        await this.detail.reload();
        // What was typed while Create was under way is an unsaved edit of the new ticket.
        this.edits = editsAfterSave(sent, this.edits);
        this.syncedAt = null;
        this.sync();
        this.message = { text: `Created ${key}`, error: false };
      } catch (error) {
        const problems = createProblems(error, body);
        this.problems = problems.fields;
        this.otherProblems = problems.other;
        this.message = { text: problems.message, error: true };
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  save(cx) {
    if (this.creating !== null) return this.create(cx);
    const ticket = this.ticket();
    const key = this.key;
    if (ticket === undefined || key === null || this.saving) return;
    const sent = { ...this.edits };
    const patch = buildPatch(ticket, sent);
    if (Object.keys(patch).length === 0) {
      this.revert();
      cx.notify();
      return;
    }
    this.saving = true;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.client.request("PATCH", ticketPath(key), patch);
        if (key !== this.key) return;
        // Keep what was typed while the save was in flight.
        this.edits = editsAfterSave(sent, this.edits);
        this.problems = null;
        this.otherProblems = false;
        if (!("body" in this.edits)) this.editingBody = false;
        this.syncedAt = null;
        await this.detail.reload();
        this.message =
          this.detail.error === null
            ? { text: "Saved", error: false }
            : {
                text: `Saved, but couldn't read it again: ${this.detail.error.message}`,
                error: true,
              };
        this.sync();
      } catch (error) {
        if (key !== this.key) return;
        const problems = saveProblems(error, patch);
        this.problems = problems.fields;
        this.otherProblems = problems.other;
        this.message = { text: problems.message, error: true };
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  revert() {
    this.edits = {};
    this.problems = null;
    this.otherProblems = false;
    this.asking = false;
    this.message = null;
    this.editingBody = false;
    this.syncedAt = null;
    if (this.creating !== null) this.clearInputs();
    this.sync();
  }

  /** A new ticket's fields, empty again: there is no load to show. */
  clearInputs() {
    for (const state of Object.values(this.inputs)) state.set_value("");
    this.body.set_value("");
  }

  /**
   * Esc, or the Esc button (§3.1). Inside a field it only leaves the field;
   * with unsaved edits the footer asks before they are thrown away.
   *
   * @param {boolean} inField
   */
  escape(inField, cx) {
    switch (escapeAction({ inField, dirty: this.dirty(), asking: this.asking })) {
      case "leave-field":
        this.handle.focus();
        break;
      case "ask":
        this.asking = true;
        break;
      case "keep-editing":
        this.asking = false;
        break;
      case "close":
        if (this.overlay !== null) closeOverlay(this.overlay);
        break;
    }
    cx.notify();
  }

  discardAndClose(cx) {
    this.revert();
    if (this.overlay !== null) closeOverlay(this.overlay);
    cx.notify();
  }

  /** @param {TabId} tab */
  showTab(tab, cx) {
    this.tab = tab;
    this.history.moveTo(this.historyWanted());
    this.runs.moveTo(this.runsWanted());
    cx.spawn(async (cx) => {
      await Promise.all([this.history.reload(), this.runs.reload()]);
      cx.notify();
    });
  }

  /** Shows another ticket, from the Dependencies tab or Back. */
  goTo(key, cx, remember = true) {
    if (key === this.key) return;
    if (this.dirty()) {
      this.message = { text: "Save or revert the changes first", error: true };
      return;
    }
    if (remember && this.key !== null) this.back.push(this.key);
    this.key = key;
    this.revert();
    this.comment.set_value("");
    this.confirmingCancel = false;
    this.runConfirming = null;
    this.detail.moveTo(ticketPath(key));
    this.history.moveTo(this.historyWanted());
    this.runs.moveTo(this.runsWanted());
    cx.spawn(async (cx) => {
      await Promise.all([this.detail.reload(), this.history.reload(), this.runs.reload()]);
      this.sync();
      cx.notify();
    });
  }

  goBack(cx) {
    const key = this.back.at(-1);
    if (key === undefined || this.dirty()) {
      if (this.dirty()) this.message = { text: "Save or revert the changes first", error: true };
      return;
    }
    this.back.pop();
    this.goTo(key, cx, false);
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  render() {
    const t = theme();
    if (checking()) {
      return v_flex()
        .size_full()
        .child(this.ticketView(t))
        .children([this.planPanel?.render(t), ...this.issueRow(t, CHECK_LINKED)]);
    }
    if (this.draftPanel !== null) return this.draftPanel.render(t);
    if (this.planPanel !== null) return this.planPanel.render(t);
    return this.ticketView(t);
  }

  ticketView(t) {
    const detail = this.shownDetail();
    return v_flex()
      .id("board-ticket")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(this.overlay !== null ? t.popover : t.surface)
      .text_color(t.foreground)
      .text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "s" && (e.modifiers.platform || e.modifiers.control)) {
          cx.stop_propagation();
          this.save(cx);
        } else if (e.key === "escape" && this.runConfirming !== null) {
          // Esc answers the run action's question only: the run is kept.
          cx.stop_propagation();
          this.runConfirming = null;
          cx.notify();
        } else if (e.key === "escape" && this.overlay !== null) {
          cx.stop_propagation();
          this.escape(false, cx);
        }
      })
      .child(this.header(t, detail))
      .when(detail?.node_warning != null, (el) =>
        el.child(
          div()
            .flex_none()
            .px(16)
            .pb(6)
            .text_size(SMALL)
            .text_color(t.blocked)
            .child(`⚠ Waits for a node: ${detail.node_warning}`),
        ),
      )
      .child(this.tabBar(t))
      .child(
        v_flex()
          .id("ticket-tab")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .px(16)
          .py(12)
          .child(detail === undefined ? this.placeholder(t) : this.tabContent(t, detail)),
      )
      .child(this.footer(t));
  }

  header(t, detail) {
    return h_flex()
      .flex_none()
      .px(16)
      .pt(14)
      .pb(8)
      .gap(10)
      .items_center()
      .when(this.back.length > 0, (el) =>
        el.child(
          button(t, "ticket-back", `← ${this.back.at(-1)}`, (_e, cx) => {
            this.goBack(cx);
            cx.notify();
          }),
        ),
      )
      .child(
        div()
          .flex_none()
          .text_color(t.dim)
          .font_semibold()
          .child(this.creating !== null ? this.newTitle() : (this.key ?? "No ticket")),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(16)
          .font_semibold()
          .child(detail?.ticket.title ?? ""),
      )
      .when(detail !== undefined && this.creating === null, (el) =>
        el.child(
          div()
            .flex_none()
            .px(8)
            .py(1)
            .rounded(10)
            .bg(t.raised)
            .text_size(SMALL)
            .text_color(t.muted)
            .child(detail.ticket.status),
        ),
      )
      .when(this.overlay !== null, (el) =>
        el.child(button(t, "esc", "Esc", (_e, cx) => this.escape(false, cx))),
      );
  }

  newTitle() {
    const project = this.creating?.fixed ? this.creating.project : null;
    return project === null ? "New ticket" : `New ticket · ${project}`;
  }

  tabBar(t) {
    const marked = markedTabs(this.edits, this.problems);
    return h_flex()
      .flex_none()
      .px(12)
      .gap(2)
      .border_b(1)
      .border_color(t.border)
      .children(
        (this.creating === null ? TABS : NEW_TICKET_TABS).map((tab) => {
          const on = tab === this.tab;
          return div()
            .id(`tab-${tab}`)
            .px(10)
            .py(6)
            .border_b(2)
            .border_color(on ? t.accent : this.overlay !== null ? t.popover : t.surface)
            .text_color(on ? t.foreground : t.muted)
            .when(on, (el) => el.font_semibold())
            .cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => {
              this.showTab(tab, cx);
              cx.notify();
            })
            .child(marked.has(tab) ? `${TAB_NAMES[tab]} •` : TAB_NAMES[tab]);
        }),
      );
  }

  tabContent(t, detail) {
    switch (this.tab) {
      case "details":
        return this.details(t, detail);
      case "dependencies":
        return this.dependencies(t, detail);
      case "review":
        return this.reviewTab(t, detail);
      case "runs":
        return this.runsTab(t);
      case "history":
        return this.historyTab(t);
      default:
        return div();
    }
  }

  footer(t) {
    const dirty = this.dirty();
    const message = this.message;
    if (this.asking && dirty) return this.askFooter(t);
    const creating = this.creating !== null;
    if (!creating && !dirty && message === null) return div().flex_none();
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
          .child(message?.text ?? (creating ? "" : "Unsaved changes")),
      )
      .when(creating, (el) =>
        el.child(
          button(
            t,
            "create",
            this.saving ? "Creating…" : "Create",
            (_e, cx) => this.create(cx),
            true,
          ),
        ),
      )
      .when(dirty && !creating, (el) =>
        el
          .child(
            button(t, "revert", "Revert", (_e, cx) => {
              this.revert();
              cx.notify();
            }),
          )
          .child(
            button(t, "save", this.saving ? "Saving…" : "Save", (_e, cx) => this.save(cx), true),
          ),
      );
  }

  /** Esc with unsaved edits: discard them and close, or keep editing. */
  askFooter(t) {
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
          .text_color(t.blocked)
          .child("Close and discard the unsaved changes?"),
      )
      .child(
        button(t, "keep-editing", "Keep editing", (_e, cx) => {
          this.asking = false;
          cx.notify();
        }),
      )
      .child(button(t, "discard", "Discard and close", (_e, cx) => this.discardAndClose(cx), true));
  }

  /**
   * Wraps a field's control so Esc inside it only leaves the field and
   * never bubbles up to the dialog's close.
   */
  fieldKeys(control) {
    return control.on_key_down((e, cx) => {
      if (e.key !== "escape") return;
      cx.stop_propagation();
      this.escape(true, cx);
    });
  }

  // ── Details ────────────────────────────────────────────────────────────────

  /** A new ticket has no status yet: the engine chooses it (§13.3). */
  details(t, detail) {
    const ticket = detail.ticket;
    const creating = this.creating;
    return v_flex()
      .gap(8)
      .when(creating !== null && !creating.fixed, (el) =>
        el.child(
          this.row(
            t,
            "Project",
            projectChips(t, this.projects, creating?.project ?? null, (slug, cx) => {
              if (this.creating !== null) this.creating.project = slug;
              this.message = null;
              cx.notify();
            }),
          ),
        ),
      )
      .child(this.inputRow(t, "title"))
      .child(this.choiceRow(t, ticket, "type"))
      .when(creating === null, (el) =>
        el
          .child(this.row(t, "Status", div().text_color(t.muted).child(ticket.status)))
          .children(this.pullRequestRow(t, detail))
          .children(this.issueRow(t, detail)),
      )
      .child(this.inputRow(t, "parent"))
      .child(this.inputRow(t, "labels"))
      .children(this.localLabels(t, detail))
      .child(this.choiceRow(t, ticket, "priority"))
      .child(this.choiceRow(t, ticket, "risk"))
      .child(this.choiceRow(t, ticket, "agent"))
      .child(this.inputRow(t, "not_before"))
      .child(this.inputRow(t, "due"))
      .when(this.hasSets(detail), (el) => el.child(this.setsRow(t, detail.permissions)))
      .child(this.bodySection(t, ticket));
  }

  /**
   * The Pull request line (§3.1, under `pr`): its link, draft or ready and
   * auto-merge, its merge state (and why it is blocked), each required
   * check with its state and link, when it was last polled, and a step
   * that fails (`pr_failed`). Live: the change feed reloads the ticket when
   * the engine's record of it changes.
   */
  pullRequestRow(t, detail) {
    const pr = pullRequestView(detail);
    if (pr === null) return [];
    const tone = { ok: t.done, muted: t.muted, bad: t.blocked };
    const control = v_flex()
      .gap(2)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(linkText(t, "pr-link", pr.label, pr.url))
          .child(div().child(pr.summary))
          .child(div().text_size(SMALL).text_color(t.dim).child(pr.polled)),
      )
      .when(pr.merge !== "", (el) =>
        el.child(div().text_size(SMALL).text_color(tone[pr.mergeTone]).child(pr.merge)),
      )
      .children(
        pr.checks.map((c, i) =>
          h_flex()
            .gap(6)
            .text_size(SMALL)
            .child(div().w(14).flex_none().text_color(tone[c.tone]).child(c.glyph))
            .child(
              c.url === null ? div().child(c.name) : linkText(t, `pr-check-${i}`, c.name, c.url),
            )
            .child(div().text_color(t.dim).child(c.state)),
        ),
      )
      .when(pr.others !== "", (el) =>
        el.child(div().text_size(SMALL).text_color(t.dim).child(pr.others)),
      )
      .when(pr.error !== null, (el) =>
        el.child(div().text_size(SMALL).text_color(t.blocked).child(`⚠ ${pr.error}`)),
      );
    return [this.row(t, "Pull request", control)];
  }

  /**
   * The Issue line (§3.1, §14): the issue's link, when it was last synced,
   * what isn't the same on GitHub, the waiting conflicts with Keep board's
   * and Take GitHub's, and Accept on an outsider's issue (§14.7).
   */
  issueRow(t, detail) {
    const line = issueLine(detail);
    if (line === null) return [];
    const { issue } = line;
    const key = detail.ticket.key;
    const small = (/** @type {string} */ text) =>
      div().text_size(SMALL).text_color(t.dim).child(text);
    const control = v_flex()
      .gap(4)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .when(issue !== null, (el) =>
            el.child(linkText(t, "issue-link", issue?.label ?? "", issue?.url)),
          )
          .child(small(line.summary).min_w(0)),
      )
      .when(line.accept, (el) =>
        el.child(
          acceptRow(t, {
            label: ACCEPT_LABEL,
            note: ACCEPT_NOTE,
            busy: this.settling,
            accept: (cx) =>
              this.settle({ path: acceptPath(key) }, cx, acceptDone(key), (error) =>
                acceptFailed(key, error),
              ),
          }),
        ),
      )
      .children(
        conflictRows(t, line.conflicts, {
          labels: TAKE_LABELS,
          legend: DIFF_LEGEND,
          busy: this.settling,
          resolve: (field, take, cx) =>
            this.settle(
              { path: resolvePath(key), body: { field, take } },
              cx,
              resolveDone(key, field, take),
              (error) => resolveFailed(key, field, error),
            ),
        }),
      )
      .children(line.notes.map(small))
      .when(line.outside.length > 0, (el) =>
        el.child(
          h_flex()
            .gap(8)
            .flex_wrap()
            .text_size(SMALL)
            .child(div().text_color(t.dim).child("Relates to"))
            .children(
              line.outside.map(({ url, label }, i) =>
                linkText(t, `issue-outside-${i}`, label, url),
              ),
            ),
        ),
      );
    return [this.row(t, "Issue", control)];
  }

  /** Under the labels: those the issue sync keeps on the board (§14.3). */
  localLabels(t, detail) {
    const text = localLabelsNote(detail);
    if (text === null) return [];
    return [this.row(t, "", div().text_size(SMALL).text_color(t.dim).child(text))];
  }

  /**
   * Settles a waiting field (§14.5) or accepts the ticket (§14.7); the
   * footer says how it went.
   *
   * @param {{ path: string; body?: unknown }} what
   * @param {{ text: string; error: boolean }} done
   * @param {(error: unknown) => { text: string; error: boolean }} failed
   */
  settle(what, cx, done, failed) {
    const key = this.key;
    if (this.settling || key === null) return;
    this.settling = true;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let said = done;
      try {
        await this.client.request("POST", what.path, what.body);
      } catch (error) {
        said = failed(error);
      }
      try {
        // Another ticket may be shown by now (Dependencies' links).
        if (key !== this.key) return;
        this.message = said;
        await this.detail.reload();
        this.sync();
      } finally {
        this.settling = false;
        cx.notify();
      }
    });
  }

  /** A label, the control, and the engine's problems with that field under it. */
  row(t, label, control, field = null) {
    const problems = field === null ? [] : (this.problems?.get(field) ?? []);
    return h_flex()
      .gap(8)
      .items_start()
      .child(
        div()
          .w(LABEL_W)
          .flex_none()
          .pt(4)
          .text_color(field !== null && field in this.edits ? t.foreground : t.muted)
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

  /** @param {keyof typeof INPUTS} field */
  inputRow(t, field) {
    const problem = this.problems?.has(field) ?? false;
    return this.row(
      t,
      FIELD_NAMES[field],
      this.fieldKeys(
        div()
          .rounded(5)
          .border(1)
          .border_color(problem ? t.blocked : t.input)
          .bg(t.background)
          .px(6)
          .child(Input.new(this.inputs[field])),
      ),
      field,
    );
  }

  /** @param {"type" | "priority" | "risk" | "agent"} field */
  choiceRow(t, ticket, field) {
    const value = this.edits[field] ?? fieldText(ticket, field);
    return this.row(
      t,
      FIELD_NAMES[field],
      h_flex()
        .gap(4)
        .flex_wrap()
        .children(
          CHOICES[field].map((choice) => {
            const on = choice === value;
            return div()
              .id(`${field}-${choice || "unset"}`)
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
              .on_click((_e, cx) => this.edited(field, choice, cx))
              .child(choiceLabel(field, choice));
          }),
        ),
      field,
    );
  }

  /** Whether there are sets to show, or to ask for (an older engine answers none). */
  hasSets(detail) {
    const sets = detail.permissions;
    return sets !== undefined && (sets.requests.length > 0 || sets.available.length > 0);
  }

  /**
   * The permission sets the ticket asks for (§7.12): each with its state,
   * what it adds and Remove, and the others to ask for. The edit is the
   * change (`changeSet`), sent on Save.
   *
   * @param {any} t
   * @param {import("./ticket.js").TicketPermissionsView} view
   */
  setsRow(t, view) {
    const text = this.edits.permissions ?? "";
    const { add, remove } = setsChange(text);
    /** @type {(id: string, label: string, set: string, want: boolean, asked: boolean) => any} */
    const change = (id, label, set, want, asked) =>
      button(t, `${id}-${set}`, label, (_e, cx) =>
        this.edited("permissions", changeSet(text, set, want, asked), cx),
      );
    const small = (/** @type {string} */ line, /** @type {any} */ colour) =>
      div().w_full().min_w(0).text_size(SMALL).text_color(colour).child(line);
    const available = view.available.filter((set) => !add.includes(set.name));
    return this.row(
      t,
      FIELD_NAMES.permissions,
      v_flex()
        .gap(4)
        .pt(4)
        .children(
          view.requests.map((set) => {
            const removed = remove.includes(set.set);
            return requestedSet(t, `set-${set.set}`, set, {
              ...(removed ? { state: "removed on save" } : {}),
              button: change("set-toggle", removed ? "Keep" : "Remove", set.set, removed, true),
            });
          }),
        )
        .children(
          add.map((name) =>
            h_flex()
              .id(`set-added-${name}`)
              .gap(8)
              .items_center()
              .child(div().flex_none().font_semibold().child(name))
              .child(div().flex_1().text_size(SMALL).text_color(t.muted).child("asked for on save"))
              .child(change("set-undo", "Remove", name, false, false)),
          ),
        )
        .when(view.requests.length === 0 && add.length === 0, (el) =>
          el.child(small("none beyond the default", t.dim)),
        )
        .when(available.length > 0, (el) =>
          el.child(
            h_flex()
              .gap(6)
              .flex_wrap()
              .items_center()
              .child(div().text_size(SMALL).text_color(t.muted).child("Ask for"))
              .children(
                available.map((set) =>
                  change("set-ask", set.name, set.name, true, false).tooltip(
                    set.description === "" ? `Ask for ${set.name} on save` : set.description,
                  ),
                ),
              ),
          ),
        )
        .children(view.marks.map((mark) => small(`⚠ ${mark}`, t.blocked)))
        .when(view.refusal !== null, (el) =>
          el.child(small(`Can't be approved: ${view.refusal?.message}.`, t.blocked)),
        ),
      "permissions",
    );
  }

  bodySection(t, ticket) {
    const text = this.edits.body ?? ticket.body;
    const problems = this.problems?.get("body") ?? [];
    return v_flex()
      .gap(6)
      .pt(6)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            div()
              .flex_1()
              .text_color("body" in this.edits ? t.foreground : t.muted)
              .child(FIELD_NAMES.body),
          )
          .child(
            button(t, "body-mode", this.editingBody ? "Preview" : "Edit", (_e, cx) => {
              this.editingBody = !this.editingBody;
              if (this.editingBody) this.body.focus();
              cx.notify();
            }),
          ),
      )
      .children(problems.map((p) => div().text_size(SMALL).text_color(t.blocked).child(p)))
      .child(
        this.editingBody
          ? this.fieldKeys(
              div()
                .rounded(5)
                .border(1)
                .border_color(problems.length > 0 ? t.blocked : t.input)
                .bg(t.background)
                .p(6)
                .child(Textarea.new(this.body)),
            )
          : text.trim() === ""
            ? div().text_color(t.dim).child("No description.")
            : div()
                .id("body-view")
                .cursor_pointer()
                .on_click((e, cx) => {
                  if (e.click_count !== 2) return;
                  this.editingBody = true;
                  this.body.focus();
                  cx.notify();
                })
                .child(TextView.markdown("ticket-body", text).raw_html(false).selectable(true)),
      );
  }

  // ── Dependencies ───────────────────────────────────────────────────────────

  dependencies(t, detail) {
    // A new ticket has no graph yet, only what it will depend on.
    if (this.creating !== null) return this.inputRow(t, "depends_on");
    const graph = dependencyGraph(detail);
    const ticket = detail.ticket;
    return v_flex()
      .gap(14)
      .child(
        h_flex()
          .gap(0)
          .items_center()
          .child(this.nodeColumn(t, "Depends on", graph.left, "Nothing"))
          .child(arrows(t, graph.left, true))
          .child(
            v_flex()
              .w(150)
              .flex_none()
              .p(8)
              .gap(2)
              .rounded(6)
              .border(2)
              .border_color(graph.blocking > 0 ? t.blocked : t.accent)
              .bg(t.selected)
              .child(div().font_semibold().child(ticket.key))
              .child(div().truncate().text_size(SMALL).child(ticket.title))
              .child(
                div()
                  .text_size(SMALL)
                  .text_color(graph.blocking > 0 ? t.blocked : t.muted)
                  .child(
                    graph.blocking > 0
                      ? `${ticket.status} · waits for ${graph.blocking}`
                      : ticket.status,
                  ),
              ),
          )
          .child(arrows(t, graph.right, false))
          .child(this.nodeColumn(t, "Needed by", graph.right, "Nothing")),
      )
      .child(this.inputRow(t, "depends_on"))
      .when(detail.children.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(4)
            .child(div().text_color(t.muted).child("Children"))
            .children(
              dependencyGraph({ dependencies: detail.children, dependents: [] }).left.map((n) =>
                this.nodeBox(t, n, true),
              ),
            ),
        ),
      );
  }

  /**
   * @param {string} title
   * @param {GraphNode[]} nodes
   * @param {string} empty
   */
  nodeColumn(t, title, nodes, empty) {
    return v_flex()
      .flex_1()
      .min_w(0)
      .gap(4)
      .child(div().text_size(SMALL).text_color(t.muted).child(title))
      .children(
        nodes.length === 0
          ? [div().text_size(SMALL).text_color(t.dim).child(empty)]
          : nodes.map((n) => this.nodeBox(t, n, false)),
      );
  }

  /** @param {GraphNode} n */
  nodeBox(t, n, wide) {
    const colour = n.state === "done" ? t.done : n.state === "missing" ? t.blocked : t.muted;
    return h_flex()
      .id(`node-${n.key}-${wide ? "child" : "dep"}`)
      .h(32)
      .px(8)
      .gap(6)
      .items_center()
      .rounded(5)
      .border(1)
      .border_color(n.state === "done" ? t.border : colour)
      .bg(t.background)
      .when(n.state !== "missing", (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.goTo(n.key, cx);
            cx.notify();
          }),
      )
      .child(div().w(12).flex_none().text_color(colour).child(NODE_GLYPHS[n.state]))
      .child(div().flex_none().font_semibold().text_size(SMALL).child(n.key))
      .child(div().flex_1().min_w(0).truncate().text_size(SMALL).child(n.title))
      .child(
        div()
          .flex_none()
          .text_size(SMALL - 1)
          .text_color(t.dim)
          .child(n.status),
      );
  }

  // ── Review ─────────────────────────────────────────────────────────────────

  reviewTab(t, detail) {
    const rounds = reviewRounds(detail);
    const decisions = decisionLines(detail);
    const fixes = fixLines(detail);
    const [latest, ...earlier] = rounds;
    return v_flex()
      .gap(14)
      .child(latest === undefined ? note(t, "No review yet.") : this.roundView(t, latest, true))
      .child(this.decisionPart(t))
      .when(decisions.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(4)
            .child(div().text_color(t.muted).child("Decisions"))
            .children(
              decisions.map((d) =>
                v_flex()
                  .id(`decision-${d.number}`)
                  .gap(2)
                  .child(
                    h_flex()
                      .gap(10)
                      .child(
                        div().w(120).flex_none().text_size(SMALL).text_color(t.dim).child(d.when),
                      )
                      .child(div().flex_1().min_w(0).child(d.what)),
                  )
                  .when(d.comment !== "", (row) =>
                    row.child(
                      div()
                        .pl(130)
                        .text_size(SMALL)
                        .text_color(t.muted)
                        .child(
                          TextView.markdown(`decision-comment-${d.number}`, d.comment)
                            .raw_html(false)
                            .selectable(true),
                        ),
                    ),
                  ),
              ),
            ),
        ),
      )
      .when(fixes.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(4)
            .child(div().text_color(t.muted).child("Fix requests from the pull request"))
            .children(
              fixes.map((f) =>
                v_flex()
                  .id(`fix-${f.number}`)
                  .gap(2)
                  .child(
                    h_flex()
                      .gap(10)
                      .child(
                        div().w(120).flex_none().text_size(SMALL).text_color(t.dim).child(f.when),
                      )
                      .child(div().flex_1().min_w(0).child(f.what))
                      .child(
                        div()
                          .flex_none()
                          .text_size(SMALL)
                          .text_color(t.dim)
                          .child(f.head.slice(0, 7)),
                      ),
                  )
                  .children(
                    f.checks.map((c, i) =>
                      h_flex()
                        .pl(130)
                        .gap(6)
                        .text_size(SMALL)
                        .child(
                          c.url === null
                            ? div().child(c.name)
                            : linkText(t, `fix-${f.number}-check-${i}`, c.name, c.url),
                        )
                        .child(div().text_color(t.blocked).child(c.conclusion)),
                    ),
                  ),
              ),
            ),
        ),
      )
      .children(earlier.map((r) => this.roundView(t, r, false)));
  }

  /**
   * One review round: verdict and risk, the engine's note, the findings by
   * severity, the criteria checklist, then Diff.
   *
   * @param {import("./ticket.js").ReviewRound} r
   * @param {boolean} latest
   */
  roundView(t, r, latest) {
    const passed = r.verdict === "pass";
    return v_flex()
      .id(`round-${r.round}`)
      .gap(8)
      .p(10)
      .rounded(6)
      .border(1)
      .border_color(latest ? (passed ? t.done : t.blocked) : t.border)
      .bg(t.background)
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(div().font_semibold().child(`Round ${r.round}`))
          .child(
            div()
              .text_color(passed ? t.done : t.blocked)
              .font_semibold()
              .child(passed ? "✓ pass" : "✕ reject"),
          )
          .child(div().text_size(SMALL).text_color(t.muted).child(`risk ${r.risk}`))
          .when(r.url !== null, (el) =>
            el.child(
              linkText(t, `round-pr-${r.round}`, "on the pull request", r.url).text_size(SMALL),
            ),
          )
          .child(div().flex_1())
          .child(div().text_size(SMALL).text_color(t.dim).child(r.when)),
      )
      .when(r.note !== "", (el) =>
        el.child(div().text_size(SMALL).text_color(t.muted).child(r.note)),
      )
      .child(
        r.groups.length === 0
          ? div().text_size(SMALL).text_color(t.dim).child("No findings.")
          : v_flex()
              .gap(6)
              .children(
                r.groups.map((g) =>
                  v_flex()
                    .gap(2)
                    .child(
                      div()
                        .text_size(SMALL)
                        .font_semibold()
                        .text_color(
                          g.severity === "blocker" || g.severity === "major" ? t.blocked : t.muted,
                        )
                        .child(`${g.severity} (${g.findings.length})`),
                    )
                    .children(
                      g.findings.map((f, i) =>
                        v_flex()
                          .id(`finding-${r.round}-${g.severity}-${i}`)
                          .pl(10)
                          .gap(1)
                          .child(
                            h_flex()
                              .gap(8)
                              .child(div().flex_1().min_w(0).child(f.title))
                              .when(findingPlace(f) !== "", (row) =>
                                row.child(
                                  div()
                                    .flex_none()
                                    .text_size(SMALL)
                                    .text_color(t.dim)
                                    .child(findingPlace(f)),
                                ),
                              ),
                          )
                          .when(Boolean(f.detail?.trim()), (el) =>
                            el.child(
                              div()
                                .text_size(SMALL)
                                .text_color(t.muted)
                                .child(
                                  TextView.markdown(
                                    `finding-detail-${r.round}-${g.severity}-${i}`,
                                    f.detail ?? "",
                                  )
                                    .raw_html(false)
                                    .selectable(true),
                                ),
                            ),
                          ),
                      ),
                    ),
                ),
              ),
      )
      .child(
        v_flex()
          .gap(2)
          .child(
            div()
              .text_size(SMALL)
              .text_color(t.muted)
              .child(`Acceptance criteria: ${r.met} of ${r.criteria.length} met`),
          )
          .children(
            r.criteria.map((c, i) =>
              v_flex()
                .id(`criterion-${r.round}-${i}`)
                .pl(10)
                .child(
                  h_flex()
                    .gap(8)
                    .child(
                      div()
                        .w(14)
                        .flex_none()
                        .text_color(c.met ? t.done : t.blocked)
                        .child(c.met ? "☑" : "☐"),
                    )
                    .child(div().flex_1().min_w(0).child(c.text)),
                )
                .when(Boolean(c.evidence?.trim()), (el) =>
                  el.child(
                    div()
                      .pl(22)
                      .text_size(SMALL)
                      .text_color(t.dim)
                      .child(c.evidence ?? ""),
                  ),
                ),
            ),
          ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().flex_1().text_size(SMALL).text_color(t.dim).child(`${r.base} → ${r.head}`))
          .child(
            button(t, `diff-${r.round}`, "Diff", (_e, cx) => {
              this.openDiff(r);
              cx.notify();
            }),
          ),
      );
  }

  /**
   * The decision box while the ticket is in a review state; otherwise why
   * there is none (the engine refuses decisions elsewhere).
   */
  decisionPart(t) {
    const text = decisionNotice(this.workflow.data, this.ticket()?.status, this.workflow.error);
    return text === null ? this.decisionBox(t) : note(t, text);
  }

  /** The comment and Approve, Request changes and Cancel (§8.4). */
  decisionBox(t) {
    if (this.confirmingCancel) return this.cancelQuestion(t);
    const busy = this.deciding !== null;
    /** @param {import("./ticket.js").DecisionKind} kind */
    const label = (kind) =>
      this.deciding === kind
        ? "Sending…"
        : { approve: "Approve", changes: "Request changes", cancel: "Cancel ticket" }[kind];
    return v_flex()
      .gap(6)
      .child(
        this.fieldKeys(
          div()
            .rounded(5)
            .border(1)
            .border_color(t.input)
            .bg(t.background)
            .p(6)
            .child(Textarea.new(this.comment)),
        ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().flex_1())
          .child(
            button(
              t,
              "decide-cancel",
              label("cancel"),
              (_e, cx) => !busy && this.decide("cancel", cx),
            ),
          )
          .child(
            button(
              t,
              "decide-changes",
              label("changes"),
              (_e, cx) => !busy && this.decide("changes", cx),
            ),
          )
          .child(
            button(
              t,
              "decide-approve",
              label("approve"),
              (_e, cx) => !busy && this.decide("approve", cx),
              true,
            ),
          ),
      );
  }

  /** Cancel asks first: `cancelled` has no way out in the default workflow. */
  cancelQuestion(t) {
    return h_flex()
      .gap(8)
      .items_center()
      .p(8)
      .rounded(6)
      .border(1)
      .border_color(t.blocked)
      .child(div().flex_1().min_w(0).text_size(SMALL).text_color(t.blocked).child(CANCEL_QUESTION))
      .child(
        button(t, "keep-ticket", "Keep the ticket", (_e, cx) => {
          this.confirmingCancel = false;
          cx.notify();
        }),
      )
      .child(
        button(
          t,
          "confirm-cancel",
          this.deciding === "cancel" ? "Sending…" : "Cancel ticket",
          (_e, cx) => this.deciding === null && this.decide("cancel", cx),
          true,
        ),
      );
  }

  /**
   * Sends a decision (`POST /v1/tickets/:key/decision`); the footer says
   * what happened or why the engine refused. Cancel asks first.
   *
   * @param {import("./ticket.js").DecisionKind} kind
   */
  decide(kind, cx) {
    const key = this.key;
    if (key === null) return;
    if (decisionClick(kind, this.confirmingCancel) === "confirm") {
      this.confirmingCancel = true;
      cx.notify();
      return;
    }
    this.confirmingCancel = false;
    const request = decisionRequest(kind, this.comment.value());
    if (!request.ok) {
      this.message = { text: request.message, error: true };
      this.comment.focus();
      cx.notify();
      return;
    }
    this.deciding = kind;
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const answer =
          /** @type {{ ticket?: { status?: string; agent?: string }; warnings?: { message: string }[] }} */ (
            await this.client.request("POST", decisionPath(key), request.body)
          );
        if (key !== this.key) return;
        this.comment.set_value("");
        this.message = decisionMessage(
          kind,
          null,
          answer?.ticket?.status,
          answer?.ticket?.agent,
          answer?.warnings,
        );
        this.syncedAt = null;
        await this.detail.reload();
        this.sync();
      } catch (error) {
        if (key === this.key) this.message = decisionMessage(kind, error);
      } finally {
        this.deciding = null;
        cx.notify();
      }
    });
  }

  /**
   * Opens the round's diff in a terminal tab (`diffCommand`), closing the
   * dialog so it is seen.
   *
   * @param {import("./ticket.js").ReviewRound} r
   */
  openDiff(r) {
    if (this.key === null) return;
    const result = diffCommand(this.key, r, runsNewestFirst(this.runs.data), {
      terminals: terminals(),
      panes: panes(),
      spaces: spaces(),
    });
    if (!result.ok) {
      this.message = { text: result.reason, error: true };
      return;
    }
    this.leave();
    run(result.command.name, result.command.args);
  }

  // ── History ────────────────────────────────────────────────────────────────

  runsTab(t) {
    const data = this.runs.data;
    if (data === undefined) {
      return note(t, this.runs.error?.message ?? "Loading…", this.runs.error !== null);
    }
    const runs = runsNewestFirst(data);
    if (runs.length === 0) return note(t, "No agent has worked on this ticket yet.");
    const app = { terminals: terminals(), agents: agents() };
    const latest = latestImplementationRun(runs);
    // Restart and Take over only while the ticket is in an active state
    // (§7.8): they wait for the workflow, and say why if it doesn't load.
    const active = inActiveState(this.workflow.data, this.ticket()?.status);
    const workflowProblem = active === null ? (this.workflow.error?.message ?? null) : null;
    return v_flex()
      .gap(6)
      .children(
        runs.map((r) => {
          const text = runText(r, runs);
          const sets = runSetsText(r);
          const offer = runTabOffer(r, latest, active, workflowProblem, this.ticket());
          const route = goToAgent(r, app);
          const peek = peekCommand(r, app);
          return v_flex()
            .id(`run-${r.id}`)
            .gap(2)
            .py(4)
            .border_b(1)
            .border_color(t.border)
            .child(
              h_flex()
                .gap(10)
                .items_center()
                .child(div().w(18).flex_none().text_color(t[text.colour]).child(text.glyph))
                .child(div().flex_1().min_w(0).truncate().child(text.what))
                .child(
                  div().flex_none().text_size(SMALL).text_color(t[text.colour]).child(text.state),
                )
                .child(div().flex_none().text_size(SMALL).text_color(t.dim).child(text.when))
                .when(peek !== null, (el) =>
                  el.child(
                    button(t, `peek-${r.id}`, "Peek", () => {
                      if (peek === null) return;
                      this.leave();
                      run(peek.name, peek.args);
                    }),
                  ),
                )
                .when(route.kind !== "none", (el) =>
                  el.child(
                    button(t, `agent-${r.id}`, "Go to agent", (_e, cx) => {
                      this.goToAgent(route);
                      cx.notify();
                    }),
                  ),
                ),
            )
            .when(text.account !== "", (el) =>
              el.child(div().pl(28).text_size(SMALL).child(text.account)),
            )
            .children(
              text.handoffs.map((line) =>
                div().pl(28).text_size(SMALL).text_color(t.muted).child(line),
              ),
            )
            .when(text.note !== "", (el) =>
              el.child(
                div()
                  .pl(28)
                  .text_size(SMALL)
                  .text_color(r.error ? t.blocked : t.muted)
                  .child(text.note),
              ),
            )
            .when(sets !== "", (el) =>
              el.child(div().pl(28).text_size(SMALL).text_color(t.dim).child(sets)),
            )
            .when(offer.note !== null, (el) =>
              el.child(
                div()
                  .id(`run-wait-${r.id}`)
                  .pl(28)
                  .text_size(SMALL)
                  .text_color(offer.error ? t.blocked : t.muted)
                  .child(offer.note ?? ""),
              ),
            )
            .when(offer.actions.length > 0, (el) => el.child(this.runActions(t, r, offer.actions)));
        }),
      );
  }

  /**
   * Restart, Take over and Cancel run on the latest implementation run
   * (§7.8), Restart and Cancel run on a review run that can be restarted,
   * Cancel run on one whose hand-off waits (§7.11), or the
   * question before one that asks first.
   *
   * @param {any} t
   * @param {import("./ticket.js").Run} r
   * @param {import("./ticket.js").RunAction[]} actions
   */
  runActions(t, r, actions) {
    const row = h_flex().pl(28).pt(2).gap(8).items_center();
    // Two runs may offer Cancel run: the latest, and a review run whose hand-off waits.
    const asking = this.runConfirming?.run === r.id ? this.runConfirming.action : null;
    const acting = this.runActing?.run === r.id ? this.runActing.action : null;
    if (asking !== null && actions.includes(asking)) {
      const question = runActionQuestion(asking, this.key ?? r.id, true, this.restartSets(r));
      return row
        .p(8)
        .rounded(6)
        .border(1)
        .border_color(t.blocked)
        .child(div().flex_1().min_w(0).text_size(SMALL).text_color(t.blocked).child(question.text))
        .child(
          button(t, `keep-run-${r.id}`, question.keep, (_e, cx) => {
            this.runConfirming = null;
            cx.notify();
          }),
        )
        .child(
          button(
            t,
            `confirm-${asking}-${r.id}`,
            acting === asking ? "Sending…" : question.act,
            (_e, cx) => this.runAction(r, asking, cx, true),
            true,
          ),
        );
    }
    return row
      .child(div().flex_1())
      .children(
        actions.map((action) =>
          button(
            t,
            `${action}-${r.id}`,
            acting === action ? "Sending…" : RUN_ACTION_LABELS[action],
            (_e, cx) => this.runAction(r, action, cx),
          ),
        ),
      );
  }

  /** The sets a restart of this run approves again (§7.12). @param {import("./ticket.js").Run} r */
  restartSets(r) {
    return restartedSets(r, this.detail.data?.permissions?.requests ?? []);
  }

  /**
   * Sends a run action (`POST /v1/runs/:id/<action>`); the footer says what
   * happened or why the engine refused. Take over, Cancel run and a Restart
   * that approves permission sets again ask first.
   *
   * @param {import("./ticket.js").Run} r
   * @param {import("./ticket.js").RunAction} action
   * @param {boolean} [confirmed]
   */
  runAction(r, action, cx, confirmed = false) {
    const key = this.key;
    if (key === null || this.runActing !== null) return;
    if (asksFirst(action, this.restartSets(r)) && !confirmed) {
      this.runConfirming = { run: r.id, action };
      cx.notify();
      return;
    }
    this.runActing = { run: r.id, action };
    this.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const answer = await this.client.request("POST", runActionPath(r.id, action));
        if (key !== this.key) return;
        this.message = runActionDone(action, key, answer);
        this.syncedAt = null;
        await Promise.all([this.detail.reload(), this.runs.reload()]);
        this.sync();
      } catch (error) {
        if (key === this.key) this.message = runActionFailed(action, key, error);
        await this.runs.reload();
      } finally {
        this.runActing = null;
        this.runConfirming = null;
        cx.notify();
      }
    });
  }

  /**
   * Goes to a run's agent (§7.10), closing the dialog so the terminal is
   * seen.
   *
   * @param {import("./lib/board-agent.js").AgentRoute} route
   */
  goToAgent(route) {
    if (route.kind !== "none") this.leave();
    const problem = takeAgentRoute(route);
    if (problem !== null) this.message = { text: problem, error: true };
  }

  /** Closes the dialog, when it is one, so what opens next isn't under it. */
  leave() {
    if (this.overlay !== null) closeOverlay(this.overlay);
  }

  historyTab(t) {
    /** @type {{ history: StatusChange[] } | undefined} */
    const data = this.history.data;
    if (data === undefined) {
      return note(t, this.history.error?.message ?? "Loading…", this.history.error !== null);
    }
    if (data.history.length === 0) return note(t, "No state changes known.");
    return v_flex()
      .gap(2)
      .children(
        data.history.map((change, i) => {
          const { when, what, who } = historyText(change);
          return h_flex()
            .id(`history-${i}`)
            .h(26)
            .gap(10)
            .items_center()
            .child(div().w(120).flex_none().text_size(SMALL).text_color(t.dim).child(when))
            .child(div().flex_1().min_w(0).truncate().child(what))
            .child(
              div()
                .flex_none()
                .max_w(220)
                .truncate()
                .text_size(SMALL)
                .text_color(t.muted)
                .child(who),
            );
        }),
      );
  }

  // ── Shared pieces ──────────────────────────────────────────────────────────

  /** While there's no ticket to show: why. */
  placeholder(t) {
    if (this.key === null) return note(t, "No ticket given (props: { ticket }).", true);
    const state = this.client.state;
    const error = this.detail.error?.message;
    const text =
      error ??
      (state.status === "live" || state.status === "starting"
        ? "Loading…"
        : `${STATUS_TEXT[state.status] ?? state.status}${state.error ? `: ${state.error}` : ""}`);
    return note(t, text, error !== undefined || state.status !== "live");
  }
}

/** Text that opens `url` in the browser when clicked (a pull request, a check). */
function linkText(t, id, text, url) {
  return div()
    .id(id)
    .text_color(t.accent)
    .cursor_pointer()
    .hover((el) => el.underline())
    .on_click((_e, cx) => cx.open_url(url))
    .child(text);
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

/**
 * The arrows between a column of tickets and this one: one per ticket,
 * coloured by whether it blocks (dependencies not done).
 *
 * @param {GraphNode[]} nodes
 * @param {boolean} dependencies
 */
function arrows(t, nodes, dependencies) {
  return v_flex()
    .w(28)
    .flex_none()
    .gap(4)
    .pt(18)
    .items_center()
    .children(
      nodes.map((n) =>
        div()
          .h(32)
          .flex()
          .items_center()
          .text_color(dependencies && n.state !== "done" ? t.blocked : t.dim)
          .child("→"),
      ),
    );
}
