/** Project settings files (§12.2): `projects/<slug>/project.toml`. */
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { type ProjectConfig, ProjectConfigSchema } from "../model/index.ts";
import type { FileResult } from "./front-matter.ts";

/** Parses and validates a `project.toml` file. Defaults are not filled in (§5.3). */
export function parseProjectConfig(text: string): FileResult<ProjectConfig> {
  let data: unknown;
  try {
    data = parseToml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const line = /line (\d+)/.exec(message)?.[1];
    return {
      ok: false,
      issues: [
        { path: "", message: `invalid TOML: ${message}`, ...(line ? { line: Number(line) } : {}) },
      ],
    };
  }
  const parsed = ProjectConfigSchema.safeParse(data);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  };
}

/**
 * Writes a `project.toml` file. The engine writes it afresh, so comments in
 * the file it replaces aren't kept.
 */
export function serialiseProjectConfig(config: ProjectConfig): string {
  return `${stringifyToml(withoutUndefined(config))}\n`;
}

/** A copy without `undefined` values, which TOML can't hold. */
function withoutUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
