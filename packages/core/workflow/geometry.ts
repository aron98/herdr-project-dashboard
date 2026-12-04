/**
 * Where the workflow graph's boxes and arrows are drawn (§3.1, Workflow
 * editor): the canvas size, and each arrow's line, head and label place.
 * Pure; shared by the `board-workflow` mod's canvas and the web board's
 * read-only workflow page, so both draw the same picture.
 *
 * Positions are canvas units from the top left, as in `layout.ts`.
 */
import { ANY_STATE } from "../model/workflow-constants.ts";
import type { Position, WorkflowBox, WorkflowGraph } from "./layout.ts";

/** Margin around the boxes on the canvas, and room for new boxes. */
export const CANVAS_MARGIN = 160;
/** How far apart arrows between the same two boxes run. */
export const ARROW_SPREAD = 14;
/** How long the stub of a `*` (any state) arrow is. */
export const ANY_STUB = 44;
/** The arrow head's length and half width. */
export const HEAD = { length: 10, width: 5 } as const;

export interface ArrowShape {
  /** The transition's index in `transitions`. */
  index: number;
  start: Position;
  /** Where the head's tip is. */
  end: Position;
  /** Where the label goes: the middle, beside the line. */
  label: Position;
  /** The head's triangle, its tip first. */
  head: Position[];
}

/** The canvas size: the boxes and a margin, at least `min` (the visible area). */
export function canvasSize(
  graph: Pick<WorkflowGraph, "boxes">,
  min: { width: number; height: number } = { width: 0, height: 0 },
): { width: number; height: number } {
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

type Rect = Pick<WorkflowBox, "x" | "y" | "width" | "height">;

export function centre(box: Rect): Position {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Where the line from the box's centre towards `to` leaves the box. */
export function borderPoint(box: Rect, to: Position): Position {
  const c = centre(box);
  const dx = to.x - c.x;
  const dy = to.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const sx = dx === 0 ? Number.POSITIVE_INFINITY : box.width / 2 / Math.abs(dx);
  const sy = dy === 0 ? Number.POSITIVE_INFINITY : box.height / 2 / Math.abs(dy);
  const s = Math.min(sx, sy);
  return { x: c.x + dx * s, y: c.y + dy * s };
}

/**
 * Where each arrow runs: from border to border of its boxes, arrows between
 * the same two boxes side by side; a `*` arrow is a stub coming down into
 * its target. Arrows whose ends don't exist are left out.
 */
export function arrowShapes(graph: Pick<WorkflowGraph, "boxes" | "arrows">): ArrowShape[] {
  const boxes = new Map(graph.boxes.map((b) => [b.id, b]));
  const pairs = new Map<string, number[]>();
  for (const arrow of graph.arrows) {
    if (arrow.from === ANY_STATE) continue;
    const key = pairKey(arrow.from, arrow.to);
    const list = pairs.get(key) ?? [];
    list.push(arrow.index);
    pairs.set(key, list);
  }
  const shapes: ArrowShape[] = [];
  for (const arrow of graph.arrows) {
    const target = boxes.get(arrow.to);
    if (!target) continue;
    if (arrow.from === ANY_STATE) {
      const c = centre(target);
      shapes.push(shape(arrow.index, { x: c.x, y: target.y - ANY_STUB }, { x: c.x, y: target.y }));
      continue;
    }
    const source = boxes.get(arrow.from);
    if (!source) continue;
    const group = pairs.get(pairKey(arrow.from, arrow.to)) ?? [arrow.index];
    const slot = group.indexOf(arrow.index) - (group.length - 1) / 2;
    // Every arrow of a pair is shifted along the normal of one direction
    // (the ids' sorted order), so a → b and b → a run side by side.
    const [first, second] = [arrow.from, arrow.to].sort() as [string, string];
    const p = centre(boxes.get(first) as WorkflowBox);
    const q = centre(boxes.get(second) as WorkflowBox);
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

function pairKey(a: string, b: string): string {
  return [a, b].sort().join("\u0000");
}

function shape(index: number, start: Position, end: Position): ArrowShape {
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
