// @ts-check
/**
 * The workflow editor (§3.1, Workflow editor) without the app: loading the
 * editor from the engine's answers, the canvas geometry (boxes, arrows,
 * hit tests), the pointer gestures (moving a box, drawing a transition,
 * selecting), the side panel's toggles, saving and closing. `main.js` draws
 * it. It imports only `lib/`, so it runs under `bun test`.
 *
 * The edit operations and validation are the shared model in
 * `lib/workflow-editor.js` (bundled from `packages/core/workflow`).
 *
 * Positions are written px on the canvas, from its top left.
 */

import { ACTOR_LETTERS, ANY_STATE, STATE_CATEGORIES } from "./lib/contract.js";
import {
  canSave,
  createEditor,
  editorGraph,
  saveBody,
  WORKFLOW_LAYOUT_GRID,
} from "./lib/workflow-editor.js";

/** @typedef {import("./lib/workflow-editor.js").WorkflowEditor} WorkflowEditor */
/** @typedef {import("./lib/workflow-editor.js").WorkflowGraph} WorkflowGraph */
/** @typedef {import("./lib/workflow-editor.js").WorkflowBox} WorkflowBox */
/** @typedef {import("./lib/workflow-editor.js").Position} Point */
/** @typedef {import("./lib/contract.js").Workflow} Workflow */
/** @typedef {import("./lib/contract.js").Effect} Effect */
/** @typedef {import("./lib/contract.js").Actor} Actor */
/** @typedef {import("./lib/contract.js").Guard} Guard */
/** @typedef {import("./lib/contract.js").StateCategory} StateCategory */

/** The mod's folder name, as tabs and the board's toolbar open it. */
export const WORKFLOW_MOD = "board-workflow";

/** The theme colour of each category's boxes. */
export const CATEGORY_COLOURS = /** @type {const} */ ({
  todo: "idle",
  active: "working",
  review: "accent",
  done: "done",
  cancelled: "dim",
});

export const CATEGORIES = STATE_CATEGORIES;
export const ACTOR_NAMES = /** @type {const} */ ({
  human: "Human",
  agent: "Agent",
  system: "System",
});
export const ACTOR_ORDER = /** @type {Actor[]} */ (Object.keys(ACTOR_LETTERS));

/** Margin around the boxes on the canvas, and room for new boxes. */
export const CANVAS_MARGIN = 160;
/** How close to a box's border a press starts drawing a transition, in px. */
export const EDGE = 10;
/** How far a press moves before it is a drag, in px. */
export const DRAG_THRESHOLD = 4;
/** How close to an arrow a click selects it, in px. */
export const ARROW_HIT = 6;
/** Moved boxes snap to this grid, in px. */
export const SNAP = 10;
/** How far apart arrows between the same two boxes run, in px. */
export const ARROW_SPREAD = 14;
/** How long the stub of a `*` (any state) arrow is, in px. */
export const ANY_STUB = 44;
/** The arrow head's length and half width, in px. */
export const HEAD = { length: 10, width: 5 };

// ── Props and paths ───────────────────────────────────────────────────────────

/** @param {unknown} p */
export function projectFromProps(p) {
  const value = /** @type {{ project?: unknown } | null | undefined} */ (p)?.project;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** @param {string} slug */
export const workflowPath = (slug) => `/v1/projects/${encodeURIComponent(slug)}/workflow`;
/** @param {string} slug */
export const ticketsPath = (slug) => `/v1/projects/${encodeURIComponent(slug)}/tickets`;
/** @param {string} slug */
export const schedulesPath = (slug) => `/v1/projects/${encodeURIComponent(slug)}/schedules`;

// ── Loading ───────────────────────────────────────────────────────────────────

/**
 * @typedef {object} WorkflowView `GET /v1/projects/:slug/workflow` (§13.3).
 * @property {string} project
 * @property {Workflow} workflow
 * @property {boolean} customised
 * @property {boolean} global
 * @property {string[]} [profiles]
 */

/**
 * How many tickets are in each state, from `GET /v1/projects/:slug/tickets`.
 *
 * @param {{ tickets?: { status: string }[] } | undefined} list
 * @returns {Record<string, number>}
 */
export function ticketCounts(list) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const ticket of list?.tickets ?? [])
    counts[ticket.status] = (counts[ticket.status] ?? 0) + 1;
  return counts;
}

/**
 * What refers to states by id outside the workflow: each schedule's
 * `spawn_into` (§5.5), from `GET /v1/projects/:slug/schedules`.
 *
 * @param {{ schedules?: { id: string; spawn_into?: string }[] } | undefined} list
 * @returns {Record<string, string[]>}
 */
