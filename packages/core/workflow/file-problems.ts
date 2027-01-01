import type { InvalidFile } from "../model/api.ts";

/**
 * The engine's problems with a project's workflow (`board workflow validate
 * <project>`, §13.4), one line each: those `/v1/health` lists for its
 * folder, its `project.toml` and `workflow.toml`, and the global one. While
 * a file is invalid the engine keeps the version it loaded before.
 */
export function workflowFileProblems(project: string, files: readonly InvalidFile[]): string[] {
  const dir = `projects/${project}`;
  return files
    .filter(
      ({ path }) =>
        path === dir ||
        path === `${dir}/project.toml` ||
        path === `${dir}/workflow.toml` ||
        (!path.startsWith("projects/") && path.endsWith("workflow.toml")),
    )
    .map(({ path, field, message }) => `${path}${field ? ` ${field}` : ""}: ${message}`);
}
