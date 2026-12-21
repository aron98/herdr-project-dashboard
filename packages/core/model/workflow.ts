/** Workflow: states, transitions, guards, effects and editor layout (§6). */
import { z } from "zod";
import { ActorSchema, IdSchema, NonBlankStringSchema, uniqueItems } from "./common.ts";
import { ANY_STATE, STATE_CATEGORIES } from "./workflow-constants.ts";

export { ANY_STATE, STATE_CATEGORIES };
export const StateCategorySchema = z.enum(STATE_CATEGORIES);
export type StateCategory = z.infer<typeof StateCategorySchema>;

export const GUARDS = [
  "deps_done",
  "not_before_passed",
  "capacity",
  "has_submission",
  "review_passed",
  "review_failed",
  "review_exhausted",
  "low_risk",
  "not_low_risk",
  "auto_done_allowed",
  "not_auto_done_allowed",
  "agent_allowed",
  "integrated",
  "pr_merged",
  "pr_closed",
  "pr_fix_needed",
  "pr_fix_exhausted",
] as const;
export const GuardSchema = z.enum(GUARDS);
export type Guard = z.infer<typeof GuardSchema>;

/** Effects run when a state is entered (§6.3). `dispatch` and `review` name an agent profile. */
export const EffectSchema = z.discriminatedUnion("effect", [
  z.strictObject({ effect: z.literal("dispatch"), profile: IdSchema }),
  z.strictObject({ effect: z.literal("review"), profile: IdSchema }),
  z.strictObject({ effect: z.literal("notify") }),
  z.strictObject({ effect: z.literal("integrate") }),
  z.strictObject({ effect: z.literal("cleanup") }),
]);
export type Effect = z.infer<typeof EffectSchema>;
export const EFFECTS = ["dispatch", "review", "notify", "integrate", "cleanup"] as const;

export const StateSchema = z.strictObject({
  id: IdSchema,
  name: NonBlankStringSchema,
  category: StateCategorySchema,
  hidden_on_board: z.boolean().optional(),
  collapsed: z.boolean().optional(),
  on_enter: z.array(EffectSchema).optional(),
});
export type State = z.infer<typeof StateSchema>;

export const TransitionSchema = z.strictObject({
  from: z.union([z.literal(ANY_STATE), IdSchema]),
  to: IdSchema,
  actor: z
    .array(ActorSchema)
    .min(1)
    .superRefine((actors, ctx) => uniqueItems(actors, ctx)),
  guards: z
    .array(GuardSchema)
    .optional()
    .superRefine((guards, ctx) => uniqueItems(guards ?? [], ctx)),
});
export type Transition = z.infer<typeof TransitionSchema>;

/**
 * Editor positions of states, `[layout.<state>]` with `x` and `y` (§6.4). No
 * effect on behaviour and ignored by validation, so unknown states are allowed.
 */
export const LayoutSchema = z.record(z.string(), z.strictObject({ x: z.number(), y: z.number() }));
export type Layout = z.infer<typeof LayoutSchema>;

/**
 * A workflow file as written: the global override `~/.config/herdr-board/workflow.toml`
 * or a project's `projects/<slug>/workflow.toml`, which share this format.
 * Each section present replaces the same section of the workflow below it (§6.4),
 * so the cross-section rules are checked on the effective workflow, not here.
 */
export const WorkflowFileSchema = z.strictObject({
  states: z.array(StateSchema).min(1).optional(),
  transitions: z.array(TransitionSchema).optional(),
  layout: LayoutSchema.optional(),
});
export type WorkflowFile = z.infer<typeof WorkflowFileSchema>;

const workflowObject = z.strictObject({
  states: z.array(StateSchema).min(1),
  transitions: z.array(TransitionSchema),
  layout: LayoutSchema.optional(),
});
export type Workflow = z.infer<typeof workflowObject>;

export interface WorkflowSchemaOptions {
  /** Agent profile names; when given, every effect's profile must be one of them (§6.4). */
  profiles?: readonly string[];
  /**
   * Whether the project is in `[integrate] mode = "pr"` (§8.5): then no
   * `done` state may have the `integrate` effect, since the ticket would be
   * done before its pull request merged (§6.4).
   */
  prMode?: boolean;
}

/** Schema for an effective workflow with the validation rules of §6.4. */
export function createWorkflowSchema(options: WorkflowSchemaOptions = {}) {
  return workflowObject.superRefine((workflow, ctx) => checkWorkflow(workflow, ctx, options));
}

/** An effective workflow; doesn't check effect profiles, see {@link createWorkflowSchema}. */
export const WorkflowSchema = createWorkflowSchema();

/**
 * Marks a validation issue that depends on both `states` and `transitions`, so
 * a loader can name the file that supplied either (see `loadWorkflow`).
 */
