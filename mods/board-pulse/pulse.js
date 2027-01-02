// @ts-check
/**
 * What the pulse drawer shows (§3.1 Level 0), as plain data: the text and
 * colour of each row's columns, the Dock badge, and what a click opens. No
 * Herdr imports, so it is tested under `bun test`; `main.js` draws it.
 */
import { PULSE_STATE_COLOURS } from "./lib/contract.js";

export { ACCOUNTS_PATH, markedAccounts } from "./lib/account-views.js";

/** @typedef {import("./lib/contract.js").Pulse} Pulse */
/** @typedef {import("./lib/contract.js").PulseRow} PulseRow */
/** @typedef {import("./lib/contract.js").PulseState} PulseState */

/** The board mod, opened as a tab with `props: {project}` (plan, M4). */
export const BOARD_MOD = "board-view";
/** The inbox mod, opened as a dialog; `props: {project}` filters it (§3.1). */
export const INBOX_MOD = "board-inbox";
/** The settings mod, opened as a tab; `props: {page}` picks its page (§3.1). */
export const SETTINGS_MOD = "board-settings";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One row of the drawer, ready to draw.
 *
 * @typedef {object} PulseRowView
 * @property {string} project The project's slug.
 * @property {PulseState} state
 * @property {string} colour The theme colour of the row's state (§3.1).
 * @property {number} fill The progress bar's filled share, 0 to 1.
 * @property {string} percent Such as `58%`, or `–` with nothing to count.
 * @property {string} inbox `⚑ n`
 * @property {string} running `● n`
 * @property {string} blocked `⛔ n`, or empty when there are none.
 * @property {string} schedule `⏸ paused`, `⏲ Mon 06:00`, `✓ idle`, or empty.
 * @property {boolean} paused Whether nothing starts in it (§7.1).
 * @property {number} inboxCount
 * @property {number} runningCount
 * @property {number} blockedCount
 */

/**
 * The drawer's rows, in the engine's order (slug order).
 *
 * @param {Pulse | undefined} pulse
 * @param {Date} now
 * @returns {PulseRowView[]}
 */
export function rowViews(pulse, now) {
  return (pulse?.rows ?? []).map((row) => rowView(row, now));
}

/**
 * @param {PulseRow} row
 * @param {Date} now
 * @returns {PulseRowView}
 */
export function rowView(row, now) {
  const { percent } = row.progress;
  let schedule = "";
  if (row.paused) schedule = "⏸ paused";
  else if (row.next_run) schedule = `⏲ ${formatNextRun(new Date(row.next_run.at), now)}`;
  else if (row.state === "idle") schedule = "✓ idle";
  return {
    project: row.project,
    state: row.state,
    colour: PULSE_STATE_COLOURS[row.state],
    fill: percent === null ? 0 : percent / 100,
    percent: percent === null ? "–" : `${percent}%`,
    inbox: `⚑ ${row.inbox}`,
    running: `● ${row.running}`,
    blocked: row.blocked > 0 ? `⛔ ${row.blocked}` : "",
    schedule,
    paused: row.paused !== undefined,
    inboxCount: row.inbox,
    runningCount: row.running,
    blockedCount: row.blocked,
  };
}

/**
 * A next run in local time: `Mon 06:00` within the coming week, `12 Jan
 * 06:00` later on, `06:00` today.
 *
 * @param {Date} at
 * @param {Date} now
 */
export function formatNextRun(at, now) {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  if (sameDay) return time;
  if (at.getTime() - now.getTime() < 6 * DAY_MS) return `${WEEKDAYS[at.getDay()]} ${time}`;
  return `${at.getDate()} ${MONTHS[at.getMonth()]} ${time}`;
}

/** @param {number} n */
function pad(n) {
  return String(n).padStart(2, "0");
}

/** The Dock badge while the engine can't be reached: the count is unknown. */
export const BADGE_UNKNOWN = "?";

/**
 * The Dock badge (§3.1): the open inbox items, or null to clear it. While
 * the engine is unreachable, refuses the token, isn't set up or speaks
 * another contract, a count seen earlier may be stale, so the badge shows
 * `?` instead. During a short
 * reconnect (`disconnected`) the last count stays.
 *
 * @param {Pulse | undefined} pulse
 * @param {import("./lib/board-client.js").ClientStatus} status
 * @returns {string | null}
 */
export function badgeText(pulse, status) {
  if (
    status === "offline" ||
    status === "unauthorized" ||
    status === "unconfigured" ||
    status === "mismatched"
  ) {
    return BADGE_UNKNOWN;
  }
  if (status === "stopped") return null;
  return pulse && pulse.inbox > 0 ? String(pulse.inbox) : null;
}

