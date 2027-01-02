/**
 * board-inbox (spec §3.1 Level 1, §3.2): everything that waits on the
 * person, across projects, one line per item in the engine's ranking (§11).
 *
 * - Click a line (or Enter) to open its ticket in the ticket dialog
 *   (`board-ticket`) on the tab the item is about, or a `draft` item in
 *   the draft view (§9.1, also `board-ticket`); a dismissible line (`auto_done`, `schedule_skipped`, `state_removed`) has
 *   a × (or Delete) that dismisses it. With an engine that has no dismiss
 *   endpoint yet, the buttons are hidden and the view says why.
 * - An `agent_blocked` line, and an `agent_stopped` one whose agent rests,
 *   has "Go to agent" (or `g`): the agent's
 *   terminal, natively or attached through the engine (§7.10).
 * - The selected `agent_stopped` or `agent_blocked` line offers the run
 *   actions (§7.8) under it: Restart (`r`), Take over (`t`) and Cancel run
 *   (`c`), as `inboxRunActions` says. Take over and Cancel run ask first,
 *   in the same place (Enter or Esc keeps the run), and so does a Restart
 *   that approves permission sets again. The engine's refusals are shown
 *   with their reason.
 * - The selected `elevation` line (§7.12) shows the sets its ticket asks
 *   for under it, with what each adds, who asked and why, and Approve
 *   (`a`) and Refuse (`x`), which both ask first.
 * - The selected `sync_conflict` line (§14.5) shows under it each waiting
 *   field with both values, the body as a diff, and Keep board's and Take
 *   GitHub's; a `triage` line whose ticket waits for the person's Accept
 *   (§14.7) offers it (`a`). A `sync_failed` line opens the project's settings on
 *   its issue sync (`board-settings`), as a tab.
 * - The selected `accounts_exhausted` line shows under it the earliest reset
 *   and what waits (§7.11): each ticket opens on a click, and a planning
 *   run, which has no ticket, offers Cancel run (it asks first). A chat
 *   opens on a click too, and offers End chat (it asks first).
 * - An item about a chat run (§9.3) opens the chat, in the board mod.
 * - New items of the kinds in §3.2 are posted as toasts whose action opens
 *   the ticket as a tab (D54; `followInboxToasts`, which the pulse drawer
 *   runs too, so toasts don't need an open inbox); an item without a
 *   ticket opens the inbox as a tab named "Inbox", and an Inbox tab opened
 *   again shows the one already open instead.
 *
 * Props, all optional:
 * - `project`: show only that project's items (the pulse's `⚑` opens this).
 * - `client_toml`: read another `client.toml`.
 *
 * As a sidebar block, a popup (`mod.open`, palette "Board: inbox") or a tab.
 */

import { h_flex, v_flex } from "gpui-base";
import { div, View } from "gpui-kit";
import {
  agents,
  checking,
  closeOverlay,
  nextCommand,
  openOverlay,
  panes,
  props,
  run,
  spaces,
  terminals,
  theme,
} from "herdr";
import {
  accountWaits,
  age,
  agentRouteWithoutTicket,
  canGoToAgent,
  dismissOutcome,
  dismissPath,
  duplicateTicketTab,
  elevationForKey,
  elevationKey,
  GLYPHS,
  inboxPath,
  isDismissible,
  keptSelection,
  openChatCommand,
  openProps,
  pendingQuestion,
  RUN_ACTION_KEYS,
  runActionForKey,
  runActionKey,
  syncSettingsCommand,
  tone,
  updateDetails,
  waitingChat,
  why,
} from "./inbox.js";
import { findRun, goToAgent, runsPath } from "./lib/board-agent.js";
import {
  createBoardClient,
  followInboxToasts,
  startBoardClient,
  takeAgentRoute,
} from "./lib/board-io.js";
import { acceptRow, conflictRows } from "./lib/board-sync.js";
import { INBOX_MOD, INBOX_TAB, subject, TICKET_MOD } from "./lib/board-toasts.js";
import { CHAT_ACTION_LABELS, chatDone, chatFailed } from "./lib/chat-views.js";
import {
  askedBy,
  asksFirst,
  ELEVATION_ACTION_LABELS,
  elevationActions,
  elevationDone,
  elevationFailed,
  elevationPath,
  elevationQuestion,
  elevationSets,
  inboxRunActions,
  RUN_ACTION_LABELS,
  runActionDone,
  runActionFailed,
  runActionPath,
  runActionQuestion,
  setAdds,
} from "./lib/run-actions.js";
import {
  ACCEPT_LABEL,
  ACCEPT_NOTE,
  acceptDone,
  acceptFailed,
  acceptPath,
  conflictViews,
  DIFF_LEGEND,
  offersAccept,
  resolveDone,
  resolveFailed,
  resolvePath,
  TAKE_LABELS,
} from "./lib/view-actions.js";

