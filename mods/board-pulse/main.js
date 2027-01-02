/**
 * board-pulse: the pulse drawer and the Dock badge (§3.1 Level 0, spike S5).
 *
 * A floating block with `peek` on the layout's `main` block, on the right
 * edge: about 66 px peek out, the `⚑` count and a coloured dot per project.
 * Hovered, Herdr slides the whole drawer out; the mod draws one layout and
 * never changes it on hover. On the right edge, rows are mirrored so the dot
 * and `⚑ n` sit on the visible edge.
 *
 * - Clicking a row opens the project's board; clicking `⚑` opens the inbox
 *   filtered to the project; clicking the header opens the whole inbox.
 * - With an account pool (§7.11), an Accounts row under the Inbox row shows
 *   the accounts marked after a usage limit and when each is available
 *   again; clicking it opens the settings view's Accounts page.
 * - The last row pauses every project, after asking about the running
 *   agents, and resumes them (§7.1); a paused project's row says so.
 * - The Dock badge shows the open inbox items, or `?` while the engine is
 *   unreachable or refuses the token; `close()` clears it.
 * - New inbox items of the kinds in §3.2 are posted as toasts
 *   (`followInboxToasts`), so they don't need an open inbox view.
 * - Run terminals' spaces and tabs are named after the project and ticket
 *   (§7.6, `nameRunSpaces`): the drawer is always there, so they are named
 *   without an open board.
 *
 * Props: `{ "client_toml": "/path/client.toml" }` to use another engine
 * (optional).
 */

import { h_flex, v_flex } from "gpui-base";
import { div, View } from "gpui-kit";
import { checking, openOverlay, placement, props, run, setBadge, theme } from "herdr";
import { SpaceNamer } from "./lib/board-agent.js";
import {
  createBoardClient,
  followInboxToasts,
  nameRunSpaces,
  startBoardClient,
} from "./lib/board-io.js";
import { PauseControl } from "./lib/board-pause.js";
import * as views from "./lib/view-actions.js";
import {
  ACCOUNTS_PATH,
  accountsAffects,
  badgeText,
  edgeSide,
  engineColour,
  engineNote,
  inboxOverlay,
  markedAccounts,
  openAccountsCommand,
  openBoardCommand,
  rowViews,
  updateNote,
} from "./pulse.js";

/** @typedef {import("./lib/contract.js").Pulse} Pulse */

const TEXT = 12.5;
/** The part that peeks out: a dot and `⚑ n` (spike S5: peek 66 px). */
const EDGE_W = 48;
const NAME_W = 92;
const BAR_W = 72;
const PERCENT_W = 34;
const COUNT_W = 34;
const SCHEDULE_W = 96;
const CLOCK_MS = 30_000;

/** What `herdr-app check` draws the Accounts row from. */
const CHECK_ACCOUNTS = {
  accounts: [{ name: "check", mark: { until: "2999-01-01T00:00:00Z", reason: "session" } }],
};

/** And the row that pauses everything, with its question. */
const CHECK_PULSE = { rows: [], inbox: 0 };

export default class Pulse extends View {
  init(_props, cx) {
    const configPath = props()?.client_toml;
    this.client = createBoardClient(typeof configPath === "string" ? { configPath } : {});
    /** @type {import("./lib/board-client.js").Resource<Pulse>} */
    this.pulse = this.client.resource("/v1/pulse");
    /** The engine's update state, for the Inbox row's note (§4.6). */
    this.health = this.client.resource("/v1/health", {
      affects: (change) => change.kind === "inbox",
    });
    /** The accounts, for the Accounts row (§7.11). */
    this.accounts = this.client.resource(ACCOUNTS_PATH, { affects: accountsAffects });
    /** Project names, for the spaces of run terminals. */
    this.projects = this.client.resource("/v1/projects", {
      affects: (change) => change.kind === "project",
    });
    /** Pause and Resume of every project (§7.1). */
    this.pause = new PauseControl(this.client, views, null, () => this.pulse.reload());
    this.namer = new SpaceNamer();
    /** @type {string | null} What the Dock badge shows now. */
    this.badge = null;
    // The drawer is always shown, so it posts the inbox toasts (§3.2); the
    // inbox view posts them too while open, and each goes out once.
    startBoardClient(this.client, cx, followInboxToasts(this.client));
    if (checking()) {
      // There is no engine: a marked account, so the check draws the row.
      this.accounts.data = CHECK_ACCOUNTS;
      this.pulse.data = CHECK_PULSE;
      this.pause.asking = true;
      return;
    }
    // A mark ends by itself, without a change in the feed: the row follows.
    cx.timer.every(CLOCK_MS, (cx) => {
      if ((this.accounts.data?.accounts ?? []).some((a) => a.mark !== null)) cx.notify();
    });
  }

