/**
 * Loading the data folder at start-up (§5.1): every project's settings,
 * effective workflow, tickets and schedules. A file that can't be read is kept
 * as it is and reported as a problem (§5.6); it never stops the engine.
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import {
  accountPool,
  BUILTIN_PROFILES,
  CONFIG_DEFAULTS,
  type FileIssue,
  type GlobalConfig,
  ID_PATTERN,
  type InvalidFile,
  loadWorkflow,
  type Project,
  type ProjectConfig,
  parseProjectConfig,
  parseSchedule,
  parseTicket,
  poolProfiles,
  projectPermissionProblems,
  projectPoolProblems,
  type Schedule,
  type Ticket,
  type Workflow,
  workflowRoles,
} from "@herdr-board/core";
import { isTempFile } from "./atomic.ts";
import { type CounterProblem, isNotFound, KeyCounter, keyNumber } from "./keys.ts";
import type { DataFolder } from "./layout.ts";

/**
 * A file the engine couldn't use, and why. `path` is relative to the data
 * folder; for the global `workflow.toml`, which lives outside it, it is that
 * file's path as given in {@link LoadOptions.globalWorkflowPath}.
 */
export type StoreProblem = InvalidFile;

export interface LoadedProject {
  project: Project;
  /** Valid tickets by key. */
  tickets: Map<string, Ticket>;
  /** Valid schedules by id. */
  schedules: Map<string, Schedule>;
  counter: KeyCounter;
  /** Whether the project has its own `workflow.toml` (§6.4). */
  hasWorkflowFile: boolean;
  /** The text of each settings, workflow, ticket and schedule file read (valid or not), by absolute path. */
  texts: Map<string, string>;
}

export interface LoadOptions {
  /** The global config (§12.1), for the agent profile names the workflow may use. */
  global?: GlobalConfig | undefined;
  /** Text of the global `workflow.toml` (§6.4), if there is one. */
  globalWorkflow?: string | null | undefined;
  /** Where the global `workflow.toml` is, for problems in it. */
  globalWorkflowPath?: string | undefined;
}

/**
 * What is wrong with a project's settings in the global config's account
 * pool (§7.11): its own profiles, and its effective `[review] model_family`
 * against the profiles its effective workflow runs ({@link projectPoolProblems}),
 * with dotted paths into `project.toml`. Empty without a pool.
 */
export function projectPoolIssues(
  settings: Pick<ProjectConfig, "agents" | "review">,
  global: GlobalConfig | undefined,
  workflow: Pick<Workflow, "states">,
): FileIssue[] {
  const pool = global ? accountPool(global) : undefined;
  if (pool === undefined) return [];
  return projectPoolProblems(pool, settings, {
    globalReview: global?.review,
    globalProfiles: poolProfiles(global?.agents),
    roles: workflowRoles(workflow),
  }).map((p) => ({
    path: p.path.join("."),
    message: p.message,
  }));
}

/** The global workflow's path in problems when {@link LoadOptions.globalWorkflowPath} isn't given. */
export const GLOBAL_WORKFLOW_FILE = "~/.config/herdr-board/workflow.toml";

export interface LoadResult {
  /** Projects by slug, in slug order. */
  projects: Map<string, LoadedProject>;
  problems: StoreProblem[];
}

/** Loads every project in the data folder. */
export async function loadProjects(
  folder: DataFolder,
  options: LoadOptions = {},
): Promise<LoadResult> {
  const problems: StoreProblem[] = [];
  const projects = new Map<string, LoadedProject>();
  const prefixes = new Map<string, string>();
  const seen = new Set<string>();
  const report = (path: string, issues: readonly FileIssue[], outside = false) => {
    for (const issue of issues) {
      const entry = problem(folder, path, issue, outside);
      const id = JSON.stringify(entry);
      // A problem in the global workflow is found once per project; report it once.
      if (outside && seen.has(id)) continue;
      seen.add(id);
      problems.push(entry);
    }
  };

  const slugs = (await entries(folder.projects)).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const slug of slugs.sort()) {
    if (!ID_PATTERN.test(slug)) {
      report(folder.project(slug), [
        { path: "", message: "a project folder's name must be a lower-case id" },
      ]);
      continue;
    }
    const loaded = await loadProject(folder, slug, options, report);
    if (!loaded) continue;
    const prefix = loaded.project.key_prefix;
    const other = prefixes.get(prefix);
    if (other !== undefined) {
      report(folder.projectFile(slug), [
        {
          path: "key_prefix",
          message: `key prefix ${prefix} is already used by project ${other}; this project is not loaded`,
        },
      ]);
      continue;
    }
    prefixes.set(prefix, slug);
    projects.set(slug, loaded);
  }
  return { projects, problems };
}