/** @typedef {import("./inbox.js").InboxEntry} InboxEntry */
/** @typedef {import("./lib/run-actions.js").RunAction} RunAction */
/** @typedef {import("./lib/run-actions.js").ElevationAction} ElevationAction */
/** @typedef {import("./lib/run-actions.js").RequestedSet} RequestedSet */

/** How long a new Inbox tab waits for the app to show it before looking for a duplicate (ms). */
const REUSE_DELAY_MS = 150;

const STATUS_TEXT = {
  starting: "Connecting…",
  live: "Live",
  offline: "Engine unreachable",
  unauthorized: "Token refused",
  unconfigured: "Not set up",
  stopped: "Stopped",
};

/** What `herdr-app check` draws besides: fields that wait (§14.5), and a ticket that waits for Accept. */
const CHECK_CONFLICT = {
  id: "sync_conflict:check:CHECK-1",
  kind: "sync_conflict",
  project: "check",
  ticket: "CHECK-1",
  title: "Check",
  since: "2026-12-01T08:00:00Z",
  rank: 2,
  conflicts: [
    { field: "priority", board: 1, github: 2 },
    { field: "body", board: "Check\n", github: "Checked\n" },
  ],
};

const CHECK_ACCEPT = {
  id: "triage:check:CHECK-2",
  kind: "triage",
  project: "check",
  ticket: "CHECK-2",
  title: "Check",
  since: "2026-12-01T08:00:00Z",
  rank: 3,
  awaits_acceptance: true,
  paused: true,
};

/** What `herdr-app check` draws: the pool's item with a ticket and a planning run (§7.11). */
const CHECK_ITEM = {
  id: "accounts_exhausted",
  kind: "accounts_exhausted",
  project: null,
  ticket: null,
  title: null,
  reason: "2 runs wait",
  since: "2026-12-01T08:00:00Z",
  rank: 1,
  until: "2999-01-01T00:00:00Z",
  waiting: [
    { ticket: "CHECK-1", title: "Check", run_kind: "implement", run: null, handoff: false },
    { ticket: null, title: null, run_kind: "plan", run: "r_check", handoff: true },
    {
      ticket: null,
      title: "Check",
      run_kind: "chat",
      run: "r_chat",
      chat: "c_000000000001",
      handoff: true,
    },
  ].map((wait) => ({
    project: "check",
    until: "2999-01-01T00:00:00Z",
    since: "2026-12-01T08:00:00Z",
    ...wait,
  })),
};

