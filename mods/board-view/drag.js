// @ts-check
/**
 * Dragging a card to another column (§3.1 Level 2), without the app: when a
 * press becomes a drag, which column the pointer is over, which columns are
 * valid targets (from `GET /v1/tickets/:key/transitions`), what a drop does,
 * and the requests to the engine. `main.js` draws it. It imports only
 * `board.js`, so it runs under `bun test`.
 *
 * Nothing here changes the board. A drop asks the engine for the transition
 * (`POST /v1/tickets/:key/transition`); the card moves only when the board is
 * read again after the engine made the move. While the request is out the
 * card stays where it was, faded, with its ghost over the target; a rejected
 * move sends the ghost back to the card (it springs back) and a toast says
 * why.
 *
 * Positions are written px against the list's area (`board-hit`): `x` from
 * the board's left edge (the area scrolls sideways with the board), `y` from
 * the top of the rows' visible part, so the header is at negative `y`.
 */

import { SIZES } from "./board.js";

/** @typedef {import("./board.js").Card} Card */
/** @typedef {import("./board.js").Geometry} Geometry */
/** @typedef {import("./board.js").Row} Row */

/** How far, in written px, a press moves before it is a drag (a click otherwise). */
export const DRAG_THRESHOLD = 4;

/** How long the ghost takes to spring back, in ms. */
export const SPRING_MS = 220;

/**
 * Why a transition is or isn't allowed (§13.3), as the core gives it.
 *
 * @typedef {{ code: string; message: string; guard?: string }} Reason
 */

/**
 * One target of `GET /v1/tickets/:key/transitions`.
 *
 * @typedef {{ to: string; allowed: boolean; reasons?: Reason[] }} TargetCheck
 */

/**
 * @typedef {{ x: number; y: number }} Point
 */

/**
 * A drag, from the press to the engine's answer.
 *
 * - `pressed`: the button is down on a card, not yet moved far enough.
 * - `dragging`: the ghost follows the pointer.
 * - `moving`: dropped on another column; the engine's answer is awaited.
 * - `returning`: the engine said no (or the drop was nowhere); the ghost
 *   springs back to the card.
 *
 * @typedef {object} Drag
 * @property {"pressed" | "dragging" | "moving" | "returning"} phase
 * @property {Card} card
 * @property {string} from The column (state) the card is in.
 * @property {Point} press Where the button went down.
 * @property {Point} pointer Where the pointer is now.
 * @property {Point} origin The card's top left corner when pressed.
 * @property {number} scrollY The list's scroll offset when pressed; `origin` is where the card was then.
 * @property {{ width: number; height: number }} size The card's size.
 * @property {Map<string, TargetCheck> | null} targets By state id; null until loaded (or when they couldn't be).
 * @property {string | null} over The column under the pointer, null outside the board's columns.
 * @property {Point} ghost Where the ghost's top left corner is drawn.
 */

/**
 * The index of the column at `x`, or -1 left of the columns (the lanes) or
 * past the last one.
 *
 * @param {Geometry} geo
 * @param {number} x
 */
export function columnIndexAt(geo, x) {
  return geo.columns.findIndex((box) => x >= box.x && x < box.x + box.width);
}

/**
 * A press at `point` (`scrollY`: the list's scroll offset): a drag in its
 * `pressed` phase when it is on a card, otherwise null.
 *
 * @param {Row[]} rows
 * @param {Geometry} geo
 * @param {Point} point
 * @param {number} scrollY
 * @returns {Drag | null}
 */
export function press(rows, geo, point, scrollY) {
  const contentY = point.y + scrollY;
  if (point.y < 0 || contentY < 0) return null;
  const rowIndex = Math.floor(contentY / SIZES.row);
  const row = rows[rowIndex];
  const index = columnIndexAt(geo, point.x);
  const box = geo.columns[index];
  const cell = row?.cells[index];
  if (box === undefined || cell == null || cell.kind !== "card") return null;
  const origin = { x: box.x + SIZES.gap, y: rowIndex * SIZES.row - scrollY + SIZES.gap };
  return {
    phase: "pressed",
    card: cell.card,
    from: box.column.id,
    press: point,
    pointer: point,
    origin,
    scrollY,
    size: { width: box.width - 2 * SIZES.gap, height: SIZES.row - 2 * SIZES.gap },
    targets: null,
    over: box.column.id,
    ghost: origin,
  };
}