export function scheduleReferences(list) {
  /** @type {Record<string, string[]>} */
  const references = {};
  for (const schedule of list?.schedules ?? []) {
    const state = schedule.spawn_into;
    if (typeof state !== "string") continue;
    references[state] = [...(references[state] ?? []), `schedule ${schedule.id}`];
  }
  return references;
}

/**
 * The profile names effects can use: the engine's list, else the ones the
 * workflow's effects already name (an older engine).
 *
 * @param {WorkflowView} view
 */
export function profilesOf(view) {
  if (Array.isArray(view.profiles)) return [...view.profiles];
  const names = new Set();
  for (const state of view.workflow.states) {
    for (const effect of state.on_enter ?? []) if ("profile" in effect) names.add(effect.profile);
  }
  return [...names].sort();
}

/**
 * A new editor of the project's effective workflow.
 *
 * @param {WorkflowView} view
 * @param {Record<string, number>} tickets
 * @param {Record<string, string[]>} references
 * @returns {WorkflowEditor}
 */
export function loadEditor(view, tickets, references) {
  return createEditor(view.workflow, { profiles: profilesOf(view), tickets, references });
}

/**
 * What a save would send, as text: an editor with unsaved changes differs
 * from the one it was loaded as.
 *
 * @param {WorkflowEditor} editor
 */
export function signature(editor) {
  return JSON.stringify(saveBody(editor));
}

/**
 * @param {WorkflowEditor} editor
 * @param {string} baseline The {@link signature} of the editor as loaded or last saved.
 */
export function isDirty(editor, baseline) {
  return signature(editor) !== baseline;
}

/**
 * Why Save is disabled, or null when it is enabled.
 *
 * @param {{ editor: WorkflowEditor; baseline: string; customised: boolean; saving: boolean }} s
 */
export function saveBlocker(s) {
  if (!s.customised) return "The default workflow is read-only: Customise for this project";
  if (s.saving) return "Saving…";
  if (!canSave(s.editor)) return "Fix the problems first";
  if (!isDirty(s.editor, s.baseline)) return "No changes";
  return null;
}

/**
 * The messages of a refused save: the engine's problems (§13.3), each with
 * the field it names, or the error's message.
 *
 * @param {unknown} error
 * @returns {string[]}
 */
export function saveProblems(error) {
  const e = /** @type {{ message?: string; details?: { problems?: unknown } } | null} */ (error);
  const problems = e?.details?.problems;
  if (Array.isArray(problems) && problems.length > 0) {
    return problems.map((p) => (p?.field ? `${p.field}: ${p.message}` : String(p?.message ?? p)));
  }
  return [e?.message ?? String(error)];
}

/**
 * The text of the moves a save makes (`moved` of the `PUT`), for its toast.
 *
 * @param {{ ticket: string; from: string; to: string }[] | undefined} moved
 */
export function movedText(moved) {
  if (!moved || moved.length === 0) return null;
  const keys = moved.map((m) => m.ticket);
  const shown =
    keys.length > 4
      ? `${keys.slice(0, 4).join(", ")} and ${keys.length - 4} more`
      : keys.join(", ");
  return `Moved ${moved.length} ticket${moved.length === 1 ? "" : "s"} out of deleted states: ${shown}`;
}

// ── Canvas geometry ───────────────────────────────────────────────────────────

/**
 * The canvas size: the boxes and a margin, at least `min` (the visible area).
 *
 * @param {WorkflowGraph} graph
 * @param {{ width: number; height: number }} [min]
 */
export function canvasSize(graph, min = { width: 0, height: 0 }) {
  let width = 0;
  let height = 0;
  for (const box of graph.boxes) {
    width = Math.max(width, box.x + box.width);
    height = Math.max(height, box.y + box.height);
  }
  return {
    width: Math.max(min.width, width + CANVAS_MARGIN),
    height: Math.max(min.height, height + CANVAS_MARGIN),
  };
}

