/**
 * board-view: one project's board (§3.1 Level 2), opened as a tab with
 * `props: {project}`.
 *
 * - Columns are the effective workflow's states, without `hidden_on_board`
 *   ones; collapsed columns (`triage` by default) show counts. Clicking a
 *   column header collapses or opens it.
 * - Swimlanes per parent with progress, in key order, "No parent" last.
 *   Clicking a lane's header collapses it; a collapsed lane shows counts.
 *   Collapsed lanes are kept per project in shared state, so every board
 *   view of the project shows the same.
 * - Cards in dispatch order inside each cell, with glyph, key, title and
 *   badges; blocked cards dimmed. Hovering a card highlights what it depends
 *   on and what depends on it, and the status line spells it out. Clicking
 *   a card opens the ticket dialog (`board-ticket`). Double-clicking a card
 *   with a run in progress (`●`, or the `⛔` of a blocked run) goes to the
 *   agent (§7.10): natively when the app shows its terminal, else in a pane
 *   with `board attach <KEY>`.
 * - Run terminals' spaces and tabs are named after the project and ticket
 *   (§7.6, `nameRunSpaces`).
 * - Dragging a card to another column asks the engine for that transition
 *   (`drag.js`): while dragging, the columns the engine won't allow now are
 *   dimmed; a rejected move springs back and a toast says why. The board
 *   changes only when it is read again after the engine made the move.
 * - Toolbar: project switcher, filter (`text label:<name> type:<type>`, and
 *   type chips), "New ticket" and "New from prompt", which open the ticket
 *   mod's dialogs, "Schedules", which opens this view with
 *   `view: "schedules"` as a tab (`schedules-panel.js`), "Chat", which opens
 *   it with `view: "chat"` (`chat-panel.js`), "Workflow", which opens the
 *   project's workflow editor (`board-workflow`) as a tab, and "Settings", which opens the settings
 *   view (`board-settings`) on the project's page, and Pause or Resume,
 *   with what is paused under the toolbar (§7.1).
 *
 * The rows are a virtual list (`board.js`), so a project of hundreds of
 * tickets costs what is on screen. Rows of a virtual list can't carry
 * handlers, so the element around the list hit-tests the pointer itself,
 * down to a card's pull request and issue badges: a click on one opens its
 * page in the browser, and a press on one never starts a drag.
 *
 * Props: `{ "project": "<slug>", "view": "schedules" | "chat", "chat":
 * "<id>", "client_toml": "/path/client.toml" }`, all optional: without a project, the view lists
 * the projects to pick from, with New project (`board-settings`).
 *
 * Sizes from `on_size_change` and event positions are window px; they are
 * divided by the app's zoom before they meet the written px of the elements.
 */

import {
  h_flex,
  Input,
  InputState,
  Popover,
  Scrollbar,
  VirtualListScrollHandle,
  v_flex,
  v_virtual_list,
} from "gpui-base";
import { div, View } from "gpui-kit";
import {
  agents,
  checking,
  notify,
  openOverlay,
  props,
  run,
  setShared,
  settings,
  shared,
  terminals,
  theme,
} from "herdr";
import {
  affectsBoard,
  affectsNotices,
  BADGE_TEXT,
  badges,
  boardPath,
  buildRows,
  CardNotices,
  cardGlyph,
  chatFromProps,
  collapsedChange,
  collapsedKey,
  collapsedSignature,
  describeCard,
  highlight,
  hitTest,
  inboxPath,
  isFilterEmpty,
  layout,
  linkBadgeAt,
  linkBadges,
  NO_PARENT,
  parseFilter,
  progressFill,
  progressText,
  projectFromProps,
  SIZES,
  toWritten,
  viewFromProps,
  WORKING_FRAMES,
  zoomOf,
} from "./board.js";
import { CHAT_RETRY_MS, ChatPanel } from "./chat-panel.js";
import {
  DRAG_THRESHOLD,
  dropAction,
  dropped,
  homeward,
  loadTargets,
  movePointer,
  press,
  requestMove,
  SPRING_MS,
  springBack,
  targetReason,
  targetState,
} from "./drag.js";
import { findRun, goToAgent, runsPath, SpaceNamer } from "./lib/board-agent.js";
import { createBoardClient, nameRunSpaces, takeAgentRoute } from "./lib/board-io.js";
import { PauseControl } from "./lib/board-pause.js";
import { TICKET_MOD } from "./lib/board-toasts.js";
import * as views from "./lib/view-actions.js";
import { SchedulesPanel } from "./schedules-panel.js";

/** This mod, for the Schedules and Chat tabs. */
const BOARD_MOD = "board-view";
/** The workflow editor's mod (`mods/board-workflow`). */
const WORKFLOW_MOD = "board-workflow";
/** The settings view's mod (`mods/board-settings`). */
const SETTINGS_MOD = "board-settings";

/** @typedef {import("./board.js").Board} Board */
/** @typedef {import("./board.js").Card} Card */
/** @typedef {import("./board.js").Row} Row */
/** @typedef {import("./drag.js").Drag} Drag */

const TEXT = 13;
const SMALL = 11.5;
const TOOLBAR_H = 40;
const STATUS_H = 24;
const TYPES = ["epic", "story", "task", "bug"];
/** Columns the dragged card can't go to now. */
const DIMMED = 0.35;
/**
 * How long a click on a card with a run waits for a second click before it
 * opens the ticket (ms): the dialog would otherwise take the double-click's
 * second press.
 */
const DOUBLE_CLICK_MS = 300;

const STATUS_TEXT = {
  starting: "Connecting…",
  offline: "Engine unreachable",
  unauthorized: "Token refused",
  unconfigured: "Not set up",
  stopped: "Stopped",
};