/**
 * The column a drop at `point` lands on: any height over the header or the
 * rows, as long as it is over a column; null outside.
 *
 * @param {Geometry} geo
 * @param {Point} point
 * @param {number} listHeight The rows' visible part, in written px.
 * @returns {string | null}
 */
export function columnAt(geo, point, listHeight) {
  if (point.y < -SIZES.header || point.y >= listHeight) return null;
  return geo.columns[columnIndexAt(geo, point.x)]?.column.id ?? null;
}

/**
 * The pointer moved to `point`. A pressed card becomes a drag once the
 * pointer is {@link DRAG_THRESHOLD} px away; `started` is true on that move
 * (the caller then loads the targets).
 *
 * @param {Drag} drag
 * @param {Point} point
 * @param {Geometry} geo
 * @param {number} listHeight
 * @returns {{ drag: Drag; started: boolean }}
 */
export function movePointer(drag, point, geo, listHeight) {
  if (drag.phase !== "pressed" && drag.phase !== "dragging") return { drag, started: false };
  const far = Math.hypot(point.x - drag.press.x, point.y - drag.press.y) >= DRAG_THRESHOLD;
  if (drag.phase === "pressed" && !far)
    return { drag: { ...drag, pointer: point }, started: false };
  const ghost = {
    x: drag.origin.x + point.x - drag.press.x,
    y: drag.origin.y + point.y - drag.press.y,
  };
  return {
    drag: {
      ...drag,
      phase: "dragging",
      pointer: point,
      ghost,
      over: columnAt(geo, point, listHeight),
    },
    started: drag.phase === "pressed",
  };
}

/**
 * How a column looks while a card is dragged:
 *
 * - `origin`: the card's own column.
 * - `allowed`: the engine allows the move now.
 * - `invalid`: it doesn't; drawn dimmed.
 * - `unknown`: the targets aren't loaded (yet).
 *
 * Outside a drag (or before the press became one) every column is `none`.
 *
 * @param {Drag | null} drag
 * @param {string} columnId
 * @returns {"none" | "origin" | "allowed" | "invalid" | "unknown"}
 */
export function targetState(drag, columnId) {
  if (drag === null || drag.phase !== "dragging") return "none";
  if (columnId === drag.from) return "origin";
  const check = drag.targets?.get(columnId);
  if (check === undefined) return drag.targets === null ? "unknown" : "invalid";
  return check.allowed ? "allowed" : "invalid";
}

/**
 * What the button's release does:
 *
 * - `click`: it never became a drag.
 * - `cancel`: dropped on its own column or outside the columns; nothing is
 *   asked of the engine.
 * - `move`: ask the engine to move the card to `to`. Dimmed targets are asked
 *   too: the engine decides (and says why not).
 *
 * @param {Drag} drag
 * @returns {{ kind: "click" } | { kind: "cancel" } | { kind: "move"; to: string }}
 */
export function dropAction(drag) {
  if (drag.phase === "pressed") return { kind: "click" };
  if (drag.phase !== "dragging" || drag.over === null || drag.over === drag.from) {
    return { kind: "cancel" };
  }
  return { kind: "move", to: drag.over };
}

/**
 * The drag after a drop asking for `to`: the ghost stays over the target
 * while the engine answers.
 *
 * @param {Drag} drag
 * @returns {Drag}
 */
export function dropped(drag) {
  return { ...drag, phase: "moving" };
}

/**
 * The drag springing back, in two steps so the app animates it: first the
 * ghost, where it is, starts to animate its position (`springBack`), then,
 * one frame later, it is sent to the card's place (`homeward`).
 *
 * @param {Drag} drag
 * @returns {Drag}
 */