export default class BoardInbox extends View {
  init(_props, cx) {
    const p = props() ?? {};
    /** @type {string | null} */
    this.project = typeof p.project === "string" ? p.project : null;
    /** @type {string | null} */
    this.overlay = typeof p.overlay === "string" ? p.overlay : null;
    /** @type {string | null} */
    this.configPath = typeof p.client_toml === "string" ? p.client_toml : null;
    this.client = createBoardClient(
      this.configPath !== null ? { configPath: this.configPath } : {},
    );
    this.selected = 0;
    /** @type {string[]} The items drawn last, which `selected` counts. */
    this.drawn = [];
    /** @type {string | null} The item the selection fell on when the selected one went. */
    this.fellOn = null;
    /** @type {string | null} Why the last action failed, or a hint. */
    this.message = null;
    /** @type {string | null} What the last run action did. */
    this.done = null;
    /** @type {{ item: string; run: string; action: RunAction } | null} The run action that asks first. */
    this.confirming = null;
    /**
     * @type {{ item: string; action: ElevationAction; sets: string[] } | null} The sign-off
     * that asks, with the sets it asked about: one asked for since isn't approved unseen.
     */
    this.signing = null;
    /**
     * @type {{ item: string; run: string; question: import("./lib/chat-views.js").ChatQuestion } | null}
     * End chat's question about a chat that waits (§7.11), with the request it asks about.
     */
    this.ending = null;
    /** @type {string | null} The run whose action is under way, or the item being signed off. */
    this.acting = null;
    /** @type {string | null} Why dismissing isn't possible with this engine. */
    this.noDismiss = null;
    this.now = new Date();
    this.handle = cx.focus_handle();

    this.inbox = this.client.resource(inboxPath(this.project));
    const toasts = followInboxToasts(this.client);
    this.onUpdate = () => {
      // Another engine may answer after a reconnect: try dismissing again.
      if (this.client.state.status !== "live") this.noDismiss = null;
      toasts();
    };
    startBoardClient(this.client, cx, this.onUpdate);

    if (this.overlay !== null) this.handle.focus();
    if (checking()) {
      // There is no engine: items that open under their line, so the check draws them.
      this.inbox.data = { items: [CHECK_ITEM, CHECK_CONFLICT, CHECK_ACCEPT] };
      return;
    }
    if (this.overlay === null) this.reuseOpenTab(cx);
    // Ages move on.
    cx.timer.every(60_000, (cx) => {
      this.now = new Date();
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) === "focus") this.handle.focus();
        cx.notify();
      }
    });
  }

  async close() {
    await this.client.stop();
  }

  /**
   * A toast for an item without a ticket opens the inbox with `tab.new`,
   * every time it is clicked: when this view's new tab duplicates an Inbox
   * tab already open, show that one and close this one
   * (`duplicateTicketTab`). Once the app has settled the new tab, not on
   * every render. A filtered inbox is never a toast's tab.
   *
   * @param {any} cx
   */
  reuseOpenTab(cx) {
    if (this.project !== null) return;
    cx.timer.after(REUSE_DELAY_MS, () => {
      const duplicate = duplicateTicketTab(spaces(), panes(), INBOX_TAB, INBOX_MOD);
      if (duplicate === null) return;
      run("tab.select", { id: duplicate.keep });
      run("tab.close", { id: duplicate.close, confirmed: true });
    });
  }

  /** @returns {InboxEntry[]} */
  items() {
    return this.inbox?.data?.items ?? [];
  }

  /** @param {InboxEntry} item */
  open(item) {
    this.message = null;
    if (typeof item.chat === "string" && item.project !== null) {
      this.openChat(item.project, item.chat);
      return;
    }
    const opened = openProps(item);
    const settings = syncSettingsCommand(item, this.configPath);
    if (settings !== null) {
      if (this.overlay !== null) closeOverlay(this.overlay);
      run(settings.name, settings.args);
      return;
    }
    // An update item shows its details under its line (below) instead.
    if (opened === null && updateDetails(item) !== null) return;
    // So does the pool's item, with what waits (§7.11).
    if (opened === null && item.kind === "accounts_exhausted") return;
    if (opened === null) {
      this.message = `${subject(item)} opens with the board; there is no ticket to show.`;
      return;
    }
    this.openDialog(opened);
  }

  /**
   * The board mod's Chat on a chat (§3.1).
   *
   * @param {string} project
   * @param {string} chat
   */
  openChat(project, chat) {
    if (checking()) return;
    if (this.overlay !== null) closeOverlay(this.overlay);
    const command = openChatCommand(project, chat, this.configPath);
    run(command.name, command.args);
  }

  /** @param {{ ticket: string; tab: string } | { draft: string }} opened */
  openDialog(opened) {
    if (this.overlay !== null) closeOverlay(this.overlay);
    openOverlay({
      mod: TICKET_MOD,
      kind: "dialog",
      modal: true,
      width: 760,
      height: 0.85,
      props: {
        ...opened,
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
    });
  }

  /**
   * "Go to agent" (§7.10): looks up the item's run for its terminal, then
   * focuses it natively or attaches through the engine.
   *
   * @param {InboxEntry} item
   * @param {any} cx
   */
  goToAgent(item, cx) {
    const { run: id, ticket } = item;
    if (!canGoToAgent(item) || typeof id !== "string") return;
    this.message = null;
    if (ticket === null) {
      const route = agentRouteWithoutTicket(id, { terminals: terminals(), agents: agents() });
      if (route.kind !== "none" && this.overlay !== null) closeOverlay(this.overlay);
      this.message = takeAgentRoute(route);
      cx.notify();
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const found = findRun(await this.client.get(runsPath(ticket)), id);
        if (found === undefined) {
          this.message = `${subject(item)}: its run is gone.`;
        } else {
          const route = goToAgent(found, { terminals: terminals(), agents: agents() });
          if (route.kind !== "none" && this.overlay !== null) closeOverlay(this.overlay);
          this.message = takeAgentRoute(route);
        }
      } catch (error) {
        this.message = `Couldn't find ${subject(item)}'s run: ${error?.message ?? error}`;
      }
      cx.notify();
    });
  }

  /**
   * @param {InboxEntry} item
   * @param {any} cx
   */
  dismiss(item, cx) {
    if (this.noDismiss !== null || !isDismissible(item.kind)) return;
    this.message = null;
    cx.spawn(async (cx) => {
      try {
        await this.client.request("POST", dismissPath(item.id));
      } catch (error) {
        const outcome = dismissOutcome(error);
        if (outcome === "unsupported") {
          this.noDismiss = "This engine can't dismiss items yet; update it to dismiss.";
        } else if (outcome === "failed") {
          this.message = `Couldn't dismiss ${subject(item)}: ${error?.message ?? error}`;
        }
        // "gone": it was resolved meanwhile; the reload drops it.
      }
      await this.inbox?.reload();
      this.onUpdate?.();
      cx.notify();
    });
  }

  /**
   * A run action (§7.8) on an item's run. Take over, Cancel run and a
   * Restart that approves permission sets again ask first (`confirmed`
   * answers the question).
   *
   * @param {InboxEntry} item
   * @param {RunAction} action
   * @param {any} cx
   * @param {boolean} [confirmed]
   */
  act(item, action, cx, confirmed = false) {
    const run = item.run;
    if (typeof run !== "string" || !inboxRunActions(item).includes(action)) return;
    this.actOn(
      { item: item.id, run, subject: subject(item), sets: item.restart_sets },
      action,
      cx,
      confirmed,
    );
  }

  /**
   * @param {{ item: string; run: string; subject: string; sets?: readonly string[] }} target The run, the
   *   item it is shown under, and the permission sets a restart approves again (§7.12).
   * @param {RunAction} action
   * @param {any} cx
   * @param {boolean} confirmed
   */
  actOn(target, action, cx, confirmed) {
    const { item, run, subject: who } = target;
    if (this.acting !== null) return;
    if (asksFirst(action, target.sets) && !confirmed) {
      this.ending = null;
      this.confirming = { item, run, action };
      cx.notify();
      return;
    }
    this.confirming = null;
    this.acting = run;
    this.message = null;
    this.done = null;
    cx.spawn(async (cx) => {
      try {
        const said = runActionDone(
          action,
          who,
          await this.client.request("POST", runActionPath(run, action)),
        );
        if (said.error) this.message = said.text;
        else this.done = said.text;
      } catch (error) {
        this.message = runActionFailed(action, who, error).text;
      }
      this.acting = null;
      await this.inbox?.reload();
      this.onUpdate?.();
      cx.notify();
    });
  }

  /**
   * End chat on a chat that waits for an account, once confirmed: what the
   * question asked about.
   *
   * @param {any} cx
   */
  endChat(cx) {
    const ending = this.ending;
    const request = ending?.question.requests[0];
    if (ending === null || request === undefined || this.acting !== null) return;
    this.ending = null;
    this.acting = ending.run;
    this.message = null;
    this.done = null;
    cx.spawn(async (cx) => {
      try {
        await this.client.request(request.method, request.path, request.body);
        this.done = chatDone(request)?.text ?? null;
      } catch (error) {
        this.message = chatFailed(request, error, new Date()).text;
      }
      this.acting = null;
      await this.inbox?.reload();
      this.onUpdate?.();
      cx.notify();
    });
  }

  /**
   * Asks before approving or refusing an item's sets (§7.12).
   *
   * @param {InboxEntry} item
   * @param {ElevationAction} action
   */
  askSignOff(item, action) {
    if (item.elevation === undefined || this.acting !== null) return;
    this.signing = { item: item.id, action, sets: elevationSets(item.elevation, action) };
  }

  /**
   * Approves or refuses the sets the question was about.
   *
   * @param {InboxEntry} item
   * @param {ElevationAction} action
   * @param {string[]} sets
   * @param {any} cx
   */
  signOff(item, action, sets, cx) {
    this.signing = null;
    if (item.ticket === null || this.acting !== null) return;
    const key = item.ticket;
    this.acting = item.id;
    this.message = null;
    this.done = null;
    cx.spawn(async (cx) => {
      try {
        await this.client.request("POST", elevationPath(key, action), { sets });
        this.done = elevationDone(action, key, sets).text;
      } catch (error) {
        this.message = elevationFailed(action, key, error).text;
      }
      this.acting = null;
      await this.inbox?.reload();
      this.onUpdate?.();
      cx.notify();
    });
  }

  /**
   * Settles a waiting field (§14.5), or accepts a ticket (§14.7), and says
   * how it went.
   *
   * @param {InboxEntry} item
   * @param {{ path: string; body?: unknown }} what
   * @param {any} cx
   * @param {{ text: string; error: boolean }} done
   * @param {(error: unknown) => { text: string; error: boolean }} failed
   */
  settle(item, what, cx, done, failed) {
    if (this.acting !== null) return;
    this.acting = item.id;
    this.message = null;
    this.done = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.client.request("POST", what.path, what.body);
        this.done = done.text;
      } catch (error) {
        this.message = failed(error).text;
      }
      this.acting = null;
      await this.inbox?.reload();
      this.onUpdate?.();
      cx.notify();
    });
  }

  /** Keeps the selection on its item when the items change. @param {InboxEntry[]} items */
  keepSelection(items) {
    const kept = keptSelection(this.selected, this.drawn, items);
    this.selected = kept.selected;
    this.drawn = items.map((item) => item.id);
    const id = this.drawn[kept.selected] ?? null;
    if (kept.fell) this.fellOn = id;
    else if (this.fellOn !== id) this.fellOn = null;
  }

  render() {
    const t = theme();
    const items = this.items();
    this.keepSelection(items);
    this.confirming = pendingQuestion(this.confirming, items, this.selected);
    this.signing = pendingQuestion(this.signing, items, this.selected);
    this.ending = pendingQuestion(this.ending, items, this.selected);
    const loaded = this.inbox?.data !== undefined;
    // `herdr-app check` draws what stands under every line.
    const open = (/** @type {number} */ i) => i === this.selected || checking();
    return v_flex()
      .id("board-inbox")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(this.overlay !== null ? t.popover : t.surface)
      .text_color(t.foreground)
      .text_size(13)
      .p(10)
      .gap(6)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (this.confirming !== null || this.signing !== null || this.ending !== null) {
          // Enter and Esc keep things as they are; they don't close the popup.
          if (k !== "escape" && k !== "enter") return;
          this.confirming = null;
          this.signing = null;
          this.ending = null;
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (k === "escape" && this.overlay !== null) return closeOverlay(this.overlay);
        if (k === "down" || k === "j")
          this.selected = Math.min(this.selected + 1, items.length - 1);
        else if (k === "up" || k === "k") this.selected = Math.max(this.selected - 1, 0);
        else if (k === "enter") {
          const item = items[this.selected];
          if (item) this.open(item);
        } else if (k === "g") {
          const item = items[this.selected];
          if (item) this.goToAgent(item, cx);
        } else if (elevationForKey(items[this.selected] ?? {}, k) !== null) {
          const item = /** @type {InboxEntry} */ (items[this.selected]);
          this.askSignOff(item, /** @type {ElevationAction} */ (elevationForKey(item, k)));
        } else if (k === "a" && offersAccept(items[this.selected] ?? {})) {
          this.acceptSelected(/** @type {InboxEntry} */ (items[this.selected]), cx);
        } else if (k === "delete" || k === "backspace" || k === "x") {
          const item = items[this.selected];
          if (item) this.dismiss(item, cx);
        } else if (RUN_ACTION_KEYS[k] !== undefined) {
          const item = items[this.selected];
          const action = item ? runActionForKey(item, k) : null;
          if (!item || action === null) return;
          this.act(item, action, cx);
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(this.header(t, items.length, loaded))
      .child(
        !loaded
          ? this.placeholder(t, this.inbox?.error?.message)
          : items.length === 0
            ? div()
                .flex_1()
                .p(10)
                .text_color(t.muted)
                .child(
                  this.project === null
                    ? "Nothing waits on you."
                    : `Nothing in ${this.project} waits on you.`,
                )
            : v_flex()
                .id("inbox-list")
                .flex_1()
                .min_h(0)
                .overflow_y_scrollbar()
                .gap(1)
                .children(
                  items.flatMap((item, i) => [
                    this.line(t, item, i),
                    ...(open(i) && inboxRunActions(item).length > 0
                      ? [this.runActions(t, item)]
                      : []),
                    ...(open(i) && item.kind === "sync_conflict" ? [this.conflicts(t, item)] : []),
                    ...(open(i) && offersAccept(item) ? [this.accept(t, item)] : []),
                    ...(open(i) && item.elevation !== undefined
                      ? [this.elevation(t, item, item.elevation)]
                      : []),
                    ...(open(i) && updateDetails(item) !== null ? [this.details(t, item)] : []),
                    ...(open(i) && item.kind === "accounts_exhausted"
                      ? [this.waiting(t, item)]
                      : []),
                  ]),
                ),
      )
      .when(this.noDismiss !== null, (el) =>
        el.child(
          div()
            .px(6)
            .text_size(12)
            .text_color(t.muted)
            .child(this.noDismiss ?? ""),
        ),
      )
      .when(this.done !== null, (el) =>
        el.child(
          div()
            .px(6)
            .text_size(12)
            .text_color(t.muted)
            .child(this.done ?? ""),
        ),
      )
      .when(this.message !== null, (el) =>
        el.child(
          div()
            .px(6)
            .text_size(12)
            .text_color(t.blocked)
            .child(this.message ?? ""),
        ),
      );
  }

  header(t, count, loaded) {
    const state = this.client.state;
    return h_flex()
      .flex_none()
      .gap(8)
      .px(6)
      .items_center()
      .child(div().text_size(15).font_semibold().child("Inbox"))
      .when(loaded, (el) => el.child(div().text_color(t.dim).child(String(count))))
      .when(this.project !== null, (el) =>
        el.child(
          div()
            .px(6)
            .rounded(4)
            .bg(t.raised)
            .text_size(12)
            .text_color(t.muted)
            .child(this.project ?? ""),
        ),
      )
      .child(div().flex_1())
      .when(state.status !== "live", (el) =>
        el.child(
          h_flex()
            .gap(6)
            .items_center()
            .child(
              div()
                .w(7)
                .h(7)
                .rounded(4)
                .bg(state.status === "starting" ? t.idle : t.blocked),
            )
            .child(
              div()
                .text_size(12)
                .text_color(t.muted)
                .child(STATUS_TEXT[state.status] ?? state.status),
            ),
        ),
      )
      .when(this.overlay !== null, (el) => el.child(this.escButton(t)));
  }

  /**
   * @param {any} t
   * @param {InboxEntry} item
   * @param {number} i
   */
  line(t, item, i) {
    const colour = { blocked: t.blocked, needs: t.done, info: t.muted }[tone(item.kind)];
    const openable =
      openProps(item) !== null || item.kind === "sync_failed" || typeof item.chat === "string";
    const dismissible = isDismissible(item.kind) && this.noDismiss === null;
    return h_flex()
      .id(`item-${item.id}`)
      .flex_none()
      .h(28)
      .px(6)
      .gap(8)
      .items_center()
      .rounded(5)
      .when(i === this.selected, (el) => el.bg(t.hover))
      .hover((s) => s.bg(t.hover))
      .cursor_pointer()
      .on_click((_e, cx) => {
        this.selected = i;
        this.open(item);
        cx.notify();
      })
      .child(
        div()
          .w(18)
          .flex_none()
          .text_color(colour)
          .child(GLYPHS[item.kind] ?? "•"),
      )
      .child(
        div()
          .flex_none()
          .font_semibold()
          .text_color(openable ? t.foreground : t.muted)
          .child(subject(item)),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .child(item.title ?? ""),
      )
      .child(
        div()
          .flex_shrink_0()
          .max_w(240)
          .truncate()
          .text_size(12)
          .text_color(t.muted)
          .child(why(item, this.now)),
      )
      .when(item.paused === true, (el) =>
        el.child(div().flex_none().text_size(12).text_color(t.muted).child("⏸ paused")),
      )
      .child(
        div()
          .w(28)
          .flex_none()
          .text_right()
          .text_size(12)
          .text_color(t.dim)
          .child(age(item.since, this.now)),
      )
      .when(canGoToAgent(item), (el) =>
        el.child(
          div()
            .id(`agent-${item.id}`)
            .flex_none()
            .px(6)
            .rounded(4)
            .text_size(12)
            .text_color(t.muted)
            .bg(t.raised)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.selected = i;
              this.goToAgent(item, cx);
            })
            .child("Go to agent"),
        ),
      )
      .child(
        dismissible
          ? div()
              .id(`dismiss-${item.id}`)
              .w(18)
              .flex_none()
              .rounded(4)
              .text_center()
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.raised).text_color(t.foreground))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.dismiss(item, cx);
              })
              .child("×")
          : div().w(18).flex_none(),
      );
  }

  /**
   * An update item's details under the selected line (§3.1).
   *
   * @param {any} t
   * @param {InboxEntry} item
   */
  details(t, item) {
    return div()
      .id(`details-${item.id}`)
      .flex_none()
      .pl(32)
      .pr(6)
      .pb(4)
      .text_size(12)
      .text_color(t.muted)
      .child(updateDetails(item) ?? "");
  }

  /** What stands under the selected line. @param {string} id */
  under(id) {
    return v_flex().id(id).flex_none().pl(32).pr(6).pb(6).gap(4);
  }

  /**
   * The fields a `sync_conflict` item waits with (§14.5).
   *
   * @param {any} t
   * @param {InboxEntry} item
   */
  conflicts(t, item) {
    const key = item.ticket ?? "";
    return this.under(`conflicts-${item.id}`).children(
      conflictRows(t, conflictViews(item.conflicts), {
        labels: TAKE_LABELS,
        legend: DIFF_LEGEND,
        busy: this.acting !== null,
        resolve: (field, take, cx) =>
          this.settle(
            item,
            { path: resolvePath(key), body: { field, take } },
            cx,
            resolveDone(key, field, take),
            (error) => resolveFailed(key, field, error),
          ),
      }),
    );
  }

  /**
   * Accept on the `triage` item of an outsider's issue (§14.7).
   *
   * @param {any} t
   * @param {InboxEntry} item
   */
  accept(t, item) {
    return this.under(`accept-${item.id}`).child(
      acceptRow(t, {
        label: `${ACCEPT_LABEL} (a)`,
        note: ACCEPT_NOTE,
        busy: this.acting !== null,
        accept: (cx) => this.acceptTicket(item, cx),
      }),
    );
  }

  /**
   * Accept by its key. Accept doesn't ask first, so on a line the person
   * didn't pick, because theirs just went, the key only says whose it is.
   *
   * @param {InboxEntry} item
   * @param {any} cx
   */
  acceptSelected(item, cx) {
    if (this.fellOn !== item.id) return this.acceptTicket(item, cx);
    this.fellOn = null;
    this.message = `The line selected before is gone: press a again to accept ${item.ticket}`;
    cx.notify();
  }

  /** @param {InboxEntry} item @param {any} cx */
  acceptTicket(item, cx) {
    const key = item.ticket ?? "";
    this.settle(item, { path: acceptPath(key) }, cx, acceptDone(key), (error) =>
      acceptFailed(key, error),
    );
  }

  /**
   * What the pool's item lists under the selected line (§3.1, §7.11).
   *
   * @param {any} t
   * @param {InboxEntry} item
   */
  waiting(t, item) {
    const waits = accountWaits(item, this.now);
    return v_flex()
      .id(`waiting-${item.id}`)
      .flex_none()
      .pl(32)
      .pr(6)
      .pb(4)
      .gap(2)
      .text_size(12)
      .child(
        div()
          .text_color(t.muted)
          .child(waits?.reset ?? ""),
      )
      .children((waits?.lines ?? []).map((line) => this.waitLine(t, item, line)));
  }

  /**
   * @param {any} t
   * @param {InboxEntry} item
   * @param {import("./lib/account-views.js").WaitLine} line
   */
  waitLine(t, item, line) {
    const { ticket, cancel } = line;
    const target =
      cancel === null
        ? null
        : { item: item.id, run: cancel, subject: line.subject, hasTicket: ticket !== null };
    if (target !== null && this.confirming?.run === cancel) {
      return this.question(t, h_flex().gap(6).items_center(), target, this.confirming.action);
    }
    const chat = waitingChat(item, line.chat);
    if (chat !== null && this.ending?.question.about.chat === chat.chat) {
      return this.endQuestion(t, this.ending.question);
    }
    const open =
      ticket !== null
        ? () => this.openDialog({ ticket, tab: line.tab })
        : chat !== null
          ? () => this.openChat(chat.project, chat.chat)
          : null;
    return h_flex()
      .id(`wait-${line.id}`)
      .gap(8)
      .px(4)
      .py(2)
      .rounded(4)
      .items_center()
      .when(open !== null, (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            open?.();
          }),
      )
      .child(div().flex_none().font_semibold().child(line.subject))
      .child(div().flex_1().min_w(0).truncate().child(line.title))
      .child(div().flex_none().text_color(t.muted).child(line.text))
      .when(target !== null, (el) =>
        el.child(
          this.actionButton(
            t,
            `cancel-${cancel}`,
            this.acting === cancel ? "Sending…" : RUN_ACTION_LABELS.cancel,
            false,
            (cx) => {
              if (target !== null) this.actOn(target, "cancel", cx, false);
            },
          ),
        ),
      )
      .when(chat !== null, (el) =>
        el.child(
          this.actionButton(
            t,
            `end-${chat?.chat}`,
            this.acting === chat?.run ? "Sending…" : CHAT_ACTION_LABELS.end,
            false,
            () => {
              if (chat === null || this.acting !== null) return;
              this.confirming = null;
              this.ending = { item: item.id, run: chat.run, question: chat.question };
            },
          ),
        ),
      );
  }

  /**
   * End chat's question about a chat that waits, with its two answers.
   *
   * @param {any} t
   * @param {import("./lib/chat-views.js").ChatQuestion} question
   */
  endQuestion(t, question) {
    return h_flex()
      .gap(6)
      .items_center()
      .child(div().flex_1().min_w(0).text_color(t.foreground).child(question.text))
      .child(
        this.actionButton(t, "keep-chat", `${question.keep} (Esc)`, false, () => {
          this.ending = null;
        }),
      )
      .child(this.actionButton(t, "confirm-chat", question.act, true, (cx) => this.endChat(cx)));
  }

  /**
   * The question before an action that asks first, with its two answers.
   *
   * @param {any} t
   * @param {any} row
   * @param {{ item: string; run: string; subject: string; hasTicket: boolean; sets?: readonly string[] }} target
   * @param {RunAction} action
   */
  question(t, row, target, action) {
    const question = runActionQuestion(action, target.subject, target.hasTicket, target.sets);
    return row
      .child(div().flex_1().min_w(0).text_color(t.foreground).child(question.text))
      .child(
        this.actionButton(t, `keep-${target.run}`, `${question.keep} (Esc)`, false, () => {
          this.confirming = null;
        }),
      )
      .child(
        this.actionButton(t, `confirm-${target.run}`, question.act, true, (cx) =>
          this.actOn(target, action, cx, true),
        ),
      );
  }

  /**
   * The run actions under the selected line (§7.8), or the question before
   * one that asks first.
   *
   * @param {any} t
   * @param {InboxEntry} item
   */
  runActions(t, item) {
    const row = h_flex()
      .id(`run-actions-${item.id}`)
      .flex_none()
      .pl(32)
      .pr(6)
      .pb(4)
      .gap(6)
      .items_center()
      .text_size(12);
    const confirming = this.confirming?.item === item.id ? this.confirming.action : null;
    if (confirming !== null && typeof item.run === "string") {
      const target = {
        item: item.id,
        run: item.run,
        subject: subject(item),
        hasTicket: item.ticket !== null,
        sets: item.restart_sets,
      };
      return this.question(t, row, target, confirming);
    }
    const busy = this.acting !== null && this.acting === item.run;
    return row
      .children(
        inboxRunActions(item).map((action) =>
          this.actionButton(
            t,
            `${action}-${item.id}`,
            `${RUN_ACTION_LABELS[action]} (${runActionKey(action)})`,
            false,
            (cx) => this.act(item, action, cx),
          ),
        ),
      )
      .when(busy, (el) => el.child(div().text_color(t.dim).child("Sending…")));
  }

  /**
   * The sets an `elevation` item asks for, under the selected line (§7.12),
   * with Approve and Refuse, or the question before one of them.
   *
   * @param {any} t
   * @param {InboxEntry} item
   * @param {import("./inbox.js").ElevationView} view
   */
  elevation(t, item, view) {
    const signing = this.signing?.item === item.id ? this.signing : null;
    const line = (/** @type {string} */ text, /** @type {any} */ colour) =>
      div().w_full().min_w(0).text_color(colour).child(text);
    const row = h_flex().gap(6).pt(2).items_center();
    let actions;
    if (signing !== null) {
      const question = elevationQuestion(signing.action, subject(item), signing.sets);
      actions = row
        .child(div().flex_1().min_w(0).text_color(t.foreground).child(question.text))
        .child(
          this.actionButton(t, `keep-${item.id}`, `${question.keep} (Esc)`, false, () => {
            this.signing = null;
          }),
        )
        .child(
          this.actionButton(t, `confirm-${item.id}`, question.act, true, (cx) =>
            this.signOff(item, signing.action, signing.sets, cx),
          ),
        );
    } else {
      actions = row
        .children(
          elevationActions(view).map((action) =>
            this.actionButton(
              t,
              `${action}-${item.id}`,
              `${ELEVATION_ACTION_LABELS[action]} (${elevationKey(action)})`,
              false,
              () => this.askSignOff(item, action),
            ),
          ),
        )
        .when(this.acting === item.id, (el) => el.child(div().text_color(t.dim).child("Sending…")));
    }
    return v_flex()
      .id(`elevation-${item.id}`)
      .flex_none()
      .pl(32)
      .pr(6)
      .pb(6)
      .gap(2)
      .text_size(12)
      .children(
        view.sets.flatMap((/** @type {RequestedSet} */ set) => [
          line([set.set, set.description].filter((s) => s !== "").join(": "), t.foreground),
          ...setAdds(set).map((adds) => line(adds, t.muted)),
          line(askedBy(set), t.dim),
        ]),
      )
      .children(view.marks.map((mark) => line(`⚠ ${mark}`, t.blocked)))
      .when(view.refusal !== null, (el) =>
        el.child(line(`Can't be approved: ${view.refusal?.message}.`, t.blocked)),
      )
      .child(actions);
  }

  /**
   * @param {any} t
   * @param {string} id
   * @param {string} label
   * @param {boolean} strong
   * @param {(cx: any) => void} onClick
   */
  actionButton(t, id, label, strong, onClick) {
    return div()
      .id(id)
      .flex_none()
      .px(6)
      .rounded(4)
      .bg(t.raised)
      .text_color(strong ? t.blocked : t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
        cx.notify();
      })
      .child(label);
  }

  // ── Shared pieces ───────────────────────────────────────────────────────────

  /** While there's nothing to show: the connection's state, or why loading failed. */
  placeholder(t, error) {
    const state = this.client.state;
    const text =
      error ??
      (state.status === "live" || state.status === "starting"
        ? "Loading…"
        : `${STATUS_TEXT[state.status] ?? state.status}${state.error ? `: ${state.error}` : ""}`);
    return div()
      .flex_1()
      .p(10)
      .text_color(error || state.status !== "live" ? t.muted : t.dim)
      .child(text);
  }

  escButton(t) {
    return div()
      .id("esc")
      .px(6)
      .py(2)
      .rounded(5)
      .text_size(11)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => closeOverlay(/** @type {string} */ (this.overlay)))
      .child("Esc");
  }
}
