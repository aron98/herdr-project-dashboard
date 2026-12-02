/** The global config file (§12.1): `~/.config/herdr-board/config.toml`. */
import { parse as parseToml } from "smol-toml";
import { type GlobalConfig, GlobalConfigSchema } from "../model/index.ts";
import type { FileResult } from "./front-matter.ts";

/** Parses and validates a global `config.toml`. Defaults are not filled in. */
export function parseGlobalConfig(text: string): FileResult<GlobalConfig> {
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
  const parsed = GlobalConfigSchema.safeParse(data);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  };
}