/**
 * Loads one project: settings, workflow, tickets, schedules and key counter.
 * Problems go to `report`; `undefined` if the settings or workflow are unusable.
 */
export async function loadProject(
  folder: DataFolder,
  slug: string,
  options: LoadOptions,
  report: (path: string, issues: readonly FileIssue[], outside?: boolean) => void,
): Promise<LoadedProject | undefined> {
  const settingsPath = folder.projectFile(slug);
  const settingsText = await readText(settingsPath);
  if (settingsText === undefined) {
    report(settingsPath, [{ path: "", message: "the project has no project.toml" }]);
    return undefined;
  }
  const settings = parseProjectConfig(settingsText);
  if (!settings.ok) {
    report(settingsPath, settings.issues);
    return undefined;
  }

  const workflowPath = folder.workflowFile(slug);
  const profiles = new Set<string>([
    ...BUILTIN_PROFILES,
    ...Object.keys(options.global?.agents ?? {}),
    ...Object.keys(settings.value.agents ?? {}),
  ]);
  const workflowText = await readText(workflowPath);
  const workflow = loadWorkflow({
    global: options.globalWorkflow ?? null,
    project: workflowText ?? null,
    profiles: [...profiles],
    prMode: (settings.value.integrate?.mode ?? CONFIG_DEFAULTS.integrate.mode) === "pr",
  });
  if (!workflow.ok) {
    const globalPath = options.globalWorkflowPath ?? GLOBAL_WORKFLOW_FILE;
    let fromGlobal = false;
    for (const p of workflow.problems) {
      if (p.source === "global") {
        fromGlobal = true;
        report(globalPath, [{ path: p.path, message: p.message }], true);
        continue;
      }
      const where = p.source === "project" ? workflowPath : settingsPath;
      report(where, [
        { path: p.path, message: `${p.source} workflow: ${p.message}; the project is not loaded` },
      ]);
    }
    if (fromGlobal) {
      report(folder.project(slug), [
        {
          path: "",
          message: `the global workflow (${globalPath}) has problems; the project is not loaded`,
        },
      ]);
    }
    return undefined;
  }

  // Reported, but the project still loads: a run no account fits waits (§7.11).
  const pool = projectPoolIssues(settings.value, options.global, workflow.value);
  if (pool.length > 0) report(settingsPath, pool);

  const project: Project = { ...settings.value, slug, workflow: workflow.value };
  // Its pre-approved sets and clones against config.toml's sets (§7.12).
  const permissions = projectPermissionProblems(slug, project, options.global);
  if (permissions.errors.length > 0) {
    report(
      settingsPath,
      permissions.errors.map((p) => ({
        path: p.field ?? "",
        message: `${p.message}; the project is not loaded`,
      })),
    );
    return undefined;
  }
  const prefix = project.key_prefix;
  const ticketFiles = await markdownFiles(folder.tickets(slug));
  // A key_prefix changed while the engine was stopped (§12.5): the tickets'
  // keys still begin with the old one.
  const previous = previousPrefix(prefix, ticketFiles);
  if (previous !== undefined) {
    report(settingsPath, [
      {
        path: "key_prefix",
        message: `key_prefix can't change: it is ${previous}, which begins every ticket's key; put it back`,
      },
    ]);
    return undefined;
  }

  const texts = new Map<string, string>([[settingsPath, settingsText]]);
  if (workflowText !== undefined) texts.set(workflowPath, workflowText);
  const tickets = new Map<string, Ticket>();
  for (const name of ticketFiles) {
    const path = join(folder.tickets(slug), name);
    const loaded = await loadTicketFile(path, prefix);
    texts.set(path, loaded.text);
    if (loaded.ok) tickets.set(loaded.value.key, loaded.value);
    else report(path, loaded.issues);
  }

  const schedules = new Map<string, Schedule>();
  for (const name of await markdownFiles(folder.schedules(slug))) {
    const path = join(folder.schedules(slug), name);
    const loaded = await loadScheduleFile(path);
    texts.set(path, loaded.text);
    if (loaded.ok) schedules.set(loaded.value.id, loaded.value);
    else report(path, loaded.issues);
  }

  const counterProblems: CounterProblem[] = [];
  const counter = await KeyCounter.load(
    prefix,
    {
      counter: folder.keyCounter(slug),
      tickets: folder.tickets(slug),
      reviews: folder.reviews(slug),
    },
    counterProblems,
  );
  for (const p of counterProblems) report(p.path, [{ path: "", message: p.message }]);

  return {
    project,
    tickets,
    schedules,
    counter,
    hasWorkflowFile: workflowText !== undefined,
    texts,
  };
}