export const CROSS_SECTION = { sections: ["states", "transitions"] } as const;

function checkWorkflow(workflow: Workflow, ctx: z.RefinementCtx, options: WorkflowSchemaOptions) {
  const ids = new Set<string>();
  for (const [i, state] of workflow.states.entries()) {
    if (ids.has(state.id)) {
      ctx.addIssue({
        code: "custom",
        message: `duplicate state ${state.id}`,
        path: ["states", i, "id"],
      });
    }
    ids.add(state.id);
  }

  // Every state referenced by a transition exists.
  for (const [i, t] of workflow.transitions.entries()) {
    if (t.from !== ANY_STATE && !ids.has(t.from)) {
      ctx.addIssue({
        code: "custom",
        message: `unknown state ${t.from}`,
        params: CROSS_SECTION,
        path: ["transitions", i, "from"],
      });
    }
    if (!ids.has(t.to)) {
      ctx.addIssue({
        code: "custom",
        message: `unknown state ${t.to}`,
        params: CROSS_SECTION,
        path: ["transitions", i, "to"],
      });
    }
  }

  // No transition from a state to itself: a ticket never moves to the state it
  // is in, and `from = "*"` never matches it (decision D39).
  for (const [i, t] of workflow.transitions.entries()) {
    if (t.from === t.to) {
      ctx.addIssue({
        code: "custom",
        message: `transition from ${t.from} to itself`,
        path: ["transitions", i],
      });
    }
  }

  // No two transitions with the same from, to, actor and guards. Different guards
  // are allowed: guards only combine with "and", so "or" takes two transitions,
  // as agent_review → human_review does in the default workflow (decision D34).
  const seen = new Set<string>();
  for (const [i, t] of workflow.transitions.entries()) {
    const guards = [...new Set(t.guards ?? [])].sort().join(",");
    for (const actor of new Set(t.actor)) {
      const key = `${t.from}\u0000${t.to}\u0000${actor}\u0000${guards}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate transition ${t.from} → ${t.to} for ${actor}`,
          path: ["transitions", i],
        });
      }
      seen.add(key);
    }
  }

  // Every effect's profile exists.
  if (options.profiles) {
    const profiles = new Set(options.profiles);
    for (const [i, state] of workflow.states.entries()) {
      for (const [j, effect] of (state.on_enter ?? []).entries()) {
        if ("profile" in effect && !profiles.has(effect.profile)) {
          ctx.addIssue({
            code: "custom",
            message: `unknown agent profile ${effect.profile}`,
            path: ["states", i, "on_enter", j, "profile"],
          });
        }
      }
    }
  }

  // Under `pr`, `done` means merged: a done state can't integrate (§6.3, §6.4).
  if (options.prMode) {
    for (const [i, state] of workflow.states.entries()) {
      if (state.category !== "done") continue;
      const j = (state.on_enter ?? []).findIndex((e) => e.effect === "integrate");
      if (j < 0) continue;
      ctx.addIssue({
        code: "custom",
        message: `${state.id} is a done state with the integrate effect, but the project is in [integrate] mode = "pr", where a ticket is done once its pull request merged: integrate in a review state before it (merging in the default workflow)`,
        path: ["states", i, "on_enter", j],
      });
    }
  }

  // At least one todo state: tickets in removed states move to the first one
  // (§6.4), so it must exist (decision D35).
  if (!workflow.states.some((s) => s.category === "todo")) {
    ctx.addIssue({ code: "custom", message: "no todo state", path: ["states"] });
  }

  // At least one done state can be reached from every todo state. A `*`
  // transition only the engine takes follows the forge, not the work (the
  // default `* → done` on a pull request merged by hand, §6.4), so it
  // doesn't count.
  const done = new Set(workflow.states.filter((s) => s.category === "done").map((s) => s.id));
  const paths = {
    transitions: workflow.transitions.filter(
      (t) => t.from !== ANY_STATE || t.actor.some((a) => a !== "system"),
    ),
  };
  for (const [i, state] of workflow.states.entries()) {
    if (state.category !== "todo") continue;
    if (!reachableFrom(paths, state.id).some((id) => done.has(id))) {
      ctx.addIssue({
        code: "custom",
        message: `no done state can be reached from ${state.id}`,
        params: CROSS_SECTION,
        path: ["states", i],
      });
    }
  }
}

/** States reachable from `start` (including it), ignoring actors and guards. */
export function reachableFrom(workflow: Pick<Workflow, "transitions">, start: string): string[] {
  const reached = new Set([start]);
  const queue = [start];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    for (const t of workflow.transitions) {
      if ((t.from === id || t.from === ANY_STATE) && !reached.has(t.to)) {
        reached.add(t.to);
        queue.push(t.to);
      }
    }
  }
  return [...reached];
}
