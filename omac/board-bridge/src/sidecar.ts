/**
 * The `board-bridge` sidecar (spec §7.9). omac runs it outside the sandbox
 * and the sandboxed agent reaches it only through omac's facade. It:
 *
 * - exchanges the run's one-time code (`BOARD_BRIDGE_CODE`) for the run token
 *   at `POST /v1/runs/:id/bridge`, before it answers anything, so the code is
 *   spent before the agent could see it;
 * - forwards the operations of `routes.ts` to the engine with the run
 *   token, and refuses everything else with a 403 `bridge_refused`;
 * - never puts the token into an answer or a log line;
 * - names its own contract on everything it sends the engine (§4.6).
 */
import { matchRoute } from "./routes.ts";
import { MAY_BE_DONE, neverSent, type UpdatingTimes, UpdatingWait } from "./updating.ts";
import { BRIDGE_CONTRACT, BRIDGE_VERSION, CONTRACT_HEADER } from "./version.ts";

/** The largest request body the sidecar forwards (a review or a draft is far smaller). */
export const MAX_BODY_BYTES = 1024 * 1024;

export interface SidecarConfig {
  /** The engine's URL (`BOARD_URL`), without trailing slashes. */
  engineUrl: string;
  /** The run's id (`BOARD_RUN`). */
  runId: string;
  /** The one-time code (`BOARD_BRIDGE_CODE`). */
  code: string;
  /** The port omac picked (`SIDECAR_PORT`). */
  port: number;
}

/** A problem with the sidecar's environment or the code exchange. */
export class BridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeError";
  }
}

/** Reads the sidecar's settings from the environment omac gives it (`omac.yaml`). */
export function sidecarConfig(env: Record<string, string | undefined>): SidecarConfig {
  const missing = ["BOARD_URL", "BOARD_RUN", "BOARD_BRIDGE_CODE", "SIDECAR_PORT"].filter(
    (name) => !env[name],
  );
  if (missing.length > 0) {
    throw new BridgeError(
      `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set; ` +
        'board-bridge works only in an agent run the board engine started (sandbox = "omac")',
    );
  }
  const port = Number(env.SIDECAR_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new BridgeError(`SIDECAR_PORT is not a port: ${env.SIDECAR_PORT}`);
  }
  return {
    engineUrl: (env.BOARD_URL as string).replace(/\/+$/, ""),
    runId: env.BOARD_RUN as string,
    code: env.BOARD_BRIDGE_CODE as string,
    port,
  };
}

export interface ExchangeOptions {
  fetch?: typeof fetch;
  /** Tries when the engine can't be reached at all (default 3). */
  attempts?: number;
  /** Milliseconds between them (default 1000). */
  delayMs?: number;
  /**
   * Milliseconds one try may take (default 10 000): a hung engine mustn't
   * keep the sidecar from serving, so the agent gets `bridge_unavailable`.
   */
  timeoutMs?: number;
  /** How long an engine that is updating is waited for (`updating.ts`). */
  updating?: UpdatingTimes;
}

/**
 * Exchanges the one-time code for the run token (`POST /v1/runs/:id/bridge`,
 * §13.3). Only a request that got no answer is tried again: one the engine
 * answered may have spent the code. An engine that is updating refuses it
 * before it looks at the code (a 503 `updating`, §4.6), so it is tried until
 * the update is over. A try that timed out may have reached
 * the engine, so a refusal after it says the code may be spent already.
 */
export async function exchangeCode(
  engineUrl: string,
  runId: string,
  code: string,
  options: ExchangeOptions = {},
): Promise<string> {
  const fetcher = options.fetch ?? fetch;
  const attempts = options.attempts ?? 3;
  const url = `${engineUrl}/v1/runs/${encodeURIComponent(runId)}/bridge`;
  let response: Response | undefined;
  let lastError: unknown;
  // A try that got no answer (a timeout, a reset) may have reached the engine
  // and spent the code; one that couldn't connect can't have.
  let unanswered: unknown;
  const updating = new UpdatingWait(options.updating);
  let body: ExchangeAnswer | null = null;
  for (let failed = 0; ; ) {
    try {
      const answer = await fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CONTRACT_HEADER]: String(BRIDGE_CONTRACT),
        },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      body = (await answer.json().catch(() => null)) as ExchangeAnswer | null;
      if (answer.status === 503 && body?.error?.code === "updating") {
        if (await updating.again("updating")) continue;
      }
      response = answer;
      break;
    } catch (error) {
      lastError = error;
      if (!neverSent(error)) unanswered = error;
    }
    if (await updating.again("unreachable")) continue;
    if (++failed >= attempts) break;
    await Bun.sleep(options.delayMs ?? 1000);
  }
  if (response === undefined) {
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new BridgeError(`can't reach the board engine at ${engineUrl}: ${reason}`);
  }
  if (response.status === 409 && body?.error?.code === "contract_mismatch") {
    throw new BridgeError(contractProblem(body.error.details ?? {}));
  }
  if (!response.ok) {
    const message = typeof body?.error?.message === "string" ? body.error.message : "";
    const earlier =
      unanswered === undefined
        ? ""
        : `; an earlier try got no answer (${unanswered instanceof Error ? unanswered.message : String(unanswered)}) and may have spent the code`;
    throw new BridgeError(
      `the board engine refused the bridge code (${response.status}${message ? `: ${message}` : ""})${earlier}`,
    );
  }
  if (typeof body?.token !== "string" || body.token === "") {
    throw new BridgeError("the board engine's answer to the bridge code has no token");
  }
  return body.token;
}

interface ExchangeAnswer {
  token?: unknown;
  error?: { code?: unknown; message?: unknown; details?: Record<string, unknown> };
}