/** @param {WorkflowBox} box */
export function centre(box) {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Where the line from the box's centre towards `to` leaves the box.
 *
 * @param {WorkflowBox} box
 * @param {Point} to
 */
export function borderPoint(box, to) {
  const c = centre(box);
  const dx = to.x - c.x;
  const dy = to.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const sx = dx === 0 ? Infinity : box.width / 2 / Math.abs(dx);
  const sy = dy === 0 ? Infinity : box.height / 2 / Math.abs(dy);
  const s = Math.min(sx, sy);
  return { x: c.x + dx * s, y: c.y + dy * s };
}

/**
 * @typedef {object} ArrowShape
 * @property {number} index The transition's index.
 * @property {Point} start
 * @property {Point} end Where the head's tip is.
 * @property {Point} label Where the label goes (the middle, beside the line).
 * @property {Point[]} head The head's triangle.
 */

/**
 * Where each arrow runs: from border to border of its boxes, arrows between
 * the same two boxes side by side; a `*` arrow is a stub coming down into
 * its target. Arrows whose ends don't exist are left out.
 *
 * @param {WorkflowGraph} graph
 * @returns {ArrowShape[]}
 */
export function arrowShapes(graph) {
  const boxes = new Map(graph.boxes.map((b) => [b.id, b]));
  /** @type {Map<string, number[]>} */
  const pairs = new Map();
  for (const arrow of graph.arrows) {
    if (arrow.from === ANY_STATE) continue;
    const key = [arrow.from, arrow.to].sort().join("\u0000");
    const list = pairs.get(key) ?? [];
    list.push(arrow.index);
    pairs.set(key, list);
  }
  /** @type {ArrowShape[]} */
  const shapes = [];
  for (const arrow of graph.arrows) {
    const target = boxes.get(arrow.to);
    if (!target) continue;
    if (arrow.from === ANY_STATE) {
      const c = centre(target);
      const start = { x: c.x, y: target.y - ANY_STUB };
      const end = { x: c.x, y: target.y };
      shapes.push(shape(arrow.index, start, end));
      continue;
    }
    const source = boxes.get(arrow.from);
    if (!source) continue;
    const key = [arrow.from, arrow.to].sort().join("\u0000");
    const group = pairs.get(key) ?? [arrow.index];
    const slot = group.indexOf(arrow.index) - (group.length - 1) / 2;
    // Every arrow of a pair is shifted along the normal of one direction
    // (the ids' sorted order), so a → b and b → a run side by side.
    const [first, second] = [arrow.from, arrow.to].sort();
    const p = centre(/** @type {WorkflowBox} */ (boxes.get(first ?? "")));
    const q = centre(/** @type {WorkflowBox} */ (boxes.get(second ?? "")));
    const length = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    const offset = slot * ARROW_SPREAD;
    const dx = (-(q.y - p.y) / length) * offset;
    const dy = ((q.x - p.x) / length) * offset;
    const a = centre(source);
    const b = centre(target);
    const from = { x: a.x + dx, y: a.y + dy };
    const to = { x: b.x + dx, y: b.y + dy };
    const start = borderPoint({ ...source, x: source.x + dx, y: source.y + dy }, to);
    const end = borderPoint({ ...target, x: target.x + dx, y: target.y + dy }, from);
    shapes.push(shape(arrow.index, start, end));
  }
  return shapes;
}

/**
 * @param {number} index
 * @param {Point} start
 * @param {Point} end
 * @returns {ArrowShape}
 */
function shape(index, start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  const base = { x: end.x - ux * HEAD.length, y: end.y - uy * HEAD.length };
  const head = [
    end,
    { x: base.x - uy * HEAD.width, y: base.y + ux * HEAD.width },
    { x: base.x + uy * HEAD.width, y: base.y - ux * HEAD.width },
  ];
  const label = { x: (start.x + end.x) / 2 - uy * 10, y: (start.y + end.y) / 2 + ux * 10 };
  return { index, start, end, label, head };
}

/**
 * The distance from `p` to the segment `a`–`b`.
 *
 * @param {Point} p
 * @param {Point} a
 * @param {Point} b
 */
export function segmentDistance(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length2 = dx * dx + dy * dy;
  const t =
    length2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * @typedef {{ kind: "box"; id: string; edge: boolean } | { kind: "arrow"; index: number }} Hit
 */

/**
 * What is under `p`: a box (and whether on its edge, where drawing a
 * transition starts), else an arrow; null on empty canvas. The topmost box
 * (last drawn) wins.
 *
 * @param {WorkflowGraph} graph
 * @param {ArrowShape[]} shapes
 * @param {Point} p
 * @returns {Hit | null}
 */
export function hitTest(graph, shapes, p) {
  for (let i = graph.boxes.length - 1; i >= 0; i--) {
    const box = /** @type {WorkflowBox} */ (graph.boxes[i]);
    const inside =
      p.x >= box.x - EDGE / 2 &&
      p.x <= box.x + box.width + EDGE / 2 &&
      p.y >= box.y - EDGE / 2 &&
      p.y <= box.y + box.height + EDGE / 2;
    if (!inside) continue;
    const edge =
      p.x < box.x + EDGE ||
      p.x > box.x + box.width - EDGE ||
      p.y < box.y + EDGE ||
      p.y > box.y + box.height - EDGE;
    return { kind: "box", id: box.id, edge };
  }
  let best = null;
  let bestDistance = ARROW_HIT;
  for (const s of shapes) {
    const d = segmentDistance(p, s.start, s.end);
    if (d <= bestDistance) {
      best = s.index;
      bestDistance = d;
    }
  }
  return best === null ? null : { kind: "arrow", index: best };
}

/**
 * Where a new state's box goes when added at `p` (a double-click): centred
 * on it, snapped, never off the canvas.
 *
 * @param {Point} p
 */
export function newBoxPosition(p) {
  const { width, height } = WORKFLOW_LAYOUT_GRID;
  return {
    x: snap(Math.max(0, p.x - width / 2)),
    y: snap(Math.max(0, p.y - height / 2)),
  };
}

/** @param {number} n */
export function snap(n) {
  return Math.round(n / SNAP) * SNAP;
}

// ── Gestures ──────────────────────────────────────────────────────────────────

/**
 * @typedef {{ kind: "state"; id: string } | { kind: "transition"; index: number }} Selection
 */

/**
 * A press on the canvas, until it is released.
 *
 * @typedef {{ kind: "move"; id: string; start: Point; origin: Point; position: Point; moved: boolean }
 *   | { kind: "connect"; from: string; start: Point; point: Point; moved: boolean }
 *   | { kind: "click"; hit: Hit | null; start: Point; moved: boolean }} Gesture
 */

/**
 * The button went down at `p`. In a read-only editor every press is a click
 * (it selects).
 *
 * @param {WorkflowGraph} graph
 * @param {ArrowShape[]} shapes
 * @param {Point} p
 * @param {boolean} editable
 * @returns {Gesture}
 */
export function pressAt(graph, shapes, p, editable) {
  const hit = hitTest(graph, shapes, p);
  if (!editable || hit === null || hit.kind === "arrow") {
    return { kind: "click", hit, start: p, moved: false };
  }
  if (hit.edge) return { kind: "connect", from: hit.id, start: p, point: p, moved: false };
  const box = graph.boxes.find((b) => b.id === hit.id);
  const origin = box ? { x: box.x, y: box.y } : { x: 0, y: 0 };
  return { kind: "move", id: hit.id, start: p, origin, position: origin, moved: false };
}

/**
 * The pointer moved to `p` with the button down.
 *
 * @param {Gesture} g
 * @param {Point} p
 * @returns {Gesture}
 */
export function moveTo(g, p) {
  const moved = g.moved || Math.hypot(p.x - g.start.x, p.y - g.start.y) >= DRAG_THRESHOLD;
  if (g.kind === "move") {
    const position = {
      x: Math.max(0, g.origin.x + p.x - g.start.x),
      y: Math.max(0, g.origin.y + p.y - g.start.y),
    };
    return { ...g, moved, position: moved ? position : g.origin };
  }
  if (g.kind === "connect") return { ...g, moved, point: p };
  return { ...g, moved };
}

/**
 * What a release at `p` does.
 *
 * @typedef {{ kind: "none" }
 *   | { kind: "select"; selection: Selection | null }
 *   | { kind: "move"; id: string; position: Point }
 *   | { kind: "connect"; from: string; to: string }
 *   | { kind: "refused"; message: string }} Release
 */

/**
 * @param {Gesture} g
 * @param {WorkflowGraph} graph
 * @param {ArrowShape[]} shapes
 * @param {Point} p
 * @returns {Release}
 */
export function releaseAt(g, graph, shapes, p) {
  const last = moveTo(g, p);
  if (last.kind === "move") {
    if (!last.moved) return { kind: "select", selection: { kind: "state", id: last.id } };
    return {
      kind: "move",
      id: last.id,
      position: { x: snap(last.position.x), y: snap(last.position.y) },
    };
  }
  if (last.kind === "connect") {
    const hit = hitTest(graph, shapes, p);
    const to = hit?.kind === "box" ? hit.id : null;
    if (!last.moved) return { kind: "select", selection: { kind: "state", id: last.from } };
    if (to === null) return { kind: "none" };
    if (to === last.from) {
      return { kind: "refused", message: "A transition can't go from a state to itself" };
    }
    return { kind: "connect", from: last.from, to };
  }
  if (last.moved) return { kind: "none" };
  const hit = last.hit;
  if (hit === null) return { kind: "select", selection: null };
  return {
    kind: "select",
    selection:
      hit.kind === "box" ? { kind: "state", id: hit.id } : { kind: "transition", index: hit.index },
  };
}

/**
 * The selection after an edit: a state's new id after a rename, nothing
 * when what was selected is gone.
 *
 * @param {Selection | null} selection
 * @param {WorkflowEditor} editor
 * @returns {Selection | null}
 */
export function keepSelection(selection, editor) {
  if (selection === null) return null;
  if (selection.kind === "state") {
    return editor.workflow.states.some((s) => s.id === selection.id) ? selection : null;
  }
  return editor.workflow.transitions[selection.index] ? selection : null;
}

// ── Side panel ────────────────────────────────────────────────────────────────

/**
 * Adds `item` to `list`, or removes it, keeping `order`.
 *
 * @template T
 * @param {readonly T[]} list
 * @param {T} item
 * @param {readonly T[]} order
 * @returns {T[]}
 */
export function toggle(list, item, order) {
  const set = new Set(list);
  if (set.has(item)) set.delete(item);
  else set.add(item);
  return order.filter((x) => set.has(x));
}

/**
 * The effects the side panel offers for a state: one per effect without a
 * profile, one per profile for `dispatch` and `review`.
 *
 * @param {readonly string[]} profiles
 * @returns {Effect[]}
 */
export function effectChoices(profiles) {
  /** @type {Effect[]} */
  const choices = [];
  for (const profile of profiles) choices.push({ effect: "dispatch", profile });
  for (const profile of profiles) choices.push({ effect: "review", profile });
  choices.push({ effect: "notify" }, { effect: "integrate" }, { effect: "cleanup" });
  return choices;
}

/** @param {Effect} effect */
export function effectLabel(effect) {
  return "profile" in effect ? `${effect.effect}: ${effect.profile}` : effect.effect;
}

/**
 * @param {readonly Effect[]} list
 * @param {Effect} effect
 */
export function hasEffect(list, effect) {
  return list.some((e) => effectLabel(e) === effectLabel(effect));
}

/**
 * Adds an effect to the end of a state's `on_enter`, or removes it.
 *
 * @param {readonly Effect[]} list
 * @param {Effect} effect
 * @returns {Effect[]}
 */
export function toggleEffect(list, effect) {
  if (hasEffect(list, effect)) return list.filter((e) => effectLabel(e) !== effectLabel(effect));
  return [...list, effect];
}

/**
 * The states a deleted state's tickets can go to: every other state.
 *
 * @param {WorkflowEditor} editor
 * @param {string} id
 */
export function moveTargets(editor, id) {
  return editor.workflow.states.filter((s) => s.id !== id);
}

/**
 * A transition's title in the side panel: `In progress → Agent review`.
 *
 * @param {WorkflowEditor} editor
 * @param {number} index
 */
export function transitionTitle(editor, index) {
  const t = editor.workflow.transitions[index];
  if (!t) return "";
  const name = (/** @type {string} */ id) =>
    id === ANY_STATE ? "Any state" : (editor.workflow.states.find((s) => s.id === id)?.name ?? id);
  return `${name(t.from)} → ${name(t.to)}`;
}

// ── Closing ───────────────────────────────────────────────────────────────────

/**
 * What the Close button (or Esc on the canvas) does: close at once without
 * unsaved changes, else ask inside the tab; a second press while asking
 * keeps editing.
 *
 * @param {{ dirty: boolean; asking: boolean }} s
 * @returns {"close" | "ask" | "keep-editing"}
 */
export function closeAction(s) {
  if (!s.dirty) return "close";
  return s.asking ? "keep-editing" : "ask";
}

/**
 * The tab to close for this view: the focused tab, when its focused pane is
 * this mod (the person just clicked in it). Null when that can't be told.
 *
 * @param {{ tab: string; pane: string | null } | null} focused
 * @param {{ pane: string; mod?: string; tab: string }[]} panes
 */
export function ownTab(focused, panes) {
  if (focused === null || focused.pane === null) return null;
  const pane = panes.find((p) => p.pane === focused.pane);
  return pane?.mod === WORKFLOW_MOD && pane.tab === focused.tab ? pane.tab : null;
}

/** The graph to draw. */
export { editorGraph };
