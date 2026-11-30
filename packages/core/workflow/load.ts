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

/** Where a problem was found: a workflow file, or the effective workflow built from them. */
export type WorkflowSource = "global" | "project" | "effective";

export interface WorkflowProblem {
  source: WorkflowSource;
  /** Dotted path inside the file or workflow, such as `transitions.3.to`; empty for the whole. */
  path: string;
  message: string;
}

export type WorkflowResult<T> = { ok: true; value: T } | { ok: false; problems: WorkflowProblem[] };

/** The sections an override can replace, each as a whole (§6.4). */
export const WORKFLOW_SECTIONS = ["states", "transitions", "layout"] as const;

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
  source: Exclude<WorkflowSource, "effective">,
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
  /** The effective agent profile names; every effect's profile must be one of them. */
  profiles?: readonly string[];
}

/** Checks an effective workflow against the rules of §6.4. The layout isn't checked. */
export function validateWorkflow(
  workflow: unknown,
  options: ValidateOptions = {},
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
 */
export function loadWorkflow(options: LoadWorkflowOptions = {}): WorkflowResult<Workflow> {
  const files: WorkflowFile[] = [];
  const found: WorkflowProblem[] = [];
  for (const source of ["global", "project"] as const) {
    const text = options[source];
    if (text == null) continue;
    const file = parseWorkflowFile(text, source);
    if (file.ok) files.push(file.value);
    else found.push(...file.problems);
  }
  if (found.length > 0) return { ok: false, problems: found };
  return validateWorkflow(applyOverrides(DEFAULT_WORKFLOW, ...files), options);
}

function problems(source: WorkflowSource, error: z.ZodError): WorkflowProblem[] {
  return error.issues.map((issue) => ({
    source,
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}