/**
 * Why the engine refused the bridge's contract (§4.6): which side is older,
 * and how to rebuild the bridge.
 */
function contractProblem(details: Record<string, unknown>): string {
  const version = typeof details.version === "string" ? details.version : "?";
  const min = typeof details.min_contract === "number" ? details.min_contract : undefined;
  const max = typeof details.contract === "number" ? details.contract : undefined;
  const range =
    min === undefined || max === undefined ? "?" : min === max ? `${max}` : `${min}–${max}`;
  const older = min !== undefined && BRIDGE_CONTRACT < min;
  return (
    `board-bridge ${BRIDGE_VERSION} (contract ${BRIDGE_CONTRACT}) is too ${older ? "old" : "new"} ` +
    `for the board engine ${version} (contract ${range}); rebuild the skill from a checkout ` +
    "that matches the engine (omac/board-bridge/install/install.sh)"
  );
}

/** An error answer in the engine's format (§13.3). */
export function errorResponse(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

export interface BridgeOptions {
  engineUrl: string;
  runId: string;
  /** The run token, or `null` when the exchange failed (`problem` says why). */
  token: string | null;
  problem?: string;
  fetch?: typeof fetch;
  /** One line per request; never given the token. */
  log?: (line: string) => void;
}

/** Answers the facade's requests: the health check and the operations of `routes.ts`. */
export class Bridge {
  private readonly fetcher: typeof fetch;
  private readonly log: (line: string) => void;

  constructor(private readonly options: BridgeOptions) {
    this.fetcher = options.fetch ?? fetch;
    this.log = options.log ?? (() => {});
  }

  async handle(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const response = await this.answer(request, pathname, searchParams);
    this.log(`${request.method} ${pathname} ${response.status}`);
    return response;
  }

  private async answer(request: Request, path: string, query: URLSearchParams): Promise<Response> {
    const { runId, token, problem } = this.options;
    if (request.method === "GET" && path === "/status") {
      return Response.json({
        ok: true,
        run: runId,
        ready: token !== null,
        problem: problem ?? null,
      });
    }
    const match = matchRoute(request.method, path, query);
    if (match === null) {
      return errorResponse(
        403,
        "bridge_refused",
        "board-bridge forwards only board submit, review submit, ticket new, draft submit, " +
          "ticket show and permissions request, and a project chat's reply and reads",
      );
    }
    if (token === null) {
      return errorResponse(
        503,
        "bridge_unavailable",
        `board-bridge has no run token: ${problem ?? "the code exchange failed"}`,
      );
    }
    let body: string | undefined;
    if (request.method === "POST") {
      const read = await readJsonBody(request);
      if (read instanceof Response) return read;
      if (match.operation === "ticket_new" && typeof read.value.discovered_from !== "string") {
        return errorResponse(
          403,
          "bridge_refused",
          "an agent run creates only discovered tickets: give --discovered-from <KEY>",
        );
      }
      body = read.text;
    }
    return this.forward(request.method, match.path, token, body);
  }

  private async forward(
    method: string,
    path: string,
    token: string,
    body: string | undefined,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      [CONTRACT_HEADER]: String(BRIDGE_CONTRACT),
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    let answer: string;
    try {
      response = await this.fetcher(`${this.options.engineUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      answer = await response.text();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (method !== "GET" && !neverSent(error)) {
        // Another code: the in-sandbox board mustn't send this one again.
        return errorResponse(
          502,
          "engine_no_answer",
          `the connection to the board engine broke before it answered: ${reason}; ${MAY_BE_DONE}`,
        );
      }
      return errorResponse(502, "engine_unreachable", `can't reach the board engine: ${reason}`);
    }
    // Only the status and the body go back; the engine never echoes the token,
    // and should it ever, the sandbox still doesn't get it.
    const text = answer.replaceAll(token, "[run token]");
    return new Response(text, {
      status: response.status,
      headers: {
        "content-type": response.headers.get("content-type") ?? "application/json",
      },
    });
  }
}

/** The request's body as a JSON object, or the error answer. */
async function readJsonBody(
  request: Request,
): Promise<{ text: string; value: Record<string, unknown> } | Response> {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return errorResponse(413, "body_too_large", `the body is larger than ${MAX_BODY_BYTES} bytes`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return errorResponse(400, "invalid_body", "the body is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return errorResponse(400, "invalid_body", "the body is not a JSON object");
  }
  return { text, value: value as Record<string, unknown> };
}

/**
 * Starts the sidecar: exchanges the code, then listens on
 * `127.0.0.1:<SIDECAR_PORT>` (never another address). A failed exchange
 * still starts it, so the agent gets a `bridge_unavailable` with the reason
 * instead of omac's `sidecar-down`.
 */
export async function startSidecar(
  env: Record<string, string | undefined>,
  options: { fetch?: typeof fetch; log?: (line: string) => void; exchange?: ExchangeOptions } = {},
): Promise<{ bridge: Bridge; server: ReturnType<typeof Bun.serve> }> {
  const config = sidecarConfig(env);
  const log = options.log ?? ((line: string) => console.error(`board-bridge: ${line}`));
  let token: string | null = null;
  let problem: string | undefined;
  try {
    token = await exchangeCode(config.engineUrl, config.runId, config.code, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...options.exchange,
    });
    log(`run ${config.runId}: connected to ${config.engineUrl}`);
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
    log(`run ${config.runId}: ${problem}`);
  }
  const bridge = new Bridge({
    engineUrl: config.engineUrl,
    runId: config.runId,
    token,
    ...(problem !== undefined ? { problem } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    log,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: config.port,
    fetch: (request) => bridge.handle(request),
  });
  return { bridge, server };
}
