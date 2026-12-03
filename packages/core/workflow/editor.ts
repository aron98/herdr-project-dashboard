/**
 * The workflow editor's model (§3.1, Workflow editor): the edit operations on
 * a workflow, each followed by validation with the rules of §6.4. Pure and
 * immutable: every operation returns a new editor, or an error when the edit
 * isn't allowed at all (a transition from a box to itself, deleting a state
 * that tickets are in without saying where they go). An edit that is allowed
 * but leaves the workflow invalid succeeds and lists its problems, which
 * disable saving.
 *
 * Shared by the `board-workflow` mod and the web board's read-only page.
 */
import type { Actor } from "../model/common.ts";
import { ID_PATTERN } from "../model/common.ts";
import {
  ANY_STATE,
  type Effect,
  type Guard,
  type State,
  type StateCategory,
  type Transition,
  type Workflow,
  type WorkflowFile,
} from "../model/workflow.ts";
import { type GraphProblem, type Position, type WorkflowGraph, workflowGraph } from "./layout.ts";
import { validateWorkflow } from "./load.ts";

export interface EditorProblem extends GraphProblem {
  /** Dotted path in the workflow, such as `transitions.3.to`; empty for the whole. */
  path: string;
}

export interface WorkflowEditor {
  /** The workflow being edited; `layout` holds only positions set in the file or by moving a box. */
  readonly workflow: Workflow;
  /** How many tickets are in each state of the saved workflow, by state id. */
  readonly tickets: Readonly<Record<string, number>>;
  /** Where the tickets of each deleted state go: deleted state id → existing state id. */
  readonly moves: Readonly<Record<string, string>>;
  /** The effective agent profile names, for validating effects (§6.4). */
  readonly profiles: readonly string[];
  /** What other files refer to each state by id (a schedule's `spawn_into`), by state id. */
  readonly references: Readonly<Record<string, readonly string[]>>;
  /** The problems validation found; saving is allowed only when there are none. */
  readonly problems: readonly EditorProblem[];
  /**
   * What saving would break elsewhere without making the workflow invalid:
   * references to states that no longer exist. They don't disable saving.
   */
  readonly warnings: readonly EditorProblem[];
}

export type EditErrorCode =
  | "unknown_state"
  | "unknown_transition"
  | "blank_name"
  | "same_state"
  | "target_required"
  | "invalid_target"
  | "invalid_order";

export interface EditError {
  code: EditErrorCode;
  message: string;
}

export type EditResult = { ok: true; editor: WorkflowEditor } | { ok: false; error: EditError };

export interface EditorOptions {
  /** Tickets per state id, as the project's tickets are now; states without tickets can be left out. */
  tickets?: Readonly<Record<string, number>>;
  /** The effective agent profile names. */
  profiles: readonly string[];
  /**
   * What refers to states by id outside the workflow, by state id, such as
   * `schedule nightly` for a schedule's `spawn_into` (§5.5). Their ids don't
   * change on a rename, like those tickets use.
   */
  references?: Readonly<Record<string, readonly string[]>>;
}

/** Starts editing `workflow` (the effective workflow of a project). */
export function createEditor(workflow: Workflow, options: EditorOptions): WorkflowEditor {
  return withValidation({
    workflow: clone(workflow),
    tickets: { ...options.tickets },
    moves: {},
    profiles: [...options.profiles],
    references: Object.fromEntries(
      Object.entries(options.references ?? {}).map(([id, what]) => [id, [...what]]),
    ),
    problems: [],
    warnings: [],
  });
}

/** Whether the workflow can be saved: validation found no problems. */
export function canSave(editor: WorkflowEditor): boolean {
  return editor.problems.length === 0;
}

/**
 * The workflow file to save (`PUT /v1/projects/:slug/workflow`): every section,
 * so the project's file is complete. Layout positions of states that don't
 * exist are left out.
 */
export function toWorkflowFile(editor: WorkflowEditor): WorkflowFile {
  const { states, transitions, layout } = clone(editor.workflow);
  const ids = new Set(states.map((s) => s.id));
  const kept = Object.fromEntries(Object.entries(layout ?? {}).filter(([id]) => ids.has(id)));
  return { states, transitions, layout: kept };
}

/** The boxes and arrows to draw, with the problems marked on them. */
export function editorGraph(editor: WorkflowEditor): WorkflowGraph {
  return workflowGraph(editor.workflow, editor.problems);
}

