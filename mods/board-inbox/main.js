/**
 * board-inbox (spec §3.1 Level 1, §3.2): everything that waits on the
 * person, across projects, one line per item in the engine's ranking (§11).
 *
 * - Click a line (or Enter) to open its ticket in a read-only view; a
 *   dismissible line (`auto_done`, `schedule_skipped`, `state_removed`) has
 *   a × (or Delete) that dismisses it. With an engine that has no dismiss
 *   endpoint yet, the buttons are hidden and the view says why.
 * - New items of the kinds in §3.2 are posted as toasts whose action opens
 *   the ticket as a tab (D54; `followInboxToasts`, which the pulse drawer
 *   runs too, so toasts don't need an open inbox); an item without a
 *   ticket opens the inbox as a tab named "Inbox". A ticket or inbox tab
 *   opened again shows the one already open instead.
 *
 * Props, all optional:
 * - `project`: show only that project's items (the pulse's `⚑` opens this).
 * - `ticket` (and `tab`): show that ticket read-only instead of the inbox:
 *   its fields, dependencies, children and description. The `tab` prop
 *   (`details`, `review`, `runs`) is not honoured yet: the ticket dialog
 *   with its tabs comes with M4 (board-ticket), and the review rounds and
 *   runs it shows with M5 and M6. Until then every item opens this page.
 * - `client_toml`: read another `client.toml`.
 *
 * As a sidebar block, a popup (`mod.open`, palette "Board: inbox") or a tab.
 */

import { h_flex, TextView, v_flex } from "gpui-base";
import { div, View } from "gpui-kit";
import {
  checking,
  closeOverlay,
  nextCommand,
  openOverlay,
  panes,
  props,
  run,
  spaces,
  theme,
} from "herdr";
import {
  age,
  dismissOutcome,
  dismissPath,
  duplicateTicketTab,
  GLYPHS,
  inboxPath,
  isDismissible,
  ticketViewAffects,
  tone,
  why,
} from "./inbox.js";
import { createBoardClient, followInboxToasts, startBoardClient } from "./lib/board-io.js";
import { INBOX_MOD, INBOX_TAB, subject, ticketTab } from "./lib/board-toasts.js";

/** @typedef {import("./lib/board-toasts.js").InboxEntry} InboxEntry */
/** @typedef {import("./lib/contract.js").Ticket} Ticket */

/** How long a new ticket tab waits for the app to show it before looking for a duplicate (ms). */
const REUSE_DELAY_MS = 150;

const STATUS_TEXT = {
  starting: "Connecting…",
  live: "Live",
  offline: "Engine unreachable",
  unauthorized: "Token refused",
  unconfigured: "Not set up",
  stopped: "Stopped",
};