export default class BoardView extends View {
  init(_props, cx) {
    const p = props();
    const configPath = p?.client_toml;
    /** @type {string | null} */
    this.configPath = typeof configPath === "string" ? configPath : null;
    this.client = createBoardClient(typeof configPath === "string" ? { configPath } : {});
    /** @type {string | null} */
    this.slug = projectFromProps(p);
    /** @type {SchedulesPanel | null} The schedules, when the props ask for them. */
    this.schedules =
      viewFromProps(p) === "schedules" || checking()
        ? new SchedulesPanel(this.slug, this.client, cx.focus_handle())
        : null;
    /** @type {ChatPanel | null} The project's chat, when the props ask for it. */
    this.chat =
      viewFromProps(p) === "chat" || checking()
        ? new ChatPanel(this.slug, this.client, {
            handle: cx.focus_handle(),
            chat: chatFromProps(p),
            configPath: this.configPath,
          })
        : null;
    // Those views show no board, so they read none.
    const boardSlug = this.schedules === null && this.chat === null ? this.slug : null;
    this.projects = this.client.resource("/v1/projects", {
      affects: (change) => change.kind === "project",
    });
    /** @type {import("./lib/board-client.js").Resource<Board>} */
    this.board = this.client.resource(boardSlug === null ? null : boardPath(boardSlug), {
      affects: (change) => affectsBoard(change, this.slug),
    });
    // The inbox's "node unreachable" notices warn on cards (§7.3): the board
    // reloads when the project's notices change, not on every inbox change.
    this.notices = this.client.resource(boardSlug === null ? null : inboxPath(boardSlug), {
      affects: affectsNotices,
    });
    this.cardNotices = new CardNotices();
    /** Pause and Resume of the project (§7.1). */
    this.pause = new PauseControl(this.client, views, this.slug, () => this.board.reload());
    this.namer = new SpaceNamer();
    /** Bumped by every click on a card, so a delayed open is dropped by a second click. */
    this.clickToken = 0;

    /** @type {Set<string>} */
    this.collapsedLanes = new Set();
    /**
     * The project and shared value the collapsed lanes were read from, to see
     * another view's change.
     * @type {import("./board.js").CollapsedSource | null}
     */
    this.collapsedSource = null;
    /** @type {Set<string>} */
    this.columnToggles = new Set();
    /** @type {Set<string>} */
    this.types = new Set();
    this.filterText = "";
    /** @type {string | null} */
    this.hovered = null;
    /** @type {"pr" | "issue" | null} The badge of the hovered card the pointer is on. */
    this.hoveredLink = null;
    this.switcherOpen = false;
    /** The list's area, in window px (as `on_size_change` gives it). */
    this.body = { width: 0, height: 0 };
    /** The last rows and what they were built from; null after a collapse. */
    /** @type {{ key: unknown[]; model: import("./board.js").RowModel } | null} */
    this.cache = null;
    /** @type {Drag | null} The card being dragged, or moved by the engine. */
    this.drag = null;
    /** Bumped whenever a drag starts or is dropped, so late answers of an older one are ignored. */
    this.dragToken = 0;
    /** The release that ended a drag isn't a click on what is under it. */
    this.suppressClick = false;
    /**
     * The press on a pull request or issue badge, until its release. `moved`:
     * it went too far to be a click.
     * @type {{ key: string; kind: "pr" | "issue"; at: { x: number; y: number }; moved: boolean } | null}
     */
    this.linkPress = null;

    this.list = VirtualListScrollHandle.new();
    this.filter = InputState.new({ placeholder: "Filter: text  label:name  type:bug" });
    this.filter.on("change", (_e, cx) => {
      this.filterText = this.filter.value();
      this.hovered = null;
      cx.notify();
    });
    this.loadCollapsed();

    if (checking()) {
      this.pause.asking = true;
      this.pause.message = { text: "Check", error: true };
      return;
    }
    if (this.chat !== null) cx.timer.every(CHAT_RETRY_MS, (cx) => this.chat?.retry(cx));
    // `startBoardClient`, and the board follows its project's notices.
    cx.spawn(async (cx) => {
      await this.client.run({
        sleep: (ms) => cx.sleep(ms),
        notify: () => {
          this.schedules?.sync();
          void this.chat?.sync(cx);
          if (this.cardNotices.changed(this.notices.data)) {
            void this.board.reload().then(() => cx.notify());
          }
          cx.notify();
        },
      });
    });
  }

  async close() {
    this.schedules?.release();
    this.chat?.release();
    this.filter.release();
    this.list.release();
    await this.client.stop();
  }

  // ── State ──────────────────────────────────────────────────────────────────

  /** Shows another project's board. */
  switchTo(slug, cx) {
    if (slug === this.slug) return;
    this.slug = slug;
    if (this.schedules !== null) return this.schedules.moveTo(slug, cx);
    if (this.chat !== null) return this.chat.moveTo(slug, cx);
    // A reload of the old project still on its way is dropped when it answers.
    this.board.moveTo(boardPath(slug));
    this.pause.moveTo(slug);
    this.notices.moveTo(inboxPath(slug));
    this.cardNotices.forget();
    this.columnToggles = new Set();
    this.hovered = null;
    this.drag = null;
    this.linkPress = null;
    this.dragToken++;
    this.loadCollapsed();
    this.list.scroll_to_item(0);
    cx.notify();
    cx.spawn(async (cx) => {
      await Promise.all([this.board.reload(), this.notices.reload()]);
      this.cardNotices.changed(this.notices.data);
      cx.notify();
    });
  }

