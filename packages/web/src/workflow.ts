/**
 * The workflow page's picture and lists (§3.4, Workflow): the project's
 * workflow graph as the editor draws it (§3.1, Workflow editor), from the
 * shared layout and geometry in `packages/core/workflow`, read-only. Pure,
 * so it is tested without a browser.
 */
import type { Effect, Workflow } from "@herdr-board/core";
import {
  type ArrowShape,
  arrowShapes,
  type WorkflowArrow,
  type WorkflowBox,
  workflowGraph,
} from "@herdr-board/core/workflow-graph";

/** `GET /v1/projects/:slug/workflow` (§13.3). */
export interface WorkflowAnswer {
  project: string;
  workflow: Workflow;
  /** Whether the project has its own `workflow.toml`. */
  customised: boolean;
  /** Whether the global `workflow.toml` is in use. */
  global: boolean;
  profiles: string[];
}

/** `*` in a transition's `from` (§6.2); kept here so the page doesn't load the schemas. */
const ANY = "*";

/** How the page names each category (§6.1). */
export const CATEGORY_NAMES = {
  todo: "To do",
  active: "Active",
  review: "Review",
  done: "Done",
  cancelled: "Cancelled",
} as const;

export const ACTOR_NAMES = { H: "human", A: "agent", S: "system" } as const;

export interface ArrowView extends WorkflowArrow {
  shape: ArrowShape;
  /** The head's triangle, as an SVG `points` attribute. */
  head: string;
  /** "Refined → In progress". */
  title: string;
}

export interface StateRow {
  order: number;
  id: string;
  name: string;
  category: WorkflowBox["category"];
  effects: string[];
  /** `hidden on board`, `collapsed`. */
  flags: string[];
}

export interface TransitionRow {
  index: number;
  from: string;
  to: string;
  /** "human, agent". */
  actors: string;
  guards: string[];
}

/** Room around the picture, in canvas units. */
export const PADDING = 24;

export interface WorkflowView {
  /** The SVG's `viewBox`: everything drawn, with {@link PADDING} around it. */
  viewBox: { x: number; y: number; width: number; height: number };
  boxes: WorkflowBox[];
  arrows: ArrowView[];
  states: StateRow[];
  transitions: TransitionRow[];
  /** Where the workflow comes from, in a sentence. */
  source: string;
}

export function workflowView(answer: WorkflowAnswer): WorkflowView {
  const { workflow } = answer;
  const graph = workflowGraph(workflow);
  const shapes = new Map(arrowShapes(graph).map((s) => [s.index, s]));
  const names = new Map(workflow.states.map((s) => [s.id, s.name]));
  const nameOf = (id: string) => (id === ANY ? "Any state" : (names.get(id) ?? id));
  const arrows: ArrowView[] = [];
  for (const arrow of graph.arrows) {
    const shape = shapes.get(arrow.index);
    if (!shape) continue;
    arrows.push({
      ...arrow,
      shape,
      head: shape.head.map((p) => `${round(p.x)},${round(p.y)}`).join(" "),
      title: `${nameOf(arrow.from)} → ${nameOf(arrow.to)}`,
    });
  }
  return {
    viewBox: bounds(graph.boxes, arrows),
    boxes: graph.boxes,
    arrows,
    states: workflow.states.map((state, i) => ({
      order: i + 1,
      id: state.id,
      name: state.name,
      category: state.category,
      effects: (state.on_enter ?? []).map(effectLabel),
      flags: [
        ...(state.hidden_on_board ? ["hidden on board"] : []),
        ...(state.collapsed ? ["collapsed"] : []),
      ],
    })),
    transitions: workflow.transitions.map((t, index) => ({
      index,
      from: nameOf(t.from),
      to: nameOf(t.to),
      actors: actorNames(graph.arrows[index]?.actors ?? ""),
      guards: [...new Set(t.guards ?? [])],
    })),
    source: sourceOf(answer),
  };
}

/** "dispatch: implementer", "notify". */
export function effectLabel(effect: Effect): string {
  return "profile" in effect ? `${effect.effect}: ${effect.profile}` : effect.effect;
}

/** The actors' letters (`HA`) in words: "human, agent". */
export function actorNames(letters: string): string {
  return [...letters]
    .map((letter) => ACTOR_NAMES[letter as keyof typeof ACTOR_NAMES] ?? letter)
    .join(", ");
}

function sourceOf(answer: WorkflowAnswer): string {
  if (answer.customised) return "This project's own workflow.";
  if (answer.global) return "The global workflow, shared by projects without their own.";
  return "The default workflow, shared by projects without their own.";
}

/** The area the boxes and arrows (with their labels) cover, padded. */
function bounds(
  boxes: readonly WorkflowBox[],
  arrows: readonly ArrowView[],
): WorkflowView["viewBox"] {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const box of boxes) {
    xs.push(box.x, box.x + box.width);
    ys.push(box.y, box.y + box.height);
  }
  for (const { shape } of arrows) {
    for (const p of [shape.start, shape.end, shape.label]) {
      xs.push(p.x);
      ys.push(p.y);
    }
  }
  if (xs.length === 0) return { x: 0, y: 0, width: 2 * PADDING, height: 2 * PADDING };
  const x = Math.floor(Math.min(...xs)) - PADDING;
  const y = Math.floor(Math.min(...ys)) - PADDING;
  return {
    x,
    y,
    width: Math.ceil(Math.max(...xs)) + PADDING - x,
    height: Math.ceil(Math.max(...ys)) + PADDING - y,
  };
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}
