/**
 * Agent profiles (§7.6, §7.9, §12): which profile a run uses, with the
 * values a profile leaves out filled in.
 */
import {
  type AgentProfile,
  BUILTIN_AGENT_PROFILES,
  DEFAULT_ROLES,
  effectiveTaskDelivery,
  type GlobalConfig,
  type ProjectConfig,
  type PromptRef,
  type RunKind,
  type Sandbox,
  type TaskDelivery,
  type Workflow,
  type WorkflowRoles,
} from "../model/index.ts";

export { BUILTIN_AGENT_PROFILES };

/** A profile with every value filled in. */
export interface ResolvedProfile {
  name: string;
  argv: string[];
  task: TaskDelivery;
  sandbox: Sandbox;
  /** `undefined` when the profile names none; see {@link promptRef}. */
  prompt: PromptRef | undefined;
  /** Where the profile came from. */
  source: "builtin" | "global" | "project";
  /** Capabilities its runs need on their node (§7.3); left out when it names none. */
  requires?: string[] | undefined;
  /** The agent's model (§12.1); left out for the harness's default. */
  model?: string | undefined;
  /** The agent's reasoning effort (§12.1); left out for the harness's default. */
  effort?: string | undefined;
}

/**
 * The profile named `name`: the project's, else the global config's, else the
 * built-in one (§12.2). A profile is replaced as a whole, never merged field
 * by field, so a project's profile that leaves out `prompt` doesn't inherit
 * the global one's. `undefined` when no layer defines it.
 */
export function resolveProfile(
  name: string,
  global: Pick<GlobalConfig, "agents"> | undefined,
  project?: Pick<ProjectConfig, "agents">,
): ResolvedProfile | undefined {
  const layers = [
    ["project", project?.agents],
    ["global", global?.agents],
    ["builtin", BUILTIN_AGENT_PROFILES],
  ] as const;
  for (const [source, profiles] of layers) {
    // `Object.hasOwn`: a profile named `constructor` isn't the prototype's.
    if (!profiles || !Object.hasOwn(profiles, name)) continue;
    const profile = profiles[name] as AgentProfile;
    return {
      name,
      argv: [...profile.argv],
      task: effectiveTaskDelivery(profile),
      sandbox: profile.sandbox ?? "none",
      prompt: profile.prompt,
      source,
      ...(profile.requires && profile.requires.length > 0
        ? { requires: [...profile.requires] }
        : {}),
      ...(profile.model !== undefined ? { model: profile.model } : {}),
      ...(profile.effort !== undefined ? { effort: profile.effort } : {}),
    };
  }
  return undefined;
}

/** The names of every profile a project can use, built-in ones included. */
export function profileNames(
  global: Pick<GlobalConfig, "agents"> | undefined,
  project?: Pick<ProjectConfig, "agents">,
): string[] {
  const names = new Set([
    ...Object.keys(BUILTIN_AGENT_PROFILES),
    ...Object.keys(global?.agents ?? {}),
    ...Object.keys(project?.agents ?? {}),
  ]);
  return [...names].sort();
}

/**
 * The prompt template a run uses: the profile's own, else the built-in one for
 * the run's kind (`builtin:implement`, `builtin:review`, `builtin:plan`,
 * `builtin:chat`), so a
 * custom reviewer profile without a `prompt` still gets the review template.
 */
export function promptRef(profile: Pick<ResolvedProfile, "prompt">, kind: RunKind): PromptRef {
  return profile.prompt ?? `builtin:${kind}`;
}

/**
 * The profiles a workflow's runs use (§6.3, §7.11): `implementer` (the
 * profile of a state without a `dispatch` effect) and that of every
 * `dispatch` effect for implementation and rework runs, and that of every
 * `review` effect for review runs. Config validation checks the review
 * policy against them ({@link WorkflowRoles}).
 */
export function workflowRoles(workflow: Pick<Workflow, "states">): WorkflowRoles {
  const implementers = new Set([DEFAULT_ROLES.implementers[0] as string]);
  const reviewers = new Set<string>();
  for (const state of workflow.states) {
    for (const effect of state.on_enter ?? []) {
      if (effect.effect === "dispatch") implementers.add(effect.profile);
      if (effect.effect === "review") reviewers.add(effect.profile);
    }
  }
  return { implementers: [...implementers], reviewers: [...reviewers] };
}
