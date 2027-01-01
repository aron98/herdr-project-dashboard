// @ts-check
/**
 * The board view's logic (§3.1 Level 2), without the app: what the rows,
 * cells and cards show, the filter, the geometry and the hit test that turns a
 * pointer position into a card or a lane. `main.js` draws it. It imports
 * only the bundled rules in `lib/`, so it runs under `bun test`.
 *
 * The board is drawn as one virtual list of equal-height rows (plan M4:
 * "virtual lists for large columns"). A lane is several rows: row `i` shows
 * the `i`-th card of each of its cells, and its first two rows show the
 * lane's key, title and progress on the left, as in the spec's sketch. A
 * collapsed lane is one row with counts per column. Rows of a virtual list
 * can't have handlers of their own, so hovering and clicking are worked out
 * here from the pointer's position and the fixed sizes below.
 */

import { issueBadge } from "./lib/view-actions.js";

/** @typedef {import("./lib/contract.js").Board} Board */
/** @typedef {import("./lib/contract.js").Card} Card */
/** @typedef {import("./lib/contract.js").CardState} CardState */
/** @typedef {import("./lib/contract.js").Column} Column */
/** @typedef {import("./lib/contract.js").Lane} Lane */
/** @typedef {import("./lib/contract.js").Progress} Progress */

// ── Glyphs and colours ────────────────────────────────────────────────────────

/** A card's glyph by its state (§3.1 Level 2). */
export const GLYPHS = /** @type {const} */ ({
  ready: "◌",
  working: "●",
  blocked: "⛔",
  review: "◐",
  merging: "⧗",
  deferred: "⏲",
  done: "✓",
  cancelled: "⊘",
});

/** The `●` of a working card, animated natively with `.frames`. */
export const WORKING_FRAMES = ["●", "◉", "○", "◉"];

/** The theme colour (`theme()` key) of a card's glyph. */
export const GLYPH_COLOURS = /** @type {const} */ ({
  ready: "muted",
  working: "working",
  blocked: "blocked",
  review: "accent",
  merging: "muted",
  deferred: "dim",
  done: "done",
  cancelled: "dim",
});

/**
 * A card's glyph and its colour. An engine newer than this mod may send a
 * state it doesn't know (§4.6): a neutral dot, as the app takes no
 * `undefined` for an element's text.
 *
 * @param {string} state
 * @returns {{ text: string; colour: string }}
 */
export function cardGlyph(state) {
  if (!Object.hasOwn(GLYPHS, state)) return { text: "•", colour: "muted" };
  const known = /** @type {keyof typeof GLYPHS} */ (state);
  return { text: GLYPHS[known], colour: GLYPH_COLOURS[known] };
}

// ── Badges ────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Badge
 * @property {string} text
 * @property {"muted" | "blocked" | "accent" | "dim"} colour A `theme()` key.
 * @property {string} tip What it means, for the hover line.
 */

const RISK_COLOURS = /** @type {const} */ ({ low: "dim", med: "muted", high: "blocked" });

/**
 * A card's badges (§3.1 Level 2): `node:<name>`, risk, `⏲ notBefore` while it
 * is in the future, `⏰ due` while the card isn't closed (red once passed),
 * a warning while the ticket's node can't take it (§7.3, `node_warning`),
 * and a warning without acceptance criteria (§5.2). Whether `notBefore` is
 * ahead and `due` passed is the engine's (`deferred`, `overdue`): a date
 * alone counts from midnight in its host's time zone (D39), not this one's.
 *
 * @param {Card} card
 * @param {Date} now
 * @returns {Badge[]}
 */
