/**
 * How the CLI reaches the engine (§12.4, §13): the URL and the token come
 * from `BOARD_URL` and `BOARD_TOKEN` (set in an agent's run, §7.6), else from
 * `client.toml` and its token file, else the defaults on this machine.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ApiErrorBody,
  ApiErrorBodySchema,
  CLIENT_CONFIG_DEFAULTS,
  type ClientConfig,
  parseClientConfig,
} from "@herdr-board/core";
import { expandHome } from "@herdr-board/engine/main";
import type { CliContext } from "./context.ts";

/** A command that failed; `board` prints the message and exits with `exitCode`. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    /** The engine's error answer, printed as it is with `--json`. */
    readonly body?: ApiErrorBody,
  ) {
    super(message);
    this.name = "CliError";
  }
}

/** Reads `client.toml` from the config folder; a missing file is an empty config. */
export async function loadClientConfig(configDir: string): Promise<ClientConfig> {
  const path = join(configDir, "client.toml");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed = parseClientConfig(text);
  if (parsed.ok) return parsed.value;
  const issues = parsed.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
  throw new CliError(`${path}: ${issues.join("; ")}`);
}

/** The engine's base URL, without trailing slashes. */
export async function engineUrl(context: CliContext): Promise<string> {
  const fromEnv = context.env.BOARD_URL;
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const config = await loadClientConfig(context.configDir);
  return (config.url ?? CLIENT_CONFIG_DEFAULTS.url).replace(/\/+$/, "");
}

/** The token file `client.toml` names, else `~/.config/herdr-board/token`. */
export async function tokenFile(context: CliContext): Promise<string> {
  const config = await loadClientConfig(context.configDir);
  return expandHome(config.token_file ?? CLIENT_CONFIG_DEFAULTS.token_file, context.home);
}

/** The token to send: `BOARD_TOKEN`, else the token file `client.toml` names. */
export async function engineToken(context: CliContext): Promise<string> {
  const fromEnv = context.env.BOARD_TOKEN;
  if (fromEnv) return fromEnv;
  const path = await tokenFile(context);
  let token: string;
  try {
    token = (await readFile(path, "utf8")).trim();
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "it doesn't exist" : error;
    throw new CliError(
      `can't read the token file ${path} (${reason instanceof Error ? reason.message : reason}); ` +
        "the engine writes it on its first start (board engine start)",
    );
  }
  if (token === "") throw new CliError(`the token file ${path} is empty`);
  return token;
}

/** A client of the engine's API with the human (or run) token. */
export class EngineClient {
  constructor(
    readonly url: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  static async connect(context: CliContext): Promise<EngineClient> {
    return new EngineClient(
      await engineUrl(context),
      await engineToken(context),
      context.fetch ?? fetch,
    );
  }

  get<T>(path: string): Promise<T> {
    return this.call<T>("GET", path);
  }

  post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.call<T>("POST", path, body);
  }

  patch<T>(path: string, body: unknown): Promise<T> {
    return this.call<T>("PATCH", path, body);
  }

  /**
   * Calls the API. An error answer is a {@link CliError} with the engine's
   * message and body; an engine that can't be reached is one that says so.
   */
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new CliError(
        `can't reach the engine at ${this.url}: ${error instanceof Error ? error.message : error}\n` +
          "Is it running? Start it with: board engine start",
      );
    }
    const text = await response.text();
    let json: unknown;
    try {
      json = text === "" ? {} : JSON.parse(text);
    } catch {
      throw new CliError(`the engine at ${this.url} answered ${response.status} with no JSON`);
    }
    if (response.ok) return json as T;
    const parsed = ApiErrorBodySchema.safeParse(json);
    if (!parsed.success) {
      throw new CliError(`the engine at ${this.url} answered ${response.status}`);
    }
    throw new CliError(describeApiError(parsed.data), 1, parsed.data);
  }
}

/** The engine's error as lines: its message, then its problems or reasons. */
export function describeApiError(body: ApiErrorBody): string {
  const { code, message, details } = body.error;
  const lines = [`${message} (${code})`];
  const problems = details?.problems;
  if (Array.isArray(problems)) {
    for (const p of problems as { field?: string; message?: string; path?: string }[]) {
      const where = p.field ?? p.path;
      lines.push(`  - ${where ? `${where}: ` : ""}${p.message ?? JSON.stringify(p)}`);
    }
  }
  // A rejected transition's reasons (§13.3), with the guard that failed.
  const reasons = details?.reasons;
  if (Array.isArray(reasons)) {
    for (const r of reasons as { code?: string; guard?: string; message?: string }[]) {
      const code = r.guard ? `${r.code} ${r.guard}` : r.code;
      lines.push(`  - ${code}: ${r.message ?? ""}`);
    }
  }
  return lines.join("\n");
}
