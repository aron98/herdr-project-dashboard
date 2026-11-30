/** Loading workflows: TOML files, the section-replace override rule and validation (§6.4). */
import { parse as parseToml } from "smol-toml";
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
 * `project`) that supplied the section it was found in.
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
  const result = validateWorkflow(applyOverrides(DEFAULT_WORKFLOW, ...files), options);
  if (result.ok) return result;
  // Name the level that supplied the section each problem is in.
  return {
    ok: false,
    problems: result.problems.map((problem) => {
      const section = problem.path.split(".")[0] as WorkflowSection;
      const source = sectionSource[section];
      return source ? { ...problem, source } : problem;
    }),
  };
}

function problems(source: WorkflowSource, error: z.ZodError): WorkflowProblem[] {
  return error.issues.map((issue) => ({
    source,
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}
