/**
 * The workflow graph as the editor and the web board draw it (§3.1, Workflow
 * editor): positions of the state boxes, placed automatically in columns by
 * category unless the workflow's `[layout]` gives one (§6.4), and the boxes
 * and arrows with their labels. Pure; shared by the `board-workflow` mod and
 * the web board's read-only workflow page.
 */
import type { Actor } from "../model/common.ts";
import type { State, StateCategory, Transition, Workflow } from "../model/workflow.ts";
// The constants without the schemas, so the web board's bundle leaves out zod.
import { STATE_CATEGORIES } from "../model/workflow-constants.ts";

/**
 * The grid of the automatic layout, in canvas units: one column per category
 * (in the order of `STATE_CATEGORIES`), one row per state in board order, and
 * the size of a box.
 */
export const WORKFLOW_LAYOUT_GRID = {
  left: 40,
  top: 40,
  column: 240,
  row: 120,
  width: 180,
  height: 72,
} as const;

/** The letter an arrow shows for each actor (§3.1), in the order they are shown. */
export const ACTOR_LETTERS = { human: "H", agent: "A", system: "S" } as const;

export interface Position {
  x: number;
  y: number;
}

/**
 * The position of every state's box: the one in `workflow.layout` if it has
 * one, otherwise the first free row of its category's column, in board order.
 * A row is free when the box placed there wouldn't overlap a box already
 * placed, so a state without a position never covers one that has one.
 */
export function layoutWorkflow(
  workflow: Pick<Workflow, "states" | "layout">,
): Record<string, Position> {
  const grid = WORKFLOW_LAYOUT_GRID;
  const positions: Record<string, Position> = {};
  const placed: Position[] = [];
  for (const state of workflow.states) {
    const position = workflow.layout?.[state.id];
    if (position) {
      positions[state.id] = { x: position.x, y: position.y };
      placed.push(positions[state.id] as Position);
    }
  }
  for (const state of workflow.states) {
    if (positions[state.id]) continue;
    const x = grid.left + columnOf(state.category) * grid.column;
    let y = grid.top;
    while (placed.some((p) => overlaps(p, { x, y }))) y += grid.row;
    positions[state.id] = { x, y };
    placed.push({ x, y });
  }
  return positions;
}

function columnOf(category: StateCategory): number {
  const column = STATE_CATEGORIES.indexOf(category);
  return column < 0 ? STATE_CATEGORIES.length : column;
}

function overlaps(a: Position, b: Position): boolean {
  const { width, height } = WORKFLOW_LAYOUT_GRID;
  return Math.abs(a.x - b.x) < width && Math.abs(a.y - b.y) < height;
}

/** A problem to mark on the canvas: on a state's box, a transition's arrow, or the whole. */
export interface GraphProblem {
  message: string;
  /** The state's id, when the problem concerns one state. */
  state?: string;
  /** The transition's index in `transitions`, when the problem concerns one. */
  transition?: number;
}

export interface WorkflowBox {
  id: string;
  name: string;
  category: StateCategory;
  /** The state's place in the board's column order, from 1 (§3.1). */
  order: number;
  hidden_on_board: boolean;
  collapsed: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  problems: string[];
}

export interface WorkflowArrow {
  /** The transition's index in `transitions`. */
  index: number;
  /** A state's id, or `*` for any state (§6.2). */
  from: string;
  to: string;
  /** The actors' letters (§3.1), always in the order H, A, S, such as `HA`. */
  actors: string;
  /** How many guards the transition has. */
  guards: number;
  /** The arrow's label: the actors' letters and, with guards, their count (`HA · 3`). */
  label: string;
  problems: string[];
}

export interface WorkflowGraph {
  boxes: WorkflowBox[];
  arrows: WorkflowArrow[];
  /** Problems that concern no single state or transition. */
  problems: string[];
}

/** The boxes and arrows to draw for `workflow`, with `problems` marked on what they concern. */
export function workflowGraph(
  workflow: Pick<Workflow, "states" | "transitions" | "layout">,
  problems: readonly GraphProblem[] = [],
): WorkflowGraph {
  const positions = layoutWorkflow(workflow);
  const boxes = workflow.states.map((state, i) => box(state, i, positions, problems));
  const arrows = workflow.transitions.map((t, index) => arrow(t, index, problems));
  const general = problems
    .filter((p) => p.state === undefined && p.transition === undefined)
    .map((p) => p.message);
  return { boxes, arrows, problems: general };
}

function box(
  state: State,
  index: number,
  positions: Record<string, Position>,
  problems: readonly GraphProblem[],
): WorkflowBox {
  const position = positions[state.id] as Position;
  return {
    id: state.id,
    name: state.name,
    category: state.category,
    order: index + 1,
    hidden_on_board: state.hidden_on_board === true,
    collapsed: state.collapsed === true,
    x: position.x,
    y: position.y,
    width: WORKFLOW_LAYOUT_GRID.width,
    height: WORKFLOW_LAYOUT_GRID.height,
    problems: problems.filter((p) => p.state === state.id).map((p) => p.message),
  };
}

function arrow(t: Transition, index: number, problems: readonly GraphProblem[]): WorkflowArrow {
  const actors = actorLetters(t.actor);
  const guards = new Set(t.guards ?? []).size;
  return {
    index,
    from: t.from,
    to: t.to,
    actors,
    guards,
    label: guards > 0 ? `${actors} · ${guards}` : actors,
    problems: problems.filter((p) => p.transition === index).map((p) => p.message),
  };
}

/** The actors' letters in the order H, A, S (§3.1). */
export function actorLetters(actors: readonly Actor[]): string {
  const listed = new Set(actors);
  return (Object.keys(ACTOR_LETTERS) as Actor[])
    .filter((actor) => listed.has(actor))
    .map((actor) => ACTOR_LETTERS[actor])
    .join("");
}