/**
 * Which side of each row faces the window's edge, so the dot and `⚑ n` peek
 * out of the drawer (spike S5): `right` on the right edge, `left` on the
 * left, and `none` when the drawer lies along the top or bottom.
 *
 * @param {{ edge: string; vertical: boolean } | null} placement
 * @returns {"left" | "right" | "none"}
 */
export function edgeSide(placement) {
  if (placement === null) return "right"; // not floating (a check, a pane): as on the right
  if (!placement.vertical) return "none";
  return placement.edge === "left" ? "left" : "right";
}

/**
 * The command that opens a project's board: a tab with the board mod.
 *
 * @param {string} project
 */
export function openBoardCommand(project) {
  return { name: "tab.new", args: { mod: BOARD_MOD, props: { project } } };
}

/** The command the Accounts row runs (§3.1): the settings view's Accounts page, as a tab. */
export function openAccountsCommand() {
  return { name: "tab.new", args: { mod: SETTINGS_MOD, props: { page: "accounts" } } };
}

/**
 * Which changes reload the accounts: a mark set or cleared, and the pool's
 * settings.
 *
 * @param {import("./lib/contract.js").Change} change
 */
export function accountsAffects(change) {
  return change.kind === "accounts" || change.kind === "settings";
}

/**
 * The overlay that shows the inbox, filtered to a project if one is given.
 *
 * @param {string | null} project
 */
export function inboxOverlay(project) {
  return {
    mod: INBOX_MOD,
    kind: /** @type {const} */ ("dialog"),
    props: project === null ? {} : { project },
    width: 760,
    height: 0.7,
  };
}

/**
 * The header's line about the engine (§12.4: the mods say when it can't be
 * reached; §4.6: when it or the mods are too old for the other, and what to
 * run), or null when all is well.
 *
 * @param {import("./lib/board-client.js").ClientState} state
 * @param {boolean} loaded Whether the pulse has loaded at least once.
 */
export function engineNote(state, loaded) {
  switch (state.status) {
    case "live":
      return null;
    case "starting":
      return loaded ? null : "Connecting to the board engine…";
    case "disconnected":
      return "Reconnecting…";
    case "offline":
      // Says where, so an engine moved elsewhere (§4.5) or a stale
      // client.toml shows at once.
      return state.url
        ? `Board engine unreachable at ${hostOf(state.url)}`
        : "Board engine unreachable";
    case "unauthorized":
      return "Board engine refused the token";
    case "unconfigured":
      return "Board engine not set up";
    case "mismatched":
      if (state.skew === null) return "Board engine and mods don't match";
      return state.skew.side === "mods_old"
        ? `Board mods too old for engine ${state.skew.version}: run board mods install`
        : `Board engine ${state.skew.version} older than the mods: run board engine update`;
    case "stopped":
      return "Stopped";
  }
}

const UPDATED_NOTE_MS = DAY_MS;

/**
 * The Inbox row's note about the engine's update (§4.6): the version an
 * update failed for, one waiting for the workers' `board` or
 * `board-bridge`, one available, or for 24 h the one just installed. Null
 * when there is nothing to say, or an older engine doesn't report it.
 *
 * @param {import("./lib/contract.js").Health | undefined} health
 * @param {Date} now
 * @returns {{ text: string; failed: boolean } | null}
 */
export function updateNote(health, now) {
  const update = health?.update;
  if (!update) return null;
  const { available, last } = update;
  if (update.state === "switching") return { text: "Engine updating…", failed: false };
  // One that can't switch never tried: an old mark says nothing here (§4.6).
  if (available !== null && update.can_switch && update.failed.includes(available)) {
    return { text: `Update to ${available} failed`, failed: true };
  }
  if (available !== null && update.state === "blocked") {
    return { text: `Update ${available} waits for workers' board`, failed: false };
  }
  if (available !== null) return { text: `Update ${available} available`, failed: false };
  if (last?.result === "rolled_back" && update.can_switch && update.failed.includes(last.to)) {
    return { text: `Update to ${last.to} failed`, failed: true };
  }
  if (last?.result === "updated" && now.getTime() - Date.parse(last.at) < UPDATED_NOTE_MS) {
    return { text: `Updated to ${last.to}`, failed: false };
  }
  return null;
}

/**
 * `host:port` of an engine URL such as `http://homelab:7317`.
 *
 * @param {string} url
 */
function hostOf(url) {
  return url.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
}

/**
 * The header dot's theme colour: what the engine connection looks like.
 * Grey when live (§3.1) in `muted`, not `dim`: `dim` is the theme's faintest
 * text colour, and an 8 px dot in it all but vanished in the open drawer.
 *
 * @param {import("./lib/board-client.js").ClientStatus} status
 */
export function engineColour(status) {
  if (status === "live") return "muted";
  if (status === "starting" || status === "disconnected") return "idle";
  return "blocked";
}