/** How many tickets are in a state now, counting the tickets moved there from deleted states. */
export function ticketCount(editor: WorkflowEditor, id: string): number {
  let count = 0;
  for (const [state, n] of Object.entries(editor.tickets)) {
    if (n > 0 && whereTicketsGo(editor, state) === id) count += n;
  }
  return count;
}

/**
 * Whether a state's id can't change any more: tickets use it (§3.1), or another
 * file refers to it, such as a schedule's `spawn_into`.
 */
export function isIdLocked(editor: WorkflowEditor, id: string): boolean {
  return ticketCount(editor, id) > 0 || (editor.references[id]?.length ?? 0) > 0;
}

/**
 * The body of `PUT /v1/projects/:slug/workflow` (§13.3): the workflow file and
 * where the tickets of deleted states go.
 */
export function saveBody(editor: WorkflowEditor): {
  workflow: WorkflowFile;
  moves: Record<string, string>;
} {
  const moves = Object.fromEntries(ticketMoves(editor).map(({ from, to }) => [from, to]));
  return { workflow: toWorkflowFile(editor), moves };
}

/** The ticket moves the deleted states need: tickets of `from` go to `to`. */
export function ticketMoves(
  editor: WorkflowEditor,
): { from: string; to: string; tickets: number }[] {
  return Object.entries(editor.moves)
    .filter(([from]) => (editor.tickets[from] ?? 0) > 0)
    .map(([from, to]) => ({ from, to, tickets: editor.tickets[from] as number }));
}

function whereTicketsGo(editor: WorkflowEditor, state: string): string {
  return editor.moves[state] ?? state;
}

/**
 * The id derived from a state's name: lower case, letters and digits, with
 * every other run of characters as `_` ("In progress" → `in_progress`), and a
 * `_2`, `_3`, … suffix when the id is taken. Ids that tickets still use, even
 * of a deleted state, count as taken, so a new state never collects a deleted
 * state's tickets.
 */
