/**
 * New project (§3.1): the settings `board project add` takes and a clone
 * path per node, and what Create sends (`POST /v1/projects`). The slug and
 * the key prefix can't change later (§12.5), so the form says so.
 */
import { codeOf, type FormProblems, formProblems, messageOf } from "./refusal.ts";

export const PROJECTS_PATH = "/v1/projects";

export const PROJECT_FIELDS = Object.freeze([
  "slug",
  "name",
  "key_prefix",
  "repo",
  "base_branch",
  "default_node",
  "max_agents",
] as const);

type SettingField = (typeof PROJECT_FIELDS)[number];
/** A setting, or a node's clone (`clone:gpu-box`). */
export type ProjectField = SettingField | `clone:${string}`;

/** The form's text, by field. */
export type ProjectText = Partial<Record<ProjectField, string>>;

export const PROJECT_FIELD_INFO: Readonly<
  Record<SettingField, { label: string; hint: string; required: boolean }>
> = Object.freeze({
  slug: { label: "Slug", hint: "a-z, 0-9, - and _; can't change later", required: true },
  name: { label: "Name", hint: "as the views show it", required: true },
  key_prefix: {
    label: "Key prefix",
    hint: "DASH gives DASH-1; can't change later",
    required: true,
  },
  repo: { label: "Repository", hint: "git@github.com:example/dash.git", required: true },
  base_branch: { label: "Base branch", hint: "main", required: false },
  default_node: { label: "Default node", hint: "the global one", required: false },
  max_agents: { label: "Max agents", hint: "the global limit", required: false },
});

const CLONE = "clone:";

export function cloneField(node: string): ProjectField {
  return `${CLONE}${node}`;
}

export function projectFieldLabel(field: ProjectField): string {
  return field.startsWith(CLONE)
    ? `Clone on ${field.slice(CLONE.length)}`
    : PROJECT_FIELD_INFO[field as SettingField].label;
}

/** Whether anything was filled in, so leaving the form asks first. */
export function projectFormDirty(text: ProjectText): boolean {
  return Object.values(text).some((value) => value !== undefined && value.trim() !== "");
}

/** The required fields still empty, by label. */
export function missingProjectFields(text: ProjectText): string[] {
  return PROJECT_FIELDS.filter(
    (field) => PROJECT_FIELD_INFO[field].required && (text[field] ?? "").trim() === "",
  ).map(projectFieldLabel);
}

/** What Create sends: the fields filled in, and the clones under their nodes. */
export function newProjectBody(text: ProjectText): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const nodes: Record<string, { clone: string }> = {};
  for (const [field, raw] of Object.entries(text)) {
    const value = raw?.trim() ?? "";
    if (value === "") continue;
    if (field.startsWith(CLONE)) nodes[field.slice(CLONE.length)] = { clone: value };
    // A text that is no number goes as it is, so the engine says what is wrong.
    else if (field === "max_agents") body[field] = /^-?\d+$/.test(value) ? Number(value) : value;
    else body[field] = value;
  }
  if (Object.keys(nodes).length > 0) body.nodes = nodes;
  return body;
}

/** Why Create failed, by field. */
export function newProjectProblems(error: unknown): FormProblems {
  const taken = { project_exists: "slug", key_prefix_taken: "key_prefix" } as const;
  const code = codeOf(error);
  if (code === "project_exists" || code === "key_prefix_taken") {
    const field = taken[code];
    return {
      message: `Not created: ${projectFieldLabel(field)} has a problem`,
      fields: new Map([[field, [messageOf(error)]]]),
    };
  }
  return formProblems(error, "Not created", (path) => {
    const [head = "", node] = path.split(".");
    const field =
      head === "nodes" && node !== undefined
        ? cloneField(node)
        : (PROJECT_FIELDS as readonly string[]).includes(head)
          ? (head as SettingField)
          : null;
    return field === null ? null : { field, label: projectFieldLabel(field) };
  });
}