  async close() {
    if (this.badge !== null) setBadge(null);
    await this.client.stop();
  }

  /** Sets the Dock badge when the count changes; not on every render. */
  updateBadge() {
    const text = badgeText(this.pulse.data, this.client.state.status);
    if (text === this.badge || checking()) return;
    this.badge = text;
    setBadge(text);
  }

  render() {
    this.updateBadge();
    nameRunSpaces(this.namer, this.projects.data);
    const t = theme();
    const side = edgeSide(placement());
    const rows = rowViews(this.pulse.data, new Date());
    const problem = engineNote(this.client.state, this.pulse.data !== undefined);
    const update = problem === null ? updateNote(this.health.data, new Date()) : null;
    const note = problem ?? update?.text ?? null;
    const noteColour = problem !== null || update?.failed ? t.blocked : t.muted;
    const marked = markedAccounts(this.accounts.data, new Date());
    if (side === "none") return this.strip(t, rows, note, noteColour, marked);

    const header = this.row(t, side, {
      id: "pulse-inbox",
      onClick: () => openOverlay(inboxOverlay(null)),
      edge: [
        dot(t[engineColour(this.client.state.status)]),
        div()
          .flex_1()
          .when(side === "right", (el) => el.text_right())
          .font_semibold()
          .child(`⚑ ${this.pulse.data?.inbox ?? "–"}`),
      ],
      body: [
        div().font_semibold().child("Inbox"),
        div()
          .flex_1()
          .truncate()
          .text_color(note === null ? t.dim : noteColour)
          .child(note ?? countText(rows.length, "project")),
      ],
    });

    const accounts =
      marked.length === 0
        ? null
        : this.row(t, side, {
            id: "pulse-accounts",
            onClick: openAccounts,
            edge: [
              div()
                .flex_1()
                .when(side === "right", (el) => el.text_right())
                .text_color(t.blocked)
                .child(`⏸ ${marked.length}`),
            ],
            body: [
              div().font_semibold().child("Accounts"),
              div().flex_1().min_w(0).truncate().text_color(t.muted).child(accountsText(marked)),
            ],
          }).tooltip(accountsText(marked));

    const list =
      rows.length === 0 && this.pulse.data !== undefined
        ? [
            this.row(t, side, {
              id: "pulse-empty",
              edge: [],
              body: [div().text_color(t.dim).child("No projects yet: board project add")],
            }),
          ]
        : rows.map((r) =>
            this.row(t, side, {
              id: `pulse-${r.project}`,
              onClick: () => openBoard(r.project),
              edge: [
                dot(t[r.colour] ?? t.idle),
                div()
                  .id(`pulse-${r.project}-inbox`)
                  .flex_1()
                  .rounded(4)
                  .px(2)
                  .when(side === "right", (el) => el.text_right())
                  .text_color(r.inboxCount > 0 ? t.foreground : t.dim)
                  .hover((s) => s.bg(t.selected))
                  .tooltip(`Open ${r.project}'s inbox`)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    openOverlay(inboxOverlay(r.project));
                  })
                  .child(r.inbox),
              ],
              body: [
                div().w(NAME_W).truncate().child(r.project),
                progressBar(t, r.fill),
                div().w(PERCENT_W).text_right().text_color(t.muted).child(r.percent),
                div()
                  .w(COUNT_W)
                  .text_color(r.runningCount > 0 ? t.working : t.dim)
                  .child(r.running),
                div().w(COUNT_W).text_color(t.blocked).child(r.blocked),
                div().w(SCHEDULE_W).truncate().text_color(t.muted).child(r.schedule),
              ],
            }),
          );

    return v_flex()
      .id("pulse")
      .text_size(TEXT)
      .text_color(t.foreground)
      .child(header)
      .when(accounts !== null, (el) => el.child(accounts))
      .when(list.length > 0, (el) =>
        el.child(div().h(1).bg(t.border)).child(v_flex().py(2).children(list)),
      )
      .children(this.pauseRows(t, side, rows));
  }

  /** Whether anything can be paused here: there are projects, or `herdr-app check` draws it. */
  pausable(rows) {
    return this.pulse.data !== undefined && (rows.length > 0 || checking());
  }

  /** Pause everything, or Resume, at the end of the drawer; what is paused and asked under it. */
  pauseRows(t, side, rows) {
    if (!this.pausable(rows)) return [];
    const paused = this.pulse.data?.paused;
    const note = this.pause.note(t, paused);
    return [
      div().h(1).bg(t.border),
      this.row(t, side, {
        id: "pulse-pause",
        edge:
          paused === undefined
            ? []
            : [
                div()
                  .flex_1()
                  .when(side === "right", (el) => el.text_right())
                  .text_color(t.blocked)
                  .child("⏸"),
              ],
        body: [this.pause.button(t, paused)],
      }),
      ...(note === null ? [] : [this.row(t, side, { id: "pulse-paused", edge: [], body: [note] })]),
    ];
  }

  /**
   * One drawer row: the edge part (dot, `⚑ n`) on the window's edge side and
   * the rest beside it, so mirroring on the right edge keeps it peeking out.
   */
  row(t, side, { id, onClick, edge, body }) {
    const edgePart = h_flex()
      .w(EDGE_W)
      .flex_none()
      .gap(6)
      .items_center()
      .when(side === "right", (el) => el.flex_row_reverse())
      .children(edge);
    const bodyPart = h_flex()
      .flex_1()
      .gap(8)
      .items_center()
      .when(side === "right", (el) => el.pl(12))
      .when(side === "left", (el) => el.pr(12))
      .children(body);
    return h_flex()
      .id(id)
      .px(10)
      .py(5)
      .gap(8)
      .items_center()
      .whitespace_nowrap()
      .when(onClick !== undefined, (el) => el.hover((s) => s.bg(t.hover)).on_click(onClick))
      .children(side === "right" ? [bodyPart, edgePart] : [edgePart, bodyPart]);
  }

  /** Along the top or bottom edge: one compact cell per project, side by side. */
  strip(t, rows, note, noteColour, marked) {
    return h_flex()
      .id("pulse")
      .text_size(TEXT)
      .text_color(t.foreground)
      .px(6)
      .gap(2)
      .items_center()
      .whitespace_nowrap()
      .child(
        h_flex()
          .id("pulse-inbox")
          .px(6)
          .py(4)
          .gap(6)
          .items_center()
          .rounded(4)
          .hover((s) => s.bg(t.hover))
          .on_click(() => openOverlay(inboxOverlay(null)))
          .child(dot(t[engineColour(this.client.state.status)]))
          .child(
            div()
              .font_semibold()
              .child(`⚑ ${this.pulse.data?.inbox ?? "–"}`),
          )
          .when(note !== null, (el) =>
            el.child(
              div()
                .text_color(noteColour)
                .child(note ?? ""),
            ),
          ),
      )
      .when(marked.length > 0, (el) =>
        el.child(
          h_flex()
            .id("pulse-accounts")
            .px(6)
            .py(4)
            .rounded(4)
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover))
            .on_click(openAccounts)
            .child(accountsText(marked)),
        ),
      )
      .children(
        rows.map((r) =>
          h_flex()
            .id(`pulse-${r.project}`)
            .px(6)
            .py(4)
            .gap(6)
            .items_center()
            .rounded(4)
            .hover((s) => s.bg(t.hover))
            .on_click(() => openBoard(r.project))
            .child(dot(t[r.colour] ?? t.idle))
            .child(div().child(r.project))
            .child(
              div()
                .text_color(r.inboxCount > 0 ? t.foreground : t.dim)
                .child(r.inbox),
            )
            .when(r.paused, (el) => el.child(div().text_color(t.blocked).child("⏸"))),
        ),
      )
      .children(
        !this.pausable(rows)
          ? []
          : [
              this.pause.button(t, this.pulse.data?.paused),
              this.pause.note(t, this.pulse.data?.paused),
            ].filter((el) => el !== null),
      );
  }
}

function openBoard(project) {
  const command = openBoardCommand(project);
  run(command.name, command.args);
}

function openAccounts() {
  const command = openAccountsCommand();
  run(command.name, command.args);
}

/** `⏸ company 15:00   ⏸ personal Fri 09:00` */
function accountsText(marked) {
  return marked.map((m) => m.text).join("   ");
}

function dot(colour) {
  return div().size(8).flex_none().rounded(4).bg(colour);
}

function progressBar(t, fill) {
  return div()
    .w(BAR_W)
    .h(6)
    .flex_none()
    .rounded(3)
    .bg(t.raised)
    .border(1)
    .border_color(t.border)
    .child(
      div()
        .h_full()
        .w(Math.round(BAR_W * fill))
        .rounded(3)
        .bg(t.accent),
    );
}

function countText(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
