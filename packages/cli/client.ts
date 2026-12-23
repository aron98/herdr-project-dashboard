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
  BOARD_CONTRACT,
  CLIENT_CONFIG_DEFAULTS,
  type ClientConfig,
  CONTRACT_HEADER,
  CONTRACT_MISMATCH,
  ContractMismatchDetailsSchema,
  compareVersions,
  contractSkew,
  parseClientConfig,
} from "@herdr-board/core";
import { ENGINE_VERSION } from "@herdr-board/engine";
import { expandHome } from "@herdr-board/engine/main";
import type { CliContext } from "./context.ts";
import { skewMessage } from "./contract.ts";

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

/** How long a request refused with `updating` is tried again, from the first refusal (§4.6). */
export const UPDATING_RETRY_MS = 10 * 60_000;
const UPDATING_POLL_MS = 2_000;

/**
 * The engine didn't do the request: it couldn't be connected to, or the
 * request only reads. {@link EngineClient.call} may try again.
 */
class UnreachableError extends CliError {}

/**
 * The errors of `fetch` that only come up before anything is sent: a refused
 * connection, and a host name that isn't found. After any other (a reset, a
 * timeout) the engine may have taken the request. So may it after an
 * unreachable network or host (`ENETUNREACH`, `EHOSTUNREACH`), which the
 * system also reports on a connection that was open already. board-bridge has
 * the same list (`omac/board-bridge/src/updating.ts`).
 */
const NOT_SENT = new Set(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"]);

function neverSent(error: unknown): boolean {
  return NOT_SENT.has(String((error as { code?: unknown } | null)?.code));
}

/** A 503 `updating`; a 409 with that code (`/v1/engine/update`) isn't one. */
class UpdatingError extends CliError {}

/** What an {@link EngineClient} does while the engine updates. */
export interface UpdatingOptions {
  retryMs?: number | undefined;
  pollMs?: number | undefined;
  /** Says once that it waits. */
  note?: (text: string) => void;
}

export interface CallOptions {
  /** The engine may take many minutes to answer (it downloads a release first). */
  slow?: boolean;
}

/** A client of the engine's API with the human (or run) token. */
export class EngineClient {
  constructor(
    readonly url: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly updating: UpdatingOptions = {},
  ) {}

  static async connect(context: CliContext): Promise<EngineClient> {
    return new EngineClient(
      await engineUrl(context),
      await engineToken(context),
      context.fetch ?? fetch,
      {
        retryMs: context.updatingRetryMs,
        pollMs: context.updatingPollMs,
        note: (text) => context.err(text),
      },
    );
  }

  get<T>(path: string): Promise<T> {
    return this.call<T>("GET", path);
  }

  post<T>(path: string, body: unknown = {}, options: CallOptions = {}): Promise<T> {
    return this.call<T>("POST", path, body, options);
  }

  patch<T>(path: string, body: unknown): Promise<T> {
    return this.call<T>("PATCH", path, body);
  }

  /**
   * Calls the API, naming this `board`'s contract (§4.6). An error answer is
   * a {@link CliError} with the engine's message and body; an engine that
   * can't be reached is one that says so. An engine of another contract
   * (`contract_mismatch`), or an older one without the endpoint, is one
   * that says which side is older and how to update it.
   *
   * An engine that is updating (a 503 `updating`) is asked again for up to
   * {@link UPDATING_RETRY_MS}, also while it is gone after such an answer. A
   * change that it may have taken (the connection broke after it was sent) is
   * never repeated: the error says that it may have been done.
   */
  async call<T>(
    method: string,
    path: string,
    body?: unknown,
    options: CallOptions = {},
  ): Promise<T> {
    let until: number | undefined;
    for (;;) {
      try {
        return await this.once<T>(method, path, body, options);
      } catch (error) {
        const updating = error instanceof UpdatingError;
        if (updating && until === undefined) {
          until = performance.now() + (this.updating.retryMs ?? UPDATING_RETRY_MS);
          this.updating.note?.("The engine is updating; waiting until it takes this…");
        }
        if (!updating && !(error instanceof UnreachableError)) throw error;
        if (until === undefined || performance.now() >= until) throw error;
        await Bun.sleep(this.updating.pollMs ?? UPDATING_POLL_MS);
      }
    }
  }

  private async once<T>(
    method: string,
    path: string,
    body: unknown,
    options: CallOptions,
  ): Promise<T> {
    let response: Response;
    let text: string;
    try {
      response = await this.fetcher(`${this.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          [CONTRACT_HEADER.toLowerCase()]: String(BOARD_CONTRACT),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Bun gives up on a silent answer after 5 minutes otherwise.
        ...(options.slow ? { timeout: false } : {}),
      } as RequestInit);
      text = await response.text();
    } catch (error) {
      const reason = error instanceof Error ? error.message : error;
      if (method !== "GET" && !neverSent(error)) {
        throw new CliError(
          `the connection to the engine at ${this.url} broke before it answered: ${reason}\n` +
            "This may have been done: check before you run it again",
        );
      }
      throw new UnreachableError(
        `can't reach the engine at ${this.url}: ${reason}\n` +
          "Is it running? Start it with: board engine start",
      );
    }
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
    if (response.status === 503 && parsed.data.error.code === "updating") {
      throw new UpdatingError(describeApiError(parsed.data), 1, parsed.data);
    }
    const skew = this.skewOf(parsed.data);
    if (skew !== undefined) throw new CliError(skew, 1, parsed.data);
    if (response.status === 404 && parsed.data.error.message.startsWith("no such endpoint")) {
      const older = await this.olderEngine(path);
      if (older !== undefined) throw new CliError(older, 1, parsed.data);
    }
    throw new CliError(describeApiError(parsed.data), 1, parsed.data);
  }

  /** What to say for a `contract_mismatch`, if the error is one. */
  private skewOf(body: ApiErrorBody): string | undefined {
    if (body.error.code !== CONTRACT_MISMATCH) return undefined;
    const details = ContractMismatchDetailsSchema.safeParse(body.error.details);
    if (!details.success) return undefined;
    const skew = contractSkew(details.data.client_contract, details.data);
    return skew === undefined ? undefined : skewMessage(skew, details.data, this.url);
  }

  /**
   * An endpoint the engine doesn't have: if it is older than this `board`,
   * says so (§4.6). Asks `/v1/health`, which every contract may read.
   */
  private async olderEngine(path: string): Promise<string | undefined> {
    let version: string;
    try {
      const response = await this.fetcher(`${this.url}/v1/health`, {
        headers: {
          authorization: `Bearer ${this.token}`,
          [CONTRACT_HEADER.toLowerCase()]: String(BOARD_CONTRACT),
        },
      });
      if (!response.ok) return undefined;
      // Only the version: a newer engine's health may hold more.
      const health = (await response.json()) as { version?: unknown } | null;
      if (typeof health?.version !== "string") return undefined;
      version = health.version;
    } catch {
      return undefined;
    }
    if (compareVersions(version, ENGINE_VERSION) >= 0) return undefined;
    const endpoint = path.split("?")[0];
    return (
      `the engine at ${this.url} (version ${version}) is older than this board (${ENGINE_VERSION}) ` +
      `and doesn't have ${endpoint} yet.
Update the engine: board engine update`
    );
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