  /**
   * Collapsed lanes are remembered per project in shared state, so every
   * board view of the project (whatever its props) shows the same; read
   * again when another view changed them.
   */
  loadCollapsed() {
    const value = this.slug === null || checking() ? undefined : shared(collapsedKey(this.slug));
    const change = collapsedChange(this.collapsedSource, this.slug, value);
    if (change === null) return;
    this.collapsedSource = change.source;
    this.collapsedLanes = change.lanes;
    this.cache = null;
  }

  toggleLane(id) {
    if (this.collapsedLanes.has(id)) this.collapsedLanes.delete(id);
    else this.collapsedLanes.add(id);
    this.cache = null;
    if (this.slug !== null && !checking()) {
      const value = [...this.collapsedLanes].sort();
      this.collapsedSource = { slug: this.slug, signature: collapsedSignature(value) };
      setShared(collapsedKey(this.slug), value);
    }
  }

  /**
   * A click on a card: opens the ticket; on a card with a run, after
   * waiting for a second click, which goes to the agent instead.
   *
   * @param {Card} card
   * @param {number} clicks The event's `click_count`.
   * @param {any} cx
   */
  clickCard(card, clicks, cx) {
    const token = ++this.clickToken;
    if (card.run === null) return this.openTicket(card.key);
    if (clicks >= 2) return this.goToAgent(card, cx);
    cx.timer.after(DOUBLE_CLICK_MS, () => {
      if (token === this.clickToken) this.openTicket(card.key);
    });
  }

  /**
   * Goes to the agent of a card's run (§7.10): its terminal, from the
   * ticket's runs, natively or attached through the engine.
   *
   * @param {Card} card
   * @param {any} cx
   */
  goToAgent(card, cx) {
    const id = card.run;
    if (id === null || checking()) return;
    cx.spawn(async () => {
      let problem;
      try {
        const found = findRun(await this.client.get(runsPath(card.key)), id);
        problem =
          found === undefined
            ? "Its run has ended."
            : takeAgentRoute(goToAgent(found, { terminals: terminals(), agents: agents() }));
      } catch (error) {
        problem = `Couldn't read its runs: ${error?.message ?? error}`;
      }
      if (problem !== null) {
        notify({ title: `Can't go to ${card.key}'s agent`, body: problem, level: "warning" });
      }
    });
  }