export function badges(card, now) {
  /** @type {Badge[]} */
  const result = [];
  const closed = card.state === "done" || card.state === "cancelled";
  if (card.node !== null) {
    result.push({ text: `node:${card.node}`, colour: "muted", tip: `runs on ${card.node}` });
  }
  if (card.risk != null) {
    result.push({ text: card.risk, colour: RISK_COLOURS[card.risk], tip: `${card.risk} risk` });
  }
  if (card.not_before !== null && !closed && card.deferred) {
    const when = shortDate(card.not_before, now);
    result.push({ text: `⏲ ${when}`, colour: "dim", tip: `not before ${when}` });
  }
  if (card.due !== null && !closed) {
    const when = shortDate(card.due, now);
    const late = card.overdue;
    result.push({
      text: `⏰ ${when}`,
      colour: late ? "blocked" : "muted",
      tip: late ? `overdue since ${when}` : `due ${when}`,
    });
  }
  if (card.node_warning != null && !closed) {
    result.push({ text: "⚠ node", colour: "blocked", tip: card.node_warning });
  }
  if (card.no_criteria && !closed) {
    result.push({ text: "⚠", colour: "blocked", tip: "no acceptance criteria" });
  }
  return result;
}

/** A check rollup's glyph (§3.1 Level 2): `✓` passing, `✕` failing, `…` pending. */
export const CHECK_GLYPHS = /** @type {const} */ ({ passing: "✓", failing: "✕", pending: "…" });

/**
 * @typedef {Badge & { url: string }} PrBadge
 */

/**
 * What keeps an open pull request from merging, in the badge's word.
 *
 * @param {NonNullable<Card["pr"]>} pr
 */
function obstacle(pr) {
  if (pr.state !== "draft" && pr.state !== "ready") return null;
  return pr.merge === "conflict" || pr.merge === "blocked" ? pr.merge : null;
}

/**
 * A card's pull request badge (§3.1 Level 2, under `pr`): its number,
 * `draft`, `ready` or `merged` (or `closed`), its checks (`✓`, `✕`, `…`)
 * while open, and `conflict` or `blocked` when it can't merge. Clicking it
 * opens the pull request. `null` without one.
 *
 * @param {Card} card
 * @returns {PrBadge | null}
 */
