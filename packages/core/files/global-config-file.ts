/**
 * The global config file (§12.1), `~/.config/herdr-board/config.toml`, and
 * the clients' `client.toml` (§12.4) next to it.
 */
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import type { z } from "zod";
import {
  type ClientConfig,
  ClientConfigSchema,
  type GlobalConfig,
  GlobalConfigSchema,
} from "../model/index.ts";
import type { FileResult } from "./front-matter.ts";

/** Parses and validates a global `config.toml`. Defaults are not filled in. */
export function parseGlobalConfig(text: string): FileResult<GlobalConfig> {
  return parseTomlFile(text, GlobalConfigSchema);
}

/** Writes a global config as TOML; {@link parseGlobalConfig} reads it back the same. */
export function formatGlobalConfig(config: GlobalConfig): string {
  const text = stringifyToml(config).trim();
  return text === "" ? "" : `${text}\n`;
}

/** Parses and validates a `client.toml`. Defaults are not filled in. */
export function parseClientConfig(text: string): FileResult<ClientConfig> {
  return parseTomlFile(text, ClientConfigSchema);
}

function parseTomlFile<S extends z.ZodType>(text: string, schema: S): FileResult<z.infer<S>> {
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
  const parsed = schema.safeParse(data);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  };
}