  /** Opens the ticket dialog on a card. */
  openTicket(key) {
    if (checking()) return;
    openOverlay({
      mod: TICKET_MOD,
      kind: "dialog",
      modal: true,
      width: 760,
      height: 0.85,
      props: {
        ticket: key,
        tab: "details",
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
    });
  }

  /**
   * New ticket or New from prompt (§3.1): the ticket mod's dialog.
   *
   * @param {{ new: true } | { plan: true }} what
   */
  openNew(what) {
    if (this.slug === null || checking()) return;
    openOverlay({
      mod: TICKET_MOD,
      kind: "dialog",
      modal: true,
      width: "plan" in what ? 620 : 760,
      height: "plan" in what ? 0.5 : 0.85,
      props: {
        ...what,
        project: this.slug,
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
    });
  }

  /**
   * The project's schedules or its chat (§3.1), as a tab of this mod.
   *
   * @param {"Schedules" | "Chat"} name
   * @param {"schedules" | "chat"} view
   */
  openView(name, view) {
    if (this.slug === null || checking()) return;
    run("tab.new", {
      name: `${name} · ${this.slug}`,
      mod: BOARD_MOD,
      props: {
        project: this.slug,
        view,
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
    });
  }

  /** New project (§3.1), a page of the settings view, as a tab. */
  openNewProject() {
    if (checking()) return;
    run("tab.new", {
      name: "New project",
      mod: SETTINGS_MOD,
      props: {
        page: "new-project",
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
    });
  }

  /** Opens the workflow editor (§3.1) as a tab. */
  openWorkflow() {
    if (this.slug === null || checking()) return;
    run("tab.new", {
      name: `Workflow · ${this.slug}`,
      mod: WORKFLOW_MOD,
      props: {
        project: this.slug,
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
    });
  }

  /** Opens the settings view (§3.1) on the project's page, as a tab. */
  openSettings() {
    if (this.slug === null || checking()) return;
    run("tab.new", {
      name: `Settings · ${this.slug}`,
      mod: SETTINGS_MOD,
      props: {
        project: this.slug,
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
    });
  }

  toggleColumn(id) {
    if (this.columnToggles.has(id)) this.columnToggles.delete(id);
    else this.columnToggles.add(id);
    this.cache = null;
  }

  /** The rows, rebuilt only when the board, the filter or a collapse changed. */
  model(board) {
    const key = [board, this.filterText, [...this.types].join(",")];
    const cache = this.cache;
    if (cache?.key.every((part, i) => part === key[i])) return cache.model;
    const model = buildRows(board, {
      collapsedLanes: this.collapsedLanes,
      columnToggles: this.columnToggles,
      filter: parseFilter(this.filterText, this.types),
    });
    this.cache = { key, model };
    return model;
  }

  /** A pointer event's position on the list's area, in written px; null without one. */
  pointOf(event) {
    const local = event.local_position;
    if (!local) return null;
    return toWritten({ x: local.x, y: local.y }, zoomOf(settings()));
  }

  /** The hit under a pointer event on the list's area. */
  hitAt(event, model, geo) {
    const point = this.pointOf(event);
    if (point === null) return null;
    return hitTest(model.rows, geo, point.x, point.y + this.list.offset().y);
  }

  /** The pull request or issue badge under a pointer event, with its card; or null. */
  linkAt(event, model, geo) {
    const point = this.pointOf(event);
    if (point === null) return null;
    return linkBadgeAt(model.rows, geo, point.x, point.y + this.list.offset().y);
  }

  // ── Dragging ───────────────────────────────────────────────────────────────

  /**
   * The button went down on the list's area: on a pull request or issue badge,
   * maybe a click on it; elsewhere on a card, maybe the start of a drag.
   */
  pressAt(event, model, geo) {
    this.suppressClick = false;
    this.linkPress = null;
    // One card at a time: a dropped one waits for the engine. A drag whose
    // release the view never saw (outside the window) is replaced.
    if (this.drag !== null && (this.drag.phase === "moving" || this.drag.phase === "returning")) {
      return;
    }
    const point = this.pointOf(event);
    if (point === null) return;
    // A late answer for the targets of the drag replaced here is ignored.
    if (this.drag !== null) this.dragToken++;
    const link = this.linkAt(event, model, geo);
    if (link !== null) {
      this.drag = null;
      this.linkPress = { key: link.key, kind: link.kind, at: point, moved: false };
      return;
    }
    this.drag = press(model.rows, geo, point, this.list.offset().y);
  }

  /** The pointer moved anywhere in the window while the button is down on a card. */
  dragTo(event, geo, listHeight, cx) {
    if (this.linkPress !== null) this.moveLinkPress(event);
    const drag = this.drag;
    if (drag === null || (drag.phase !== "pressed" && drag.phase !== "dragging")) return;
    const point = this.pointOf(event);
    if (point === null) return;
    const { drag: next, started } = movePointer(drag, point, geo, listHeight);
    this.drag = next;
    if (next.phase === "pressed") return;
    this.hovered = null;
    if (started) this.loadTargets(next.card.key, cx);
    cx.notify();
  }

  /** The pointer moved since the press on a badge. */
  moveLinkPress(event) {
    // Released outside the window: the view never saw it.
    if (event.pressed_button !== "left") {
      this.linkPress = null;
      return;
    }
    const point = this.pointOf(event);
    if (point === null || this.linkPress === null) return;
    const { x, y } = this.linkPress.at;
    if (Math.hypot(point.x - x, point.y - y) >= DRAG_THRESHOLD) this.linkPress.moved = true;
  }

  /**
   * The button was released anywhere in the window after a press on a
   * badge: opens its pull request or issue if that was a click on that badge.
   */
  releaseLink(event, model, geo, cx) {
    const pressed = this.linkPress;
    this.linkPress = null;
    // The release isn't also a click on the card.
    this.suppressClick = true;
    // The second click of a double-click doesn't open it again.
    if (pressed === null || pressed.moved || (event.click_count ?? 1) > 1) return;
    const link = this.linkAt(event, model, geo);
    if (link?.key === pressed.key && link.kind === pressed.kind) cx.open_url(link.url);
  }

  /** Asks the engine where the card may go; until it answers, no column is dimmed. */
  loadTargets(key, cx) {
    const token = ++this.dragToken;
    cx.spawn(async (cx) => {
      let targets = null;
      try {
        targets = await loadTargets(this.client, key);
      } catch {
        return; // Nothing dimmed; the engine still decides on the drop.
      }
      if (token !== this.dragToken || this.drag === null) return;
      this.drag = { ...this.drag, targets };
      cx.notify();
    });
  }

  /** The button was released anywhere in the window. */
  drop(event, geo, listHeight, model, cx) {
    if (this.linkPress !== null) {
      this.releaseLink(event, model, geo, cx);
      return;
    }
    let drag = this.drag;
    if (drag === null || (drag.phase !== "pressed" && drag.phase !== "dragging")) return;
    const point = this.pointOf(event);
    if (point !== null) drag = movePointer(drag, point, geo, listHeight).drag;
    const action = dropAction(drag);
    if (action.kind === "click") {
      this.drag = null;
      return;
    }
    this.suppressClick = true;
    if (action.kind === "cancel") {
      this.returnCard(drag, cx);
      return;
    }
    const token = ++this.dragToken;
    this.drag = dropped(drag);
    cx.notify();
    const key = drag.card.key;
    const from = model.columns.find((c) => c.id === drag.from)?.name ?? drag.from;
    cx.spawn(async (cx) => {
      const result = await requestMove(this.client, key, action.to);
      if (result.ok && result.warning !== undefined && !checking()) {
        notify({ title: `${key} moved`, body: result.warning, level: "warning" });
      }
      if (token !== this.dragToken) return;
      if (result.ok) {
        // The card moves when the board is read again, not before.
        await this.board.reload();
        if (token !== this.dragToken) return;
        this.drag = null;
        if (this.board.error !== null && !checking()) {
          notify({
            title: `${key} moved, but the board couldn't be read again`,
            body: this.board.error.message,
            level: "warning",
          });
        }
        cx.notify();
        return;
      }
      if (!checking()) {
        notify({ title: `${key} stays in ${from}`, body: result.message, level: "error" });
      }
      if (this.drag !== null) this.returnCard(this.drag, cx);
    });
  }

  /** The ghost springs back to the card, then the drag ends. */
  returnCard(drag, cx) {
    const token = ++this.dragToken;
    this.drag = springBack(drag);
    cx.notify();
    cx.timer.after(16, (cx) => {
      if (token !== this.dragToken || this.drag === null) return;
      this.drag = homeward(this.drag, this.list.offset().y);
      cx.notify();
    });
    cx.timer.after(SPRING_MS + 40, (cx) => {
      if (token !== this.dragToken) return;
      this.drag = null;
      cx.notify();
    });
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  render() {
    const t = theme();
    this.loadCollapsed();
    nameRunSpaces(this.namer, this.projects.data);
    const other = this.schedules ?? this.chat;
    if (other !== null && !checking()) {
      if (other.slug !== null || this.chat?.finding()) return other.render(t);
      return div()
        .size_full()
        .bg(t.canvas)
        .text_color(t.foreground)
        .text_size(TEXT)
        .child(this.picker(t));
    }
    // `herdr-app check` goes through all three views.
    if (checking()) {
      return v_flex()
        .size_full()
        .child(this.boardView(t))
        .children([this.schedules?.render(t), this.chat?.render(t)]);
    }
    return this.boardView(t);
  }

  boardView(t) {
    const board = this.board.data;
    const model = board === undefined ? null : this.model(board);
    return v_flex()
      .id("board-view")
      .size_full()
      .bg(t.canvas)
      .text_color(t.foreground)
      .text_size(TEXT)
      .child(this.toolbar(t, model))
      .children(this.pauseBar(t))
      .child(this.statusLine(t, model))
      .child(
        div()
          .id("board-body")
          .flex_1()
          .min_h(0)
          .relative()
          .overflow_hidden()
          .on_size_change((size, cx) => {
            if (size.width === this.body.width && size.height === this.body.height) return;
            this.body = { width: size.width, height: size.height };
            cx.notify();
          })
          .child(
            this.slug === null
              ? this.picker(t)
              : model === null
                ? this.placeholder(t)
                : this.grid(t, model),
          ),
      );
  }

  /** Under the toolbar: that the project is paused, the question, or what came of it (§7.1). */
  pauseBar(t) {
    const note = this.slug === null ? null : this.pause.note(t, this.board.data?.paused);
    if (note === null) return [];
    return [div().flex_none().px(10).py(6).border_b(1).border_color(t.border).child(note)];
  }

  toolbar(t, model) {
    const status = this.client.state.status;
    return h_flex()
      .h(TOOLBAR_H)
      .flex_none()
      .px(10)
      .gap(10)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(this.switcher(t))
      .child(div().w(280).child(Input.new(this.filter)))
      .child(
        h_flex()
          .gap(4)
          .children(
            TYPES.map((type) => {
              const on = this.types.has(type);
              return div()
                .id(`type-${type}`)
                .px(8)
                .py(2)
                .rounded(10)
                .border(1)
                .border_color(on ? t.accent : t.border)
                .bg(on ? t.selected : t.chrome)
                .text_color(on ? t.foreground : t.muted)
                .text_size(SMALL)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  if (on) this.types.delete(type);
                  else this.types.add(type);
                  this.hovered = null;
                  cx.notify();
                })
                .child(type);
            }),
          ),
      )
      .child(div().flex_1())
      .when(this.slug !== null || checking(), (el) =>
        el.children([
          toolButton(t, "new-ticket", "New ticket", "Create a ticket in this project", () =>
            this.openNew({ new: true }),
          ),
          toolButton(
            t,
            "new-from-prompt",
            "New from prompt",
            "Have a planning agent draft tickets",
            () => this.openNew({ plan: true }),
          ),
          toolButton(t, "open-schedules", "Schedules", "Open the project's schedules", () =>
            this.openView("Schedules", "schedules"),
          ),
          toolButton(
            t,
            "open-chat",
            "Chat",
            "Talk about this project's tickets with an agent",
            () => this.openView("Chat", "chat"),
          ),
          toolButton(t, "open-workflow", "Workflow", "Open the project's workflow editor", () =>
            this.openWorkflow(),
          ),
          toolButton(t, "open-settings", "Settings", "Open the project's settings", () =>
            this.openSettings(),
          ),
          ...[this.board.data && this.pause.button(t, this.board.data.paused)].filter(Boolean),
        ]),
      )
      .when(model !== null, (el) =>
        el.child(
          div()
            .text_color(t.muted)
            .text_size(SMALL)
            .child(
              model.shown === model.total
                ? `${model.total} cards`
                : `${model.shown} of ${model.total} cards`,
            ),
        ),
      )
      .when(status !== "live", (el) =>
        el.child(
          h_flex()
            .gap(6)
            .items_center()
            .child(
              div()
                .size(8)
                .rounded(4)
                .bg(status === "starting" ? t.idle : t.blocked),
            )
            .child(
              div()
                .text_color(t.muted)
                .text_size(SMALL)
                .child(STATUS_TEXT[status] ?? status),
            ),
        ),
      );
  }

  switcher(t) {
    const projects = this.projects.data?.projects ?? [];
    const current = projects.find((p) => p.slug === this.slug);
    const label = current?.name ?? this.slug ?? "Project";
    return Popover.new("project-switcher")
      .open(this.switcherOpen)
      .on_open_change((open, cx) => {
        this.switcherOpen = open;
        cx.notify();
      })
      .trigger(
        h_flex()
          .id("project-trigger")
          .px(8)
          .py(4)
          .gap(6)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .child(div().font_semibold().child(label))
          .child(div().text_color(t.dim).child("▾")),
      )
      .content(
        v_flex()
          .id("project-list")
          .mt(4)
          .min_w(220)
          .max_h(360)
          .overflow_y_scrollbar()
          .p(4)
          .rounded(6)
          .bg(t.popover)
          .border(1)
          .border_color(t.border)
          .children(
            projects.length === 0
              ? [div().p(6).text_color(t.dim).child("No projects")]
              : projects.map((p) =>
                  h_flex()
                    .id(`project-${p.slug}`)
                    .px(8)
                    .py(5)
                    .gap(8)
                    .rounded(4)
                    .cursor_pointer()
                    .when(p.slug === this.slug, (el) => el.bg(t.selected))
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      this.switcherOpen = false;
                      this.switchTo(p.slug, cx);
                    })
                    .child(
                      div()
                        .flex_1()
                        .truncate()
                        .child(p.name ?? p.slug),
                    )
                    .child(div().text_color(t.dim).child(p.slug)),
                ),
          ),
      );
  }

  statusLine(t, model) {
    const dragText = model === null ? null : this.dragText(model);
    const text =
      dragText !== null
        ? dragText
        : model !== null && this.hovered !== null
          ? describeCard(model, this.hovered, new Date())
          : model !== null && model.rows.length === 0 && !isFilterEmpty(this.currentFilter())
            ? "No card matches the filter"
            : "Hover a card to see what it needs and what needs it; click it to open it; click a lane or column header to collapse it";
    return div()
      .h(STATUS_H)
      .flex_none()
      .px(12)
      .flex()
      .items_center()
      .text_size(SMALL)
      .text_color(this.hovered === null && dragText === null ? t.dim : t.foreground)
      .border_b(1)
      .border_color(t.border)
      .child(div().truncate().child(text));
  }

  /** What the status line says during a drag; null outside one. */
  dragText(model) {
    const drag = this.drag;
    if (drag === null || drag.phase === "pressed") return null;
    const name = (id) => model.columns.find((c) => c.id === id)?.name ?? id;
    const key = drag.card.key;
    if (drag.phase === "returning") return `${key} stays in ${name(drag.from)}`;
    if (drag.phase === "moving") return `Moving ${key} to ${name(drag.over ?? "")}…`;
    if (drag.over === null || drag.over === drag.from) {
      return `Drop ${key} on another column to move it`;
    }
    const state = targetState(drag, drag.over);
    if (state === "invalid") {
      return `${key} can't go to ${name(drag.over)}: ${targetReason(drag, drag.over)}`;
    }
    return `Drop to move ${key} to ${name(drag.over)}`;
  }

  currentFilter() {
    return parseFilter(this.filterText, this.types);
  }

  /** Without a project in props: the projects to pick from. */
  picker(t) {
    const projects = this.projects.data?.projects;
    if (projects === undefined) {
      const text = this.projects.error?.message ?? this.connectionText() ?? "Loading…";
      return div().size_full().flex().items_center().justify_center().text_color(t.dim).child(text);
    }
    return v_flex()
      .id("project-picker")
      .size_full()
      .items_center()
      .pt(40)
      .gap(8)
      .overflow_y_scrollbar()
      .child(
        div()
          .text_color(t.muted)
          .child(projects.length === 0 ? "No projects yet" : "Pick a project"),
      )
      .children(
        projects.map((p) =>
          h_flex()
            .id(`pick-${p.slug}`)
            .w(360)
            .px(12)
            .py(8)
            .gap(8)
            .rounded(6)
            .border(1)
            .border_color(t.border)
            .bg(t.surface)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.switchTo(p.slug, cx))
            .child(
              div()
                .flex_1()
                .truncate()
                .font_semibold()
                .child(p.name ?? p.slug),
            )
            .child(div().text_color(t.dim).child(p.slug)),
        ),
      )
      .child(
        toolButton(t, "new-project", "New project", "Add a repository to the board", () =>
          this.openNewProject(),
        ),
      );
  }

  /** Why the client isn't live, or null while it is (or is starting). */
  connectionText() {
    const state = this.client.state;
    if (state.status === "live" || state.status === "starting") return null;
    return state.error ?? STATUS_TEXT[state.status] ?? state.status;
  }

  placeholder(t) {
    const text = this.board.error?.message ?? this.connectionText() ?? "Loading…";
    return div()
      .size_full()
      .flex()
      .items_center()
      .justify_center()
      .text_color(this.board.error ? t.blocked : t.dim)
      .child(text);
  }

  grid(t, model) {
    const fit = layout(model.columns, model.rows.length, this.body, zoomOf(settings()));
    const { geo, listHeight } = fit;
    const lit = { ...highlight(model, this.hovered), link: this.hoveredLink };
    const rows = model.rows;
    const now = new Date();
    const list = v_virtual_list(
      "board-rows",
      rows.length,
      SIZES.row,
      (index) => rows[index]?.key ?? String(index),
      (range) => rows.slice(range.start, range.end).map((row) => this.row(t, row, geo, lit, now)),
    )
      .w(geo.width)
      .h(listHeight)
      .track_scroll(this.list);

    const area = div()
      .id("board-hit")
      .relative()
      .w(geo.width)
      .h(listHeight)
      .on_mouse_move((event, cx) => {
        if (this.drag !== null && this.drag.phase !== "pressed") return;
        const hit = this.hitAt(event, model, geo);
        const key = hit?.kind === "card" ? hit.card.key : null;
        const link = this.linkAt(event, model, geo)?.kind ?? null;
        if (key === this.hovered && link === this.hoveredLink) return;
        this.hovered = key;
        this.hoveredLink = link;
        cx.notify();
      })
      .on_hover((hovered, cx) => {
        if (hovered || this.hovered === null) return;
        if (this.drag !== null && this.drag.phase !== "pressed") return;
        this.hovered = null;
        cx.notify();
      })
      .on_scroll_wheel((event, cx) => {
        // The list has scrolled already. The sideways area around it would
        // also turn a vertical wheel into sideways movement: keep it from
        // seeing gestures that are mostly vertical.
        // Shift+wheel goes through: that is how a mouse scrolls sideways.
        const vertical = Math.abs(event.delta.y) > Math.abs(event.delta.x);
        if (vertical && !event.modifiers.shift) cx.stop_propagation();
        if (this.hovered === null) return;
        this.hovered = null;
        cx.notify();
      })
      .on_mouse_down("left", (event) => this.pressAt(event, model, geo))
      .on_window_mouse_move((event, cx) => this.dragTo(event, geo, listHeight, cx))
      .on_window_mouse_up("left", (event, cx) => this.drop(event, geo, listHeight, model, cx))
      .on_mouse_up("left", (event, cx) => {
        // The release of a press on a badge is the window handler's too, whichever comes first.
        if (this.linkPress !== null) return;
        // The release of a drag is the drop's; the window handler deals with it.
        if (this.suppressClick || (this.drag !== null && this.drag.phase !== "pressed")) {
          this.suppressClick = false;
          return;
        }
        const hit = this.hitAt(event, model, geo);
        if (hit === null) return;
        if (hit.kind === "card") {
          this.clickCard(hit.card, event.click_count ?? 1, cx);
          return;
        }
        if (hit.kind === "lane" || (hit.kind === "count" && hit.row.lane.collapsed)) {
          this.toggleLane(hit.row.lane.id);
        } else if (hit.kind === "count") {
          this.toggleColumn(hit.column.id);
        } else return;
        this.hovered = null;
        cx.notify();
      })
      .child(list)
      .when(this.drag !== null && this.drag.phase !== "pressed", (el) =>
        el.child(ghost(t, this.drag)),
      );

    return div()
      .size_full()
      .relative()
      .child(
        div()
          .id("board-x")
          .size_full()
          .overflow_x_scroll()
          .child(
            v_flex()
              .w(geo.width)
              .h(fit.height)
              .child(this.header(t, model, geo))
              .child(area),
          ),
      )
      .when(fit.scrollsDown, (el) =>
        el.child(
          div()
            .absolute()
            .top(SIZES.header)
            .left(0)
            .right(0)
            .bottom(0)
            .child(Scrollbar.vertical("board-rows").mode("always").size_full()),
        ),
      )
      .when(fit.scrollsSideways, (el) =>
        el.child(
          div()
            .absolute()
            .left(0)
            .right(0)
            .bottom(0)
            .h(10)
            .child(Scrollbar.horizontal("board-x").mode("always").size_full()),
        ),
      );
  }

  header(t, model, geo) {
    return h_flex()
      .h(SIZES.header)
      .flex_none()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .text_size(SMALL)
      .text_color(t.muted)
      .child(
        div()
          .w(SIZES.lane)
          .flex_none()
          .px(10)
          .flex()
          .items_center()
          .border_r(1)
          .border_color(t.border)
          .child(`${model.lanes.length} lanes`),
      )
      .children(
        geo.columns.map(({ column, width }) => {
          const count = model.lanes.reduce(
            (n, lane) => n + (lane.cells[column.id]?.length ?? 0),
            0,
          );
          const target = targetState(this.drag, column.id);
          return h_flex()
            .id(`column-${column.id}`)
            .w(width)
            .h_full()
            .flex_none()
            .px(8)
            .gap(6)
            .items_center()
            .border_r(1)
            .border_color(t.border)
            .when(target === "invalid", (el) => el.opacity(DIMMED))
            .when(target === "allowed" && this.drag?.over === column.id, (el) => el.bg(t.selected))
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip(
              column.collapsed
                ? `${column.name}: click to open`
                : `${column.name}: click to collapse`,
            )
            .on_click((_e, cx) => {
              this.toggleColumn(column.id);
              cx.notify();
            })
            .when(!column.collapsed, (el) =>
              el.child(
                div()
                  .flex_1()
                  .truncate()
                  .font_semibold()
                  .text_color(t.foreground)
                  .child(column.name),
              ),
            )
            .child(
              div()
                .text_color(t.dim)
                .child(column.collapsed ? `▸ ${count}` : String(count)),
            );
        }),
      );
  }

  /** One row of the list; no handlers here (virtual list rows can't have them). */
  row(t, row, geo, lit, now) {
    return h_flex()
      .h(SIZES.row)
      .w(geo.width)
      .when(row.line === 0, (el) => el.border_t(1).border_color(t.border))
      .child(this.laneCell(t, row))
      .children(
        row.cells.map((cell, index) => {
          const box = geo.columns[index];
          const width = box?.width ?? SIZES.column;
          const target = box === undefined ? "none" : targetState(this.drag, box.column.id);
          const base = div()
            .w(width)
            .h_full()
            .flex_none()
            .border_r(1)
            .border_color(t.border)
            .when(target === "invalid", (el) => el.opacity(DIMMED))
            .when(target === "allowed" && this.drag?.over === box?.column.id, (el) =>
              el.bg(t.selected),
            );
          if (cell === null) return base;
          if (cell.kind === "count") {
            return base
              .flex()
              .items_center()
              .justify_center()
              .text_size(SMALL)
              .text_color(cell.count === 0 ? t.dim : t.muted)
              .child(cell.count === 0 ? "·" : String(cell.count));
          }
          const lifted =
            this.drag !== null &&
            this.drag.phase !== "pressed" &&
            this.drag.card.key === cell.card.key;
          return base.p(SIZES.gap).child(card(t, cell.card, box, lit, now, lifted));
        }),
      );
  }

  laneCell(t, row) {
    const lane = row.lane;
    const cell = h_flex()
      .w(SIZES.lane)
      .h_full()
      .flex_none()
      .px(10)
      .gap(6)
      .items_center()
      .bg(t.surface)
      .border_r(1)
      .border_color(t.border);
    const name = lane.lane.parent === null ? "No parent" : (lane.lane.title ?? "");
    if (row.line === 0) {
      return cell
        .child(
          div()
            .w(10)
            .text_color(t.dim)
            .child(lane.collapsed ? "▸" : "▾"),
        )
        .when(lane.lane.parent !== null, (el) =>
          el.child(
            div()
              .flex_none()
              .font_semibold()
              .child(lane.lane.parent ?? ""),
          ),
        )
        .child(
          div()
            .flex_1()
            .truncate()
            .text_color(lane.id === NO_PARENT ? t.muted : t.foreground)
            .child(name),
        )
        .when(lane.collapsed, (el) =>
          el.child(
            div().text_color(t.dim).text_size(SMALL).child(progressText(lane.lane.progress)),
          ),
        );
    }
    if (row.line === 1) {
      return cell
        .pl(26)
        .child(progressBar(t, progressFill(lane.lane.progress)))
        .child(div().text_color(t.muted).text_size(SMALL).child(progressText(lane.lane.progress)));
    }
    return cell;
  }
}

/**
 * A card: glyph, key, title, badges; dimmed when blocked, lit when related to
 * the hovered one, faded while it is dragged (`lifted`). `box`: its column.
 */
function card(t, c, box, lit, now, lifted = false) {
  const links = box === undefined ? [] : linkBadges(c, box);
  const hovered = lit.hovered === c.key;
  const dependency = lit.dependencies.has(c.key);
  const dependent = lit.dependents.has(c.key);
  const border = hovered || dependency ? t.accent : dependent ? t.working : t.border;
  const glyph = glyphElement(t, c.state);
  // The badges keep their place at the card's right end: what is before it gives way.
  const content = h_flex()
    .flex_1()
    .min_w(0)
    .h_full()
    .gap(6)
    .items_center()
    .overflow_hidden()
    .child(c.state === "working" ? glyph.frames(WORKING_FRAMES, 300) : glyph)
    .child(div().flex_none().text_color(t.muted).text_size(SMALL).child(c.key))
    .child(div().flex_1().truncate().child(c.title))
    .children(
      badges(c, now).map((b) =>
        div()
          .flex_none()
          .text_size(BADGE_TEXT)
          .text_color(t[b.colour] ?? t.muted)
          .child(b.text),
      ),
    );
  return h_flex()
    .size_full()
    .px(SIZES.cardPadding)
    .gap(SIZES.badgeGap)
    .items_center()
    .rounded(4)
    .bg(hovered ? t.hover : dependency || dependent ? t.selected : t.background)
    .border(1)
    .border_color(border)
    .when(c.dimmed && !hovered && !lifted, (el) => el.opacity(0.5))
    .when(lifted, (el) => el.opacity(0.3).border_dashed())
    .child(content)
    .children(
      links.map((link) => linkBadgeElement(t, link, !lifted && hovered && lit.link === link.kind)),
    );
}

function glyphElement(t, state) {
  const glyph = cardGlyph(state);
  return div()
    .flex_none()
    .w(14)
    .text_color(t[glyph.colour] ?? t.muted)
    .child(glyph.text);
}

/**
 * A card's pull request or issue badge (§3.1 Level 2). It has no handlers, as
 * it is in a row of a virtual list: `linkBadgeAt` finds it under the pointer,
 * so it must be drawn where that expects it, `link.width` wide.
 */
function linkBadgeElement(t, link, hovered) {
  return h_flex()
    .flex_none()
    .w(link.width)
    .h(SIZES.prBadge)
    .px(SIZES.prBadgePadding)
    .items_center()
    .justify_center()
    .rounded(3)
    .border(SIZES.line)
    .border_color(hovered ? t.accent : t.border)
    .when(hovered, (el) => el.bg(t.selected))
    .cursor_pointer()
    .text_size(BADGE_TEXT)
    .text_color(t[link.colour] ?? t.muted)
    .child(div().min_w(0).truncate().child(link.text));
}

/**
 * The dragged card, following the pointer. While the engine answers it waits
 * over the target; when the move is refused it springs back (a native
 * transition of `left` and `top`).
 *
 * @param {Drag} drag
 */
function ghost(t, drag) {
  const c = drag.card;
  const settled = drag.phase === "moving" || drag.phase === "returning";
  return h_flex()
    .id("drag-ghost")
    .absolute()
    .left(drag.ghost.x)
    .top(drag.ghost.y)
    .w(drag.size.width)
    .h(drag.size.height)
    .px(6)
    .gap(6)
    .items_center()
    .rounded(4)
    .bg(t.raised)
    .border(1)
    .border_color(t.accent)
    .shadow_md()
    .opacity(drag.phase === "moving" ? 0.7 : 0.95)
    .when(settled, (el) =>
      el
        .transition("left", { duration: SPRING_MS, easing: "ease-out" })
        .transition("top", { duration: SPRING_MS, easing: "ease-out" }),
    )
    .child(glyphElement(t, c.state))
    .child(div().flex_none().text_color(t.muted).text_size(SMALL).child(c.key))
    .child(div().flex_1().truncate().child(c.title));
}

/** A button of the toolbar. */
function toolButton(t, id, label, tooltip, onClick) {
  return div()
    .id(id)
    .flex_none()
    .px(8)
    .py(2)
    .rounded(4)
    .border(1)
    .border_color(t.border)
    .text_size(SMALL)
    .text_color(t.muted)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .tooltip(tooltip)
    .on_click(() => onClick())
    .child(label);
}

function progressBar(t, fill) {
  const width = 70;
  return div()
    .w(width)
    .h(6)
    .flex_none()
    .rounded(3)
    .bg(t.raised)
    .border(1)
    .border_color(t.border)
    .child(
      div()
        .h_full()
        .w(Math.round(width * fill))
        .rounded(3)
        .bg(t.done),
    );
}