export function deriveStateId(name: string, taken: Iterable<string>): string {
  const base =
    name
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "state";
  const used = new Set(taken);
  if (!used.has(base) && ID_PATTERN.test(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}_${n}`;
    if (!used.has(id)) return id;
  }
}

function takenIds(editor: WorkflowEditor, except?: string): string[] {
  const ids = editor.workflow.states.map((s) => s.id).filter((id) => id !== except);
  const reserved = Object.entries(editor.tickets)
    .filter(([id, n]) => n > 0 && id !== except)
    .map(([id]) => id);
  return [...ids, ...reserved];
}

// ── States ────────────────────────────────────────────────────────────────────

export interface NewState {
  name: string;
  category?: StateCategory;
  /** Where the box goes, such as where the person double-clicked; else it is placed automatically. */
  position?: Position;
}

/**
 * Adds a state with an id derived from its name. It goes after the last state
 * of its category in board order (at the end if there is none), and is a
 * `todo` state unless another category is given.
 */
export function addState(editor: WorkflowEditor, state: NewState): EditResult {
  const name = state.name.trim();
  if (!name) return error("blank_name", "a state needs a name");
  const category = state.category ?? "todo";
  const id = deriveStateId(name, takenIds(editor));
  return edit(editor, (workflow) => {
    const last = workflow.states.findLastIndex((s) => s.category === category);
    const at = last < 0 ? workflow.states.length : last + 1;
    workflow.states.splice(at, 0, { id, name, category });
    if (state.position) {
      workflow.layout = { ...workflow.layout, [id]: { x: state.position.x, y: state.position.y } };
    }
  });
}

/**
 * Renames a state. Its id follows the new name while nothing uses it; once
 * tickets or another file (a schedule's `spawn_into`) do, only the name
 * changes (§3.1, {@link isIdLocked}). The same name keeps the id, so an id
 * that wasn't derived from its name (`todo` for "To do") isn't changed by it.
 * A changed id is changed in the transitions and the layout too.
 */
export function renameState(editor: WorkflowEditor, id: string, name: string): EditResult {
  const index = stateIndex(editor, id);
  if (index < 0) return unknownState(id);
  const trimmed = name.trim();
  if (!trimmed) return error("blank_name", "a state needs a name");
  const unchanged = editor.workflow.states[index]?.name === trimmed;
  const newId =
    unchanged || isIdLocked(editor, id) ? id : deriveStateId(trimmed, takenIds(editor, id));
  return edit(editor, (workflow) => {
    (workflow.states[index] as State).name = trimmed;
    if (newId !== id) renameId(workflow, id, newId);
  });
}

function renameId(workflow: Workflow, id: string, newId: string) {
  for (const state of workflow.states) if (state.id === id) state.id = newId;
  for (const t of workflow.transitions) {
    if (t.from === id) t.from = newId;
    if (t.to === id) t.to = newId;
  }
  const position = workflow.layout?.[id];
  if (workflow.layout && position) {
    delete workflow.layout[id];
    workflow.layout[newId] = position;
  }
}

/** The state's properties the side panel edits (§3.1); the name has {@link renameState}. */
export interface StateChanges {
  category?: StateCategory;
  hidden_on_board?: boolean;
  collapsed?: boolean;
  on_enter?: Effect[];
}

/**
 * Changes a state's properties. A flag set to `false` or a property set to
 * `undefined` (an empty `on_enter`, too) is removed from the state, so the file
 * stays as short as the default's.
 */
export function updateState(editor: WorkflowEditor, id: string, changes: StateChanges): EditResult {
  const index = stateIndex(editor, id);
  if (index < 0) return unknownState(id);
  return edit(editor, (workflow) => {
    const state = workflow.states[index] as State;
    if (changes.category !== undefined) state.category = changes.category;
    for (const flag of ["hidden_on_board", "collapsed"] as const) {
      if (!(flag in changes)) continue;
      if (changes[flag]) state[flag] = true;
      else delete state[flag];
    }
    if ("on_enter" in changes) {
      if (changes.on_enter && changes.on_enter.length > 0) state.on_enter = clone(changes.on_enter);
      else delete state.on_enter;
    }
  });
}

/** Moves a state to `order` (from 1) in the board's column order. */
export function setBoardOrder(editor: WorkflowEditor, id: string, order: number): EditResult {
  const index = stateIndex(editor, id);
  if (index < 0) return unknownState(id);
  const count = editor.workflow.states.length;
  if (!Number.isInteger(order) || order < 1 || order > count) {
    return error("invalid_order", `board order must be a whole number from 1 to ${count}`);
  }
  return edit(editor, (workflow) => {
    const [state] = workflow.states.splice(index, 1);
    workflow.states.splice(order - 1, 0, state as State);
  });
}

/** Moves a state's box on the canvas; the position is saved in `[layout]` (§6.4). */
export function moveState(editor: WorkflowEditor, id: string, position: Position): EditResult {
  if (stateIndex(editor, id) < 0) return unknownState(id);
  return edit(editor, (workflow) => {
    workflow.layout = { ...workflow.layout, [id]: { x: position.x, y: position.y } };
  });
}

/**
 * Deletes a state, with its transitions and position. A state that tickets
 * are in (counting tickets moved there from other deleted states) needs
 * `ticketsTo`, an existing state where they go (§3.1).
 */
export function deleteState(
  editor: WorkflowEditor,
  id: string,
  options: { ticketsTo?: string } = {},
): EditResult {
  const index = stateIndex(editor, id);
  if (index < 0) return unknownState(id);
  const target = options.ticketsTo;
  const count = ticketCount(editor, id);
  if (count > 0 && target === undefined) {
    return error("target_required", `${count} ticket(s) are in ${id}; choose where they go`);
  }
  if (target !== undefined && (target === id || stateIndex(editor, target) < 0)) {
    return error("invalid_target", `tickets can't go to ${target}: choose another existing state`);
  }
  const moves = { ...editor.moves };
  if (count > 0 && target !== undefined) {
    for (const [from, to] of Object.entries(moves)) if (to === id) moves[from] = target;
    moves[id] = target;
  }
  return edit({ ...editor, moves }, (workflow) => {
    workflow.states.splice(index, 1);
    workflow.transitions = workflow.transitions.filter((t) => t.from !== id && t.to !== id);
    if (workflow.layout) delete workflow.layout[id];
  });
}

// ── Transitions ───────────────────────────────────────────────────────────────