/**
 * The prefix the project's tickets were made with, when it isn't `prefix`:
 * no ticket file's key begins with `prefix`, and those named as keys all
 * begin with one other prefix. `undefined` otherwise (a ticket file named
 * otherwise is that file's problem alone).
 */
function previousPrefix(prefix: string, ticketFiles: readonly string[]): string | undefined {
  const others = new Set<string>();
  for (const name of ticketFiles) {
    const match = /^([A-Z][A-Z0-9]*)-[1-9][0-9]*\.md$/.exec(name);
    if (!match) continue;
    if (match[1] === prefix) return undefined;
    others.add(match[1] as string);
  }
  return others.size === 1 ? [...others][0] : undefined;
}

/** A file read and checked; `text` is what was read, valid or not. */
export type FileResult<T> = ({ ok: true; value: T } | { ok: false; issues: FileIssue[] }) & {
  text: string;
};

/** Reads and checks one ticket file. */
export async function loadTicketFile(path: string, prefix: string): Promise<FileResult<Ticket>> {
  const text = await readFile(path, "utf8");
  const key = basename(path).slice(0, -".md".length);
  if (keyNumber(prefix, key) === undefined) {
    return {
      ok: false,
      issues: [{ path: "", message: `a ticket file is named <KEY>.md with prefix ${prefix}` }],
      text,
    };
  }
  const parsed = parseTicket(text);
  if (!parsed.ok) return { ok: false, issues: [...parsed.issues], text };
  if (parsed.value.key !== key) {
    return {
      ok: false,
      issues: [{ path: "key", message: `the key must match the file name, ${key}` }],
      text,
    };
  }
  return { ok: true, value: parsed.value, text };
}

/** Reads and checks one schedule file. */
export async function loadScheduleFile(path: string): Promise<FileResult<Schedule>> {
  const text = await readFile(path, "utf8");
  const id = basename(path).slice(0, -".md".length);
  const parsed = parseSchedule(text);
  if (!parsed.ok) return { ok: false, issues: [...parsed.issues], text };
  if (parsed.value.id !== id) {
    return {
      ok: false,
      issues: [{ path: "id", message: `the id must match the file name, ${id}` }],
      text,
    };
  }
  return { ok: true, value: parsed.value, text };
}

/** A problem with `path` (absolute), as the store reports it. */
export function problem(
  folder: DataFolder,
  path: string,
  issue: FileIssue,
  outside = false,
): StoreProblem {
  return {
    path: outside ? path : relative(folder.root, path),
    message: issue.message,
    ...(issue.path ? { field: issue.path } : {}),
    ...(issue.line !== undefined ? { line: issue.line } : {}),
  };
}

async function markdownFiles(dir: string): Promise<string[]> {
  return (await entries(dir))
    .filter((e) => e.isFile() && e.name.endsWith(".md") && !isTempFile(e.name))
    .map((e) => e.name)
    .sort();
}

async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}
