/**
 * Agent profiles (§7.6, §7.9, §12): which profile a run uses, with the
 * values a profile leaves out filled in.
 */
import {
  type AgentProfile,
  effectiveTaskDelivery,
  type GlobalConfig,
  type ProjectConfig,
  type PromptRef,
  type RunKind,
  type Sandbox,
  type TaskDelivery,
} from "../model/index.ts";

/**
 * The built-in profiles, the lowest layer of the precedence (§12.2). The
 * global config's examples (§12.1) pick models; the built-in ones leave the
 * model to the agent's own default.
 */
export const BUILTIN_AGENT_PROFILES: Readonly<Record<string, AgentProfile>> = {
  implementer: { argv: ["claude"], task: "argv", sandbox: "none", prompt: "builtin:implement" },
  reviewer: { argv: ["claude"], task: "argv", sandbox: "none", prompt: "builtin:review" },
  planner: { argv: ["claude"], task: "argv", sandbox: "none", prompt: "builtin:plan" },
};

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
 * the run's kind (`builtin:implement`, `builtin:review`, `builtin:plan`), so a
 * custom reviewer profile without a `prompt` still gets the review template.
 */
export function promptRef(profile: Pick<ResolvedProfile, "prompt">, kind: RunKind): PromptRef {
  return profile.prompt ?? `builtin:${kind}`;
}