export interface NewTransition {
  /** A state's id, or `*` for any state (§6.2). */
  from: string;
  to: string;
  /** The actors; `human` unless given. */
  actor?: Actor[];
  guards?: Guard[];
}

/** Adds a transition, as when an arrow is drawn from one box to another. It goes last. */
export function addTransition(editor: WorkflowEditor, transition: NewTransition): EditResult {
  const checked = checkEnds(editor, transition.from, transition.to);
  if (checked) return checked;
  return edit(editor, (workflow) => {
    const t: Transition = {
      from: transition.from,
      to: transition.to,
      actor: [...(transition.actor ?? ["human"])],
    };
    if (transition.guards && transition.guards.length > 0) t.guards = [...transition.guards];
    workflow.transitions.push(t);
  });
}

/** The transition's properties the side panel edits (§3.1), and its ends. */
export interface TransitionChanges {
  from?: string;
  to?: string;
  actor?: Actor[];
  /** An empty list removes the guards. */
  guards?: Guard[];
}

/** Changes the transition at `index` in `transitions`. */
export function updateTransition(
  editor: WorkflowEditor,
  index: number,
  changes: TransitionChanges,
): EditResult {
  const current = editor.workflow.transitions[index];
  if (!current) return error("unknown_transition", `there is no transition ${index}`);
  const checked = checkEnds(editor, changes.from ?? current.from, changes.to ?? current.to);
  if (checked) return checked;
  return edit(editor, (workflow) => {
    const t = workflow.transitions[index] as Transition;
    if (changes.from !== undefined) t.from = changes.from;
    if (changes.to !== undefined) t.to = changes.to;
    if (changes.actor !== undefined) t.actor = [...changes.actor];
    if (changes.guards !== undefined) {
      if (changes.guards.length > 0) t.guards = [...changes.guards];
      else delete t.guards;
    }
  });
}

/** Deletes the transition at `index` in `transitions`. */
export function deleteTransition(editor: WorkflowEditor, index: number): EditResult {
  if (!editor.workflow.transitions[index]) {
    return error("unknown_transition", `there is no transition ${index}`);
  }
  return edit(editor, (workflow) => {
    workflow.transitions.splice(index, 1);
  });
}

function checkEnds(editor: WorkflowEditor, from: string, to: string): EditResult | undefined {
  if (from !== ANY_STATE && stateIndex(editor, from) < 0) return unknownState(from);
  if (stateIndex(editor, to) < 0) return unknownState(to);
  if (from === to) return error("same_state", "a transition can't go from a state to itself");
  return undefined;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function stateIndex(editor: WorkflowEditor, id: string): number {
  return editor.workflow.states.findIndex((s) => s.id === id);
}

function edit(editor: WorkflowEditor, change: (workflow: Workflow) => void): EditResult {
  const workflow = clone(editor.workflow);
  change(workflow);
  return { ok: true, editor: withValidation({ ...editor, workflow }) };
}

function withValidation(editor: WorkflowEditor): WorkflowEditor {
  const result = validateWorkflow(editor.workflow, { profiles: editor.profiles });
  const problems = result.ok ? [] : result.problems.map((p) => locate(editor.workflow, p));
  const ids = new Set(editor.workflow.states.map((s) => s.id));
  const warnings = Object.entries(editor.references)
    .filter(([id]) => !ids.has(id))
    .flatMap(([id, what]) =>
      what.map((w) => ({ path: "", message: `${w} refers to ${id}, which no longer exists` })),
    );
  return { ...editor, problems, warnings };
}

/** Names the state or transition a problem's path points into. */
function locate(workflow: Workflow, problem: { path: string; message: string }): EditorProblem {
  const [section, index] = problem.path.split(".");
  const located: EditorProblem = { path: problem.path, message: problem.message };
  const i = Number(index);
  if (index === undefined || !Number.isInteger(i)) return located;
  if (section === "states" && workflow.states[i]) located.state = workflow.states[i].id;
  if (section === "transitions" && workflow.transitions[i]) located.transition = i;
  return located;
}

/**
 * A deep copy of plain data (a workflow is JSON). Not `structuredClone`: the
 * Herdr app's script runtime, where the mod runs this, doesn't have it.
 */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function unknownState(id: string): EditResult {
  return error("unknown_state", `there is no state ${id}`);
}

function error(code: EditErrorCode, message: string): EditResult {
  return { ok: false, error: { code, message } };
}