export function springBack(drag) {
  return { ...drag, phase: "returning", over: null };
}

/**
 * @param {Drag} drag
 * @param {number} [scrollY] The list's scroll offset now: the list may have scrolled during the drag.
 * @returns {Drag}
 */
export function homeward(drag, scrollY = drag.scrollY) {
  return { ...drag, ghost: cardPlace(drag, scrollY) };
}

/**
 * Where the dragged card is drawn now, with the list scrolled to `scrollY`
 * (it may have scrolled since the press).
 *
 * @param {Drag} drag
 * @param {number} scrollY
 * @returns {Point}
 */
export function cardPlace(drag, scrollY) {
  return { x: drag.origin.x, y: drag.origin.y + drag.scrollY - scrollY };
}

// ── The engine ───────────────────────────────────────────────────────────────

/**
 * A client that calls the API; the board client (`lib/board-client.js`) is one.
 *
 * @typedef {{ request(method: string, path: string, body?: unknown): Promise<unknown> }} Requester
 */

/** @param {string} key */
function ticketPath(key) {
  return `/v1/tickets/${encodeURIComponent(key)}`;
}

/**
 * The targets of `GET /v1/tickets/:key/transitions`, by state id.
 *
 * @param {unknown} value
 * @returns {Map<string, TargetCheck>}
 */
export function parseTargets(value) {
  /** @type {Map<string, TargetCheck>} */
  const targets = new Map();
  const list = /** @type {{ transitions?: unknown } | null} */ (value)?.transitions;
  if (!Array.isArray(list)) return targets;
  for (const item of list) {
    if (typeof item?.to !== "string") continue;
    targets.set(item.to, {
      to: item.to,
      allowed: item.allowed === true,
      ...(Array.isArray(item.reasons) ? { reasons: item.reasons } : {}),
    });
  }
  return targets;
}

/**
 * Where the person may move `key` now.
 *
 * @param {Requester} client
 * @param {string} key
 * @returns {Promise<Map<string, TargetCheck>>}
 */
export async function loadTargets(client, key) {
  return parseTargets(await client.request("GET", `${ticketPath(key)}/transitions`));
}

/**
 * Asks the engine to move `key` to `to`, as the person. Resolves with
 * `{ ok: true }` once the engine made the move, with the `warning` its answer
 * carries, if any (§8.5), otherwise with why not.
 *
 * @param {Requester} client
 * @param {string} key
 * @param {string} to
 * @returns {Promise<{ ok: true; warning?: string } | { ok: false; message: string }>}
 */
export async function requestMove(client, key, to) {
  try {
    const answer = /** @type {{ warnings?: { message: string }[] } | null} */ (
      await client.request("POST", `${ticketPath(key)}/transition`, { to })
    );
    const warnings = answer?.warnings ?? [];
    if (warnings.length === 0) return { ok: true };
    return { ok: true, warning: warnings.map((w) => w.message).join("; ") };
  } catch (error) {
    return { ok: false, message: rejectionText(error) };
  }
}

/**
 * Why the engine refused a move, for the toast: the reasons of a
 * `transition_rejected` (§13.3), otherwise the error's message.
 *
 * @param {unknown} error
 */
export function rejectionText(error) {
  const details = /** @type {{ details?: { reasons?: unknown } } | null} */ (error)?.details;
  const reasons = Array.isArray(details?.reasons) ? details.reasons : [];
  const messages = reasons
    .map((r) => (typeof r?.message === "string" ? r.message : null))
    .filter((m) => m !== null && m !== "");
  if (messages.length > 0) return [...new Set(messages)].join("; ");
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why a column is dimmed, for the status line while dragging over it.
 *
 * @param {Drag} drag
 * @param {string} columnId
 * @returns {string | null}
 */
export function targetReason(drag, columnId) {
  const check = drag.targets?.get(columnId);
  if (check === undefined || check.allowed) return null;
  const messages = (check.reasons ?? []).map((r) => r.message).filter((m) => m !== "");
  return messages.length > 0 ? [...new Set(messages)].join("; ") : "not allowed";
}
