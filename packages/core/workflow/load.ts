/** Loading workflows: TOML files, the section-replace override rule and validation (§6.4). */
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import type { z } from "zod";
import {
  createWorkflowSchema,
  type Workflow,
  type WorkflowFile,
  WorkflowFileSchema,
} from "../model/workflow.ts";
import { DEFAULT_WORKFLOW } from "./default.ts";

/**
 * Where a problem was found: a workflow file (`global` or `project`), the
 * built-in default, or an effective workflow validated on its own. Problems in
 * an effective workflow built by {@link loadWorkflow} name the level that
 * supplied the offending section.
 */
export type WorkflowSource = "builtin" | "global" | "project" | "effective";

/** The levels a workflow file can come from. */
export type WorkflowFileSource = "global" | "project";

export interface WorkflowProblem {
  source: WorkflowSource;
  /** Dotted path inside the file or workflow, such as `transitions.3.to`; empty for the whole. */
  path: string;
  message: string;
}

export type WorkflowResult<T> = { ok: true; value: T } | { ok: false; problems: WorkflowProblem[] };

/** The sections an override can replace, each as a whole (§6.4). */
export const WORKFLOW_SECTIONS = ["states", "transitions", "layout"] as const;
export type WorkflowSection = (typeof WORKFLOW_SECTIONS)[number];

/**
 * Applies override files on top of `base`, lowest first (built-in < global <
 * project). Each section a file defines replaces that whole section; sections it
 * leaves out are kept. Nothing is merged inside a section. Returns a new workflow
 * and doesn't validate it.
 */
export function applyOverrides(
  base: Workflow,
  ...files: readonly (WorkflowFile | null | undefined)[]
): Workflow {
  const result: Workflow = structuredClone(base);
  for (const file of files) {
    if (!file) continue;
    for (const section of WORKFLOW_SECTIONS) {
      const value = file[section];
      if (value !== undefined) Object.assign(result, { [section]: structuredClone(value) });
    }
  }
  return result;
}

/**
 * Writes a `workflow.toml` file (§6.4) with the sections `file` has. The engine
 * writes it afresh, so comments in the file it replaces aren't kept.
 */
export function serialiseWorkflowFile(file: WorkflowFile): string {
  const sections: Record<string, unknown> = {};
  for (const section of WORKFLOW_SECTIONS) {
    if (file[section] !== undefined) sections[section] = file[section];
  }
  return `${stringifyToml(JSON.parse(JSON.stringify(sections)))}\n`;
}

/** Parses the text of a `workflow.toml` file into its sections. */
export function parseWorkflowFile(
  text: string,
  source: WorkflowFileSource,
): WorkflowResult<WorkflowFile> {
  let data: unknown;
  try {
    data = parseToml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, problems: [{ source, path: "", message: `invalid TOML: ${message}` }] };
  }
  const parsed = WorkflowFileSchema.safeParse(data);
  if (!parsed.success) return { ok: false, problems: problems(source, parsed.error) };
  return { ok: true, value: parsed.data };
}

export interface ValidateOptions {
  /**
   * The effective agent profile names; every effect's profile must be one of
   * them. Required, so the rule can't be skipped by leaving it out.
   */
  profiles: readonly string[];
  /** Whether the project is in `[integrate] mode = "pr"` (§6.4, §8.5). */
  prMode?: boolean;
}

/** Checks an effective workflow against the rules of §6.4. The layout isn't checked. */
export function validateWorkflow(
  workflow: unknown,
  options: ValidateOptions,
): WorkflowResult<Workflow> {
  const parsed = createWorkflowSchema(options).safeParse(workflow);
  if (!parsed.success) return { ok: false, problems: problems("effective", parsed.error) };
  return { ok: true, value: parsed.data };
}

export interface LoadWorkflowOptions extends ValidateOptions {
  /** Text of `~/.config/herdr-board/workflow.toml`, if it exists. */
  global?: string | null;
  /** Text of `projects/<slug>/workflow.toml`, if it exists. */
  project?: string | null;
}

/**
 * Builds and validates a project's effective workflow: the built-in default,
 * then the global file, then the project file (§6.4). Problems in either file
 * are reported together; the effective workflow is checked only when both parse.
 * A problem in the effective workflow names the level (`builtin`, `global` or
 * `project`) that supplied the section it was found in; one that involves both
 * states and transitions names the higher level that supplied either.
 */
export function loadWorkflow(options: LoadWorkflowOptions): WorkflowResult<Workflow> {
  const files: WorkflowFile[] = [];
  const found: WorkflowProblem[] = [];
  const sectionSource: Record<WorkflowSection, WorkflowSource> = {
    states: "builtin",
    transitions: "builtin",
    layout: "builtin",
  };
  for (const source of ["global", "project"] as const) {
    const text = options[source];
    if (text == null) continue;
    const file = parseWorkflowFile(text, source);
    if (!file.ok) {
      found.push(...file.problems);
      continue;
    }
    files.push(file.value);
    for (const section of WORKFLOW_SECTIONS) {
      if (file.value[section] !== undefined) sectionSource[section] = source;
    }
  }
  if (found.length > 0) return { ok: false, problems: found };
  const effective = applyOverrides(DEFAULT_WORKFLOW, ...files);
  const parsed = createWorkflowSchema(options).safeParse(effective);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    problems: parsed.error.issues.map((issue) => ({
      source: sourceOf(issue, sectionSource),
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  };
}

const LEVELS: readonly WorkflowSource[] = ["builtin", "global", "project"];

/**
 * The level to blame for a problem in the effective workflow: the one that
 * supplied the section it is in or, for a problem that involves both states and
 * transitions (such as a transition to a state that doesn't exist), the higher
 * level that supplied either.
 */
function sourceOf(
  issue: z.core.$ZodIssue,
  sectionSource: Record<WorkflowSection, WorkflowSource>,
): WorkflowSource {
  const params = "params" in issue ? (issue.params as { sections?: WorkflowSection[] }) : {};
  const sections = params?.sections ?? [issue.path[0] as WorkflowSection];
  const sources = sections.map((section) => sectionSource[section]).filter((s) => s !== undefined);
  if (sources.length === 0) return "effective";
  return sources.reduce((a, b) => (LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a));
}

function problems(source: WorkflowSource, error: z.ZodError): WorkflowProblem[] {
  return error.issues.map((issue) => ({
    source,
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}