export function prBadge(card) {
  const pr = card.pr;
  if (pr == null) return null;
  const open = pr.state === "draft" || pr.state === "ready";
  const parts = [`#${pr.number}`, pr.state];
  const tips = [`pull request #${pr.number}: ${pr.state}`];
  if (open && pr.checks !== null) {
    parts.push(CHECK_GLYPHS[pr.checks]);
    tips.push(`checks ${pr.checks}`);
  }
  const stuck = obstacle(pr);
  if (stuck !== null) {
    parts.push(stuck);
    tips.push(stuck === "conflict" ? "a conflict with its base branch" : "blocked");
  }
  const colour =
    pr.state === "merged"
      ? "accent"
      : pr.state === "closed"
        ? "dim"
        : stuck !== null || pr.checks === "failing"
          ? "blocked"
          : "muted";
  return {
    text: parts.join(" "),
    colour,
    tip: `${tips.join(", ")} (click to open)`,
    url: pr.url,
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A date or date-time, short: `14:30` today, `3 Dec` this year, `3 Dec 2027`
 * otherwise. Local time; the text as it is if it isn't a date.
 *
 * @param {string} text
 * @param {Date} now
 */
export function shortDate(text, now) {
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const day = dateOnly ? new Date(`${text}T00:00:00`) : date;
  const sameDay =
    day.getFullYear() === now.getFullYear() &&
    day.getMonth() === now.getMonth() &&
    day.getDate() === now.getDate();
  if (sameDay && !dateOnly) {
    return `${String(day.getHours()).padStart(2, "0")}:${String(day.getMinutes()).padStart(2, "0")}`;
  }
  const base = `${day.getDate()} ${MONTHS[day.getMonth()]}`;
  return day.getFullYear() === now.getFullYear() ? base : `${base} ${day.getFullYear()}`;
}

// ── Filter ────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Filter
 * @property {string[]} words Lower case; each must be in the key or the title.
 * @property {string[]} labels Each must be one of the card's labels.
 * @property {string[]} types The card's type must be one of them (any, when empty).
 */

/**
 * Parses the filter field: words, `label:<name>` and `type:<type>`, e.g.
 * `pulse label:ui type:bug`.
 *
 * @param {string} text
 * @param {Iterable<string>} [types] Types picked in the toolbar, added to those typed.
 * @returns {Filter}
 */
export function parseFilter(text, types = []) {
  /** @type {Filter} */
  const filter = { words: [], labels: [], types: [...types] };
  for (const token of text.trim().split(/\s+/)) {
    if (token === "") continue;
    const match = /^(label|type):(.+)$/i.exec(token);
    const kind = match?.[1]?.toLowerCase();
    const value = match?.[2] ?? "";
    if (kind === "label") filter.labels.push(value.toLowerCase());
    else if (kind === "type") filter.types.push(value.toLowerCase());
    else filter.words.push(token.toLowerCase());
  }
  return filter;
}

/** @param {Filter} filter */
export function isFilterEmpty(filter) {
  return filter.words.length === 0 && filter.labels.length === 0 && filter.types.length === 0;
}

/**
 * @param {Card} card
 * @param {Filter} filter
 */
export function matchesFilter(card, filter) {
  if (filter.types.length > 0 && !filter.types.includes(card.type)) return false;
  const labels = card.labels.map((l) => l.toLowerCase());
  for (const label of filter.labels) if (!labels.includes(label)) return false;
  if (filter.words.length === 0) return true;
  const text = `${card.key} ${card.title}`.toLowerCase();
  return filter.words.every((word) => text.includes(word));
}

// ── Rows ──────────────────────────────────────────────────────────────────────

/** The id of the "No parent" lane, for collapsing it. */
export const NO_PARENT = "(no parent)";

/** @param {Lane} lane */
export function laneId(lane) {
  return lane.parent ?? NO_PARENT;
}

/**
 * One lane as the board shows it.
 *
 * @typedef {object} LaneView
 * @property {string} id {@link laneId}.
 * @property {Lane} lane
 * @property {boolean} collapsed
 * @property {Record<string, Card[]>} cells The cards that pass the filter, by column id.
 * @property {number} cards How many of them.
 */

/**
 * A cell: a card, a count (collapsed lanes and columns), or nothing.
 *
 * @typedef {{ kind: "card"; card: Card } | { kind: "count"; count: number } | null} Cell
 */

/**
 * One row of the virtual list.
 *
 * @typedef {object} Row
 * @property {string} key Stable: `<lane id>#<line>`.
 * @property {LaneView} lane
 * @property {number} line The row's index inside its lane.
 * @property {Cell[]} cells One per column, in column order.
 */

/**
 * @typedef {object} RowModel
 * @property {Column[]} columns The board's columns, each with its effective `collapsed`.
 * @property {LaneView[]} lanes The lanes shown: all, or those with a card passing the filter.
 * @property {Row[]} rows
 * @property {Map<string, Card>} cards Every card on the board, filtered or not, by key.
 * @property {Map<string, string[]>} dependents Keys of the cards that depend on each key.
 * @property {number} shown Cards passing the filter.
 * @property {number} total Cards on the board.
 */

/**
 * Lays the board out as rows.
 *
 * - Columns keep the workflow's `collapsed` unless the person toggled them
 *   (`columnToggles`: the ids toggled).
 * - A lane is collapsed when its id is in `collapsedLanes`.
 * - An open lane has as many rows as its fullest cell, at least two (key and
 *   title, then progress). A collapsed lane has one row of counts. A collapsed
 *   column shows the cell's count on the lane's first row.
 * - With a filter, lanes without a matching card are left out.
 *
 * @param {Board} board
 * @param {{ collapsedLanes?: ReadonlySet<string>; columnToggles?: ReadonlySet<string>; filter?: Filter }} [options]
 * @returns {RowModel}
 */
export function buildRows(board, options = {}) {
  const collapsedLanes = options.collapsedLanes ?? new Set();
  const toggles = options.columnToggles ?? new Set();
  const filter = options.filter ?? parseFilter("");
  const filtering = !isFilterEmpty(filter);
  const columns = board.columns.map((c) => ({
    ...c,
    collapsed: toggles.has(c.id) ? !c.collapsed : c.collapsed,
  }));

  /** @type {Map<string, Card>} */
  const cards = new Map();
  /** @type {Map<string, string[]>} */
  const dependents = new Map();
  /** @type {LaneView[]} */
  const lanes = [];
  /** @type {Row[]} */
  const rows = [];
  let shown = 0;

  for (const lane of board.lanes) {
    /** @type {Record<string, Card[]>} */
    const cells = {};
    let count = 0;
    for (const column of columns) {
      const all = lane.cells[column.id] ?? [];
      for (const card of all) {
        cards.set(card.key, card);
        for (const dep of card.depends_on) {
          const list = dependents.get(dep);
          if (list) list.push(card.key);
          else dependents.set(dep, [card.key]);
        }
      }
      const visible = filtering ? all.filter((card) => matchesFilter(card, filter)) : all;
      cells[column.id] = visible;
      count += visible.length;
    }
    if (filtering && count === 0) continue;
    shown += count;
    const id = laneId(lane);
    /** @type {LaneView} */
    const view = { id, lane, collapsed: collapsedLanes.has(id), cells, cards: count };
    lanes.push(view);

    if (view.collapsed) {
      rows.push({
        key: `${id}#0`,
        lane: view,
        line: 0,
        cells: columns.map((c) => ({ kind: "count", count: cells[c.id]?.length ?? 0 })),
      });
      continue;
    }
    let lines = 2;
    for (const column of columns) {
      if (!column.collapsed) lines = Math.max(lines, cells[column.id]?.length ?? 0);
    }
    for (let line = 0; line < lines; line++) {
      rows.push({
        key: `${id}#${line}`,
        lane: view,
        line,
        cells: columns.map((column) => {
          const cell = cells[column.id] ?? [];
          if (column.collapsed) {
            return line === 0 && cell.length > 0 ? { kind: "count", count: cell.length } : null;
          }
          const card = cell[line];
          return card === undefined ? null : { kind: "card", card };
        }),
      });
    }
  }
  return { columns, lanes, rows, cards, dependents, shown, total: cards.size };
}

// ── Geometry ──────────────────────────────────────────────────────────────────

/** Sizes in the px a script writes (logical pixels). */
export const SIZES = /** @type {const} */ ({
  /** Every row of the list. */
  row: 30,
  /** The column header above the list. */
  header: 30,
  /** The lane column on the left. */
  lane: 230,
  /** An open column at least. */
  column: 190,
  /** A collapsed column. */
  collapsedColumn: 52,
  /** Space around a card inside its cell. */
  gap: 3,
  /** The lines between lanes and between columns, and around a card and its badge. */
  line: 1,
  /** Space inside a card, left and right. */
  cardPadding: 6,
  /** The pull request badge's height. */
  prBadge: 18,
  /** Space inside the pull request badge, left and right. */
  prBadgePadding: 4,
  /** Space between a card's text and each badge that opens something. */
  badgeGap: 6,
  /** The least a card keeps for its glyph and key beside the badge. */
  cardStart: 76,
});

/** The text size of a card's badges. */
export const BADGE_TEXT = 10.5;

/**
 * The app's zoom from `settings()`; 1 when it is missing or not a positive
 * number.
 *
 * @param {unknown} settings
 * @returns {number}
 */
export function zoomOf(settings) {
  const zoom = Number(/** @type {{ zoom?: unknown } | null | undefined} */ (settings)?.zoom);
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

/**
 * A size or position from an event or `on_size_change` (window px) in the px
 * elements are written in.
 *
 * @template {Record<string, number>} T
 * @param {T} windowPx
 * @param {number} zoom
 * @returns {T}
 */
export function toWritten(windowPx, zoom) {
  return /** @type {T} */ (
    Object.fromEntries(Object.entries(windowPx).map(([k, v]) => [k, v / zoom]))
  );
}

/**
 * @typedef {object} Layout
 * @property {Geometry} geo
 * @property {number} height The board's area, header included (written px).
 * @property {number} listHeight The rows' part of it.
 * @property {boolean} scrollsDown Whether the rows are taller than their part.
 * @property {boolean} scrollsSideways Whether the board is wider than its area.
 */

/**
 * The board's layout in an area `body` window px large at `zoom`.
 *
 * @param {Column[]} columns
 * @param {number} rowCount
 * @param {{ width: number; height: number }} body In window px (`on_size_change`).
 * @param {number} zoom
 * @returns {Layout}
 */
export function layout(columns, rowCount, body, zoom) {
  const { width, height } = toWritten(body, zoom);
  const geo = geometry(columns, width);
  const listHeight = Math.max(0, height - SIZES.header);
  return {
    geo,
    height,
    listHeight,
    scrollsDown: rowCount * SIZES.row > listHeight,
    scrollsSideways: geo.width > width,
  };
}

/**
 * @typedef {object} ColumnBox
 * @property {Column} column
 * @property {number} x
 * @property {number} width
 */

/**
 * @typedef {object} Geometry
 * @property {ColumnBox[]} columns
 * @property {number} width The whole board, lane column included.
 */

/**
 * Where the columns go for a board `available` px wide: collapsed columns are
 * narrow, the others share what is left, at least {@link SIZES.column} each
 * (wider than `available` then: the board scrolls sideways).
 *
 * @param {Column[]} columns
 * @param {number} available
 * @returns {Geometry}
 */
export function geometry(columns, available) {
  const collapsed = columns.filter((c) => c.collapsed).length;
  const open = columns.length - collapsed;
  const rest = available - SIZES.lane - collapsed * SIZES.collapsedColumn;
  const openWidth = open === 0 ? 0 : Math.max(SIZES.column, Math.floor(rest / open));
  /** @type {ColumnBox[]} */
  const boxes = [];
  let x = SIZES.lane;
  for (const column of columns) {
    const width = column.collapsed ? SIZES.collapsedColumn : openWidth;
    boxes.push({ column, x, width });
    x += width;
  }
  return { columns: boxes, width: x };
}

/**
 * What is under the pointer in the list.
 *
 * @typedef {{ kind: "card"; card: Card; row: Row } | { kind: "lane"; row: Row } | { kind: "count"; column: Column; row: Row } | { kind: "empty"; row: Row }} Hit
 */

/**
 * The hit at `x`, `y` in the list's content (scroll offsets added), or null
 * below the last row or outside the board.
 *
 * @param {Row[]} rows
 * @param {Geometry} geo
 * @param {number} x
 * @param {number} y
 * @returns {Hit | null}
 */
export function hitTest(rows, geo, x, y) {
  if (x < 0 || y < 0 || x >= geo.width) return null;
  const row = rows[Math.floor(y / SIZES.row)];
  if (row === undefined) return null;
  if (x < SIZES.lane) return { kind: "lane", row };
  const index = geo.columns.findIndex((box) => x >= box.x && x < box.x + box.width);
  const cell = row.cells[index];
  const box = geo.columns[index];
  if (cell == null || box === undefined) return { kind: "empty", row };
  if (cell.kind === "count") return { kind: "count", column: box.column, row };
  return { kind: "card", card: cell.card, row };
}

/**
 * How wide a text of the badges' size is at most, in a monospaced font.
 *
 * @param {string} text
 */
const badgeTextWidth = (text) => Math.ceil(text.length * BADGE_TEXT * 0.64);

/**
 * How wide a card's pull request badge is drawn. Rows can't carry handlers,
 * so the pointer is matched against the badge's place, which must be known
 * without measuring: the badge is as wide as this says, whatever the font.
 * The estimate is wide enough for a monospaced font; on a narrow card the
 * badge's text is truncated.
 *
 * @param {string} text
 * @param {ColumnBox} box The card's column.
 */
export function prBadgeWidth(text, box) {
  return Math.max(0, Math.min(badgeTextWidth(text) + BADGE_ROOM, badgeSpace(box)));
}

/** What a badge is wider than its text, padding and lines included. */
const BADGE_ROOM = 16;

/** The room for badges in a card of a column, beside its glyph and key. @param {ColumnBox} box */
function badgeSpace(box) {
  const inner = box.width - SIZES.line - 2 * SIZES.gap - 2 * SIZES.line - 2 * SIZES.cardPadding;
  return inner - SIZES.cardStart;
}

/**
 * A card's pull request badge as it is drawn in its column, and where the
 * pointer finds it: `conflict` or `blocked` is never cut off. Where the whole
 * text has no room, the state goes first, then the checks, then the number;
 * the hover line has them all.
 *
 * @param {Card} card
 * @param {ColumnBox} box The card's column.
 * @returns {(PrBadge & { width: number }) | null}
 */
export function prBadgeIn(card, box) {
  const badge = prBadge(card);
  if (badge === null || card.pr == null) return null;
  const { number, checks } = card.pr;
  const stuck = obstacle(card.pr);
  const texts = [badge.text];
  if (stuck !== null) {
    if (checks !== null) texts.push(`#${number} ${CHECK_GLYPHS[checks]} ${stuck}`);
    texts.push(`#${number} ${stuck}`, stuck);
  }
  const fits = (/** @type {string} */ text) =>
    badgeTextWidth(text) <= prBadgeWidth(text, box) - 2 * (SIZES.prBadgePadding + SIZES.line);
  const text = texts.find(fits) ?? /** @type {string} */ (texts.at(-1));
  return { ...badge, text, width: prBadgeWidth(text, box) };
}

/**
 * A card's issue badge in a linked project (§3.1 Level 2), marked while a
 * field waits on a conflict (§14.5). Clicking it opens the issue.
 *
 * @param {Card} card
 * @returns {(Badge & { url: string }) | null}
 */
export function cardIssueBadge(card) {
  const badge = issueBadge(card.issue);
  if (badge === null) return null;
  const { text, tip, url, conflict } = badge;
  return { text, tip, url, colour: conflict ? "blocked" : "muted" };
}

/**
 * @typedef {Badge & { url: string; width: number; kind: "pr" | "issue" }} LinkBadge
 */

/**
 * The badges at a card's right end that open something, as they are drawn in
 * its column, from the left: the issue's, then the pull request's. On a
 * column too narrow for both beside the card's key, the pull request's text
 * gets shorter first (`prBadgeIn`); an issue badge that still has no room is
 * left out, and the hover line has it.
 *
 * @param {Card} card
 * @param {ColumnBox} box The card's column.
 * @returns {LinkBadge[]}
 */
export function linkBadges(card, box) {
  const issue = cardIssueBadge(card);
  const wanted = issue === null ? 0 : badgeTextWidth(issue.text) + BADGE_ROOM;
  if (issue === null || wanted > badgeSpace(box)) {
    const pr = prBadgeIn(card, box);
    return pr === null ? [] : [{ ...pr, kind: "pr" }];
  }
  /** @type {LinkBadge} */
  const first = { ...issue, width: wanted, kind: "issue" };
  const left = box.width - wanted - SIZES.badgeGap;
  const pr = prBadgeIn(card, { ...box, width: left });
  if (pr === null) return [first];
  // Not even its shortest text fits beside the issue: the issue gives way.
  const least = Math.min(badgeTextWidth(pr.text) + BADGE_ROOM, prBadgeWidth(pr.text, box));
  return pr.width < least
    ? linkBadges({ ...card, issue: null }, box)
    : [first, { ...pr, kind: "pr" }];
}

/**
 * The card whose pull request or issue badge is at `x`, `y` in the list's
 * content (scroll offsets added), with the address it opens; null anywhere
 * else. The badges are at the card's right end, in the middle of its height.
 *
 * @param {Row[]} rows
 * @param {Geometry} geo
 * @param {number} x
 * @param {number} y
 * @returns {{ key: string; url: string; kind: "pr" | "issue" } | null}
 */
export function linkBadgeAt(rows, geo, x, y) {
  const hit = hitTest(rows, geo, x, y);
  if (hit?.kind !== "card") return null;
  const box = geo.columns.find((b) => x >= b.x && x < b.x + b.width);
  if (box === undefined) return null;
  // A lane's first row has a line on top, which its card gives up in height.
  const above = hit.row.line === 0 ? SIZES.line : 0;
  const top = above + (SIZES.row - above - SIZES.prBadge) / 2;
  const inRow = y % SIZES.row;
  if (inRow < top || inRow >= top + SIZES.prBadge) return null;
  // The cell's right line, then the card's margin, line and padding.
  let right = box.x + box.width - SIZES.line - SIZES.gap - SIZES.line - SIZES.cardPadding;
  for (const badge of linkBadges(hit.card, box).toReversed()) {
    if (x >= right - badge.width && x < right) {
      return { key: hit.card.key, url: badge.url, kind: badge.kind };
    }
    right -= badge.width + SIZES.badgeGap;
  }
  return null;
}

// ── Hovering ──────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Highlight
 * @property {string | null} hovered
 * @property {Set<string>} dependencies What the hovered card depends on.
 * @property {Set<string>} dependents What depends on it.
 */

/**
 * The cards to highlight while `key` is hovered (§3.1 Level 2): its
 * dependencies and its dependents.
 *
 * @param {RowModel} model
 * @param {string | null} key
 * @returns {Highlight}
 */
export function highlight(model, key) {
  const card = key === null ? undefined : model.cards.get(key);
  if (key === null || card === undefined) {
    return { hovered: null, dependencies: new Set(), dependents: new Set() };
  }
  return {
    hovered: key,
    dependencies: new Set(card.depends_on),
    dependents: new Set(model.dependents.get(key) ?? []),
  };
}

/**
 * The status line for a hovered card: its full title, what it waits for and
 * what waits for it.
 *
 * @param {RowModel} model
 * @param {string} key
 * @param {Date} now
 */
export function describeCard(model, key, now) {
  const card = model.cards.get(key);
  if (card === undefined) return "";
  const parts = [`${card.key}  ${card.title}`];
  if (card.depends_on.length > 0) {
    const waiting = new Set(card.waiting_for);
    const deps = card.depends_on.map((k) => (waiting.has(k) ? `${k} ⛔` : k));
    parts.push(`needs ${deps.join(", ")}`);
  }
  const dependents = model.dependents.get(key) ?? [];
  if (dependents.length > 0) parts.push(`needed by ${dependents.join(", ")}`);
  for (const badge of badges(card, now)) parts.push(badge.tip);
  const pr = prBadge(card);
  if (pr !== null) parts.push(pr.tip);
  const issue = cardIssueBadge(card);
  if (issue !== null) parts.push(issue.tip);
  return parts.join("  ·  ");
}

/**
 * A lane's progress as text: `3/7`, or `–` with nothing counted.
 *
 * @param {Progress} progress
 */
export function progressText(progress) {
  return progress.total === 0 ? "–" : `${progress.done}/${progress.total}`;
}

/** @param {Progress} progress */
export function progressFill(progress) {
  return progress.total === 0 ? 0 : progress.done / progress.total;
}

// ── Projects ──────────────────────────────────────────────────────────────────

/**
 * The project to show: the one in props if it is a non-empty string,
 * otherwise none, and the view lists the projects to pick from (D53).
 *
 * @param {unknown} props
 * @returns {string | null}
 */
export function projectFromProps(props) {
  const project = /** @type {{ project?: unknown } | null | undefined} */ (props)?.project;
  return typeof project === "string" && project !== "" ? project : null;
}

/**
 * Which view `props` ask for: the board, the project's schedules
 * (`view: "schedules"`) or its chat (`view: "chat"`, or `{chat}` for one chat).
 *
 * @param {unknown} props
 * @returns {"board" | "schedules" | "chat"}
 */
export function viewFromProps(props) {
  const view = /** @type {{ view?: unknown } | null | undefined} */ (props)?.view;
  if (view === "chat" || chatFromProps(props) !== null) return "chat";
  return view === "schedules" ? "schedules" : "board";
}

/**
 * The chat `props` ask for (`{chat: "<id>"}`), or null.
 *
 * @param {unknown} props
 * @returns {string | null}
 */
export function chatFromProps(props) {
  const chat = /** @type {{ chat?: unknown } | null | undefined} */ (props)?.chat;
  return typeof chat === "string" && chat !== "" ? chat : null;
}

/**
 * The shared value (`shared()`) with a project's collapsed lanes. Shared
 * between every board view of the project, whatever its props (a view's
 * `localStorage` is shared only with views of the same props), and kept
 * across restarts.
 *
 * @param {string} slug
 */
export function collapsedKey(slug) {
  return `herdr-board.collapsed-lanes:${slug}`;
}

/**
 * The collapsed lanes in a shared value: a list of lane ids; anything else
 * reads as none.
 *
 * @param {unknown} value
 * @returns {Set<string>}
 */
export function readCollapsed(value) {
  return new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
}

/**
 * A stable signature of the collapsed lanes in a shared value: the sorted
 * lane ids. The app's `shared()` hands out a new copy on every call, so a
 * change is seen by comparing signatures, never values.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function collapsedSignature(value) {
  return JSON.stringify([...readCollapsed(value)].sort());
}

/**
 * What a board view read its collapsed lanes from: the project and the
 * signature of the shared value.
 *
 * @typedef {{ slug: string | null; signature: string }} CollapsedSource
 */

/**
 * The collapsed lanes to load when the project or the shared value changed
 * since `last`; null when nothing changed, so a render doesn't rebuild rows.
 *
 * @param {CollapsedSource | null} last
 * @param {string | null} slug
 * @param {unknown} value
 * @returns {{ source: CollapsedSource; lanes: Set<string> } | null}
 */
export function collapsedChange(last, slug, value) {
  const signature = collapsedSignature(value);
  if (last !== null && last.slug === slug && last.signature === signature) return null;
  return { source: { slug, signature }, lanes: readCollapsed(value) };
}

/** @param {string} slug */
export function boardPath(slug) {
  return `/v1/projects/${encodeURIComponent(slug)}/board`;
}

/**
 * The project's inbox (`GET /v1/inbox?project=`), followed only for the
 * notices that warn on cards (§7.3, `node_warning`): inbox changes carry no
 * project, so the board reloads only when this project's notices change,
 * not on every inbox change of every project.
 *
 * @param {string} slug
 */
export function inboxPath(slug) {
  return `/v1/inbox?project=${encodeURIComponent(slug)}`;
}

/**
 * What of the project's inbox the board shows: its `agent_stopped` items
 * (the "node unreachable" notices are among them), as text to compare; null
 * before the inbox has loaded.
 *
 * @param {unknown} inbox The answer of {@link inboxPath}.
 * @returns {string | null}
 */
export function cardNoticesKey(inbox) {
  const items = /** @type {{ items?: unknown } | null | undefined} */ (inbox)?.items;
  if (!Array.isArray(items)) return null;
  return items
    .filter((i) => i?.kind === "agent_stopped")
    .map((i) => `${i.ticket ?? ""}\t${i.reason ?? ""}`)
    .sort()
    .join("\n");
}

/**
 * Whether a feed change concerns the board of `slug`: one naming the
 * project (tickets, runs, the workflow).
 *
 * @param {{ kind: string; project?: string }} change
 * @param {string | null} slug
 */
export function affectsBoard(change, slug) {
  return "project" in change && change.project === slug;
}

/**
 * Whether a feed change may change the card notices: any inbox change
 * (inbox changes carry no project, {@link inboxPath}).
 *
 * @param {{ kind: string }} change
 */
export function affectsNotices(change) {
  return change.kind === "inbox";
}

/**
 * Follows the project's card notices for the board view: after each load
 * of {@link inboxPath}, says whether the board must be read again. The
 * first load only remembers them, since the board loads with them; so does
 * the first after {@link CardNotices.forget} (another project).
 */
export class CardNotices {
  constructor() {
    /** @type {string | null} The notices the board was last read with ({@link cardNoticesKey}). */
    this.key = null;
  }

  /**
   * @param {unknown} inbox The answer of {@link inboxPath}, or undefined before it loads.
   * @returns {boolean} Whether the board must be read again.
   */
  changed(inbox) {
    const key = cardNoticesKey(inbox);
    if (key === null || key === this.key) return false;
    const first = this.key === null;
    this.key = key;
    return !first;
  }

  /** Another project: its notices are new. */
  forget() {
    this.key = null;
  }
}