export default class BoardInbox extends View {
  init(_props, cx) {
    const p = props() ?? {};
    /** @type {string | null} */
    this.ticketKey = typeof p.ticket === "string" ? p.ticket : null;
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
    /** @type {string | null} Why the last action failed, or a hint. */
    this.message = null;
    /** @type {string | null} Why dismissing isn't possible with this engine. */
    this.noDismiss = null;
    this.now = new Date();
    this.handle = cx.focus_handle();

    if (this.ticketKey !== null) {
      this.detail = this.client.resource(`/v1/tickets/${encodeURIComponent(this.ticketKey)}`, {
        affects: ticketViewAffects(() => this.detail?.data),
      });
      startBoardClient(this.client, cx);
    } else {
      this.inbox = this.client.resource(inboxPath(this.project));
      const toasts = followInboxToasts(this.client);
      this.onUpdate = () => {
        // Another engine may answer after a reconnect: try dismissing again.
        if (this.client.state.status !== "live") this.noDismiss = null;
        toasts();
      };
      startBoardClient(this.client, cx, this.onUpdate);
    }

    if (this.overlay !== null) this.handle.focus();
    if (checking()) return;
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
   * A toast opens its ticket (or, for an item without one, the inbox) with
   * `tab.new`, every time it is clicked: when this view's new tab duplicates
   * one already open, show that one and close this one
   * (`duplicateTicketTab`). Once the app has settled the new tab, not on
   * every render. A filtered inbox is never a toast's tab.
   *
   * @param {any} cx
   */
  reuseOpenTab(cx) {
    if (this.ticketKey === null && this.project !== null) return;
    const name = this.ticketKey ?? INBOX_TAB;
    cx.timer.after(REUSE_DELAY_MS, () => {
      const duplicate = duplicateTicketTab(spaces(), panes(), name, INBOX_MOD);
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
    if (item.ticket === null) {
      this.message = `${subject(item)} opens with the board; there is no ticket to show.`;
      return;
    }
    if (this.overlay !== null) closeOverlay(this.overlay);
    openOverlay({
      mod: INBOX_MOD,
      kind: "dialog",
      width: 680,
      height: 0.8,
      props: {
        ticket: item.ticket,
        tab: ticketTab(item.kind),
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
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

  render() {
    return this.ticketKey !== null ? this.renderTicket() : this.renderInbox();
  }

  // ── The inbox ───────────────────────────────────────────────────────────────

  renderInbox() {
    const t = theme();
    const items = this.items();
    this.selected = Math.max(0, Math.min(this.selected, items.length - 1));
    const loaded = this.inbox?.data !== undefined;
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
        if (k === "escape" && this.overlay !== null) return closeOverlay(this.overlay);
        if (k === "down" || k === "j")
          this.selected = Math.min(this.selected + 1, items.length - 1);
        else if (k === "up" || k === "k") this.selected = Math.max(this.selected - 1, 0);
        else if (k === "enter") {
          const item = items[this.selected];
          if (item) this.open(item);
        } else if (k === "delete" || k === "backspace" || k === "x") {
          const item = items[this.selected];
          if (item) this.dismiss(item, cx);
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
                .children(items.map((item, i) => this.line(t, item, i))),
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
    const openable = item.ticket !== null;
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
          .child(why(item)),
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

  // ── A ticket, read-only ─────────────────────────────────────────────────────

  renderTicket() {
    const t = theme();
    const detail = this.detail?.data;
    return v_flex()
      .id("board-ticket-view")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(this.overlay !== null ? t.popover : t.surface)
      .text_color(t.foreground)
      .text_size(13)
      .p(16)
      .gap(10)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.overlay !== null) {
          cx.stop_propagation();
          closeOverlay(this.overlay);
        }
      })
      .child(
        h_flex()
          .flex_none()
          .gap(10)
          .items_center()
          .child(
            div()
              .text_color(t.dim)
              .font_semibold()
              .child(this.ticketKey ?? ""),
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
          .child(
            div()
              .px(6)
              .rounded(4)
              .bg(t.raised)
              .text_size(11)
              .text_color(t.muted)
              .child("read-only"),
          )
          .when(this.overlay !== null, (el) => el.child(this.escButton(t))),
      )
      .child(
        detail === undefined
          ? this.placeholder(t, this.detail?.error?.message)
          : v_flex()
              .id("ticket-scroll")
              .flex_1()
              .min_h(0)
              .overflow_y_scrollbar()
              .gap(12)
              .child(this.fields(t, detail))
              .when(detail.dependencies.length > 0, (el) =>
                el.child(this.related(t, "Depends on", detail.dependencies)),
              )
              .when(detail.dependents.length > 0, (el) =>
                el.child(this.related(t, "Needed by", detail.dependents)),
              )
              .when(detail.children.length > 0, (el) =>
                el.child(this.related(t, "Children", detail.children)),
              )
              .child(
                detail.ticket.body.trim() === ""
                  ? div().text_color(t.dim).child("No description.")
                  : TextView.markdown("ticket-body", detail.ticket.body)
                      .raw_html(false)
                      .selectable(true),
              ),
      );
  }

  /** @param {{ project: string; ticket: Ticket; entered_at: string | null }} detail */
  fields(t, detail) {
    const tk = detail.ticket;
    /** @type {[string, string][]} */
    const rows = [
      ["Status", tk.status],
      ["Type", tk.type],
      ["Project", detail.project],
    ];
    if (tk.parent) rows.push(["Parent", tk.parent]);
    if (tk.labels && tk.labels.length > 0) rows.push(["Labels", tk.labels.join(", ")]);
    if (tk.risk) rows.push(["Risk", tk.risk]);
    if (tk.priority !== undefined) rows.push(["Priority", String(tk.priority)]);
    if (tk.agent) rows.push(["Agent", tk.agent]);
    if (tk.not_before) rows.push(["Not before", tk.not_before]);
    if (tk.due) rows.push(["Due", tk.due]);
    rows.push(["Updated", `${age(tk.updated, this.now)} ago`]);
    return v_flex()
      .flex_none()
      .gap(3)
      .children(
        rows.map(([label, value]) =>
          h_flex()
            .gap(8)
            .child(div().w(84).flex_none().text_color(t.muted).child(label))
            .child(div().flex_1().min_w(0).truncate().child(value)),
        ),
      );
  }

  /**
   * @param {string} label
   * @param {{ key: string; title: string | null; status: string | null; done: boolean }[]} list
   */
  related(t, label, list) {
    return v_flex()
      .flex_none()
      .gap(2)
      .child(div().text_color(t.muted).child(label))
      .children(
        list.map((r) =>
          h_flex()
            .gap(8)
            .pl(8)
            .child(
              div()
                .w(14)
                .flex_none()
                .text_color(r.done ? t.working : t.dim)
                .child(r.done ? "✓" : "◌"),
            )
            .child(div().flex_none().font_semibold().child(r.key))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .child(r.title ?? "no such ticket"),
            )
            .child(
              div()
                .flex_none()
                .text_size(12)
                .text_color(t.dim)
                .child(r.status ?? ""),
            ),
        ),
      );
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
