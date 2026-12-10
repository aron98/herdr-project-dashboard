/**
 * `POST /v1/runs/:id/bridge` (§7.9, §13.3): the `board-bridge` sidecar of an
 * omac run exchanges the run's one-time code for its run token. The request
 * carries no bearer token: the code in its body is the credential (§13.2).
 */

import { BridgeCodeRefusedError, type Store } from "../store/store.ts";
import { badRequest, forbidden, json, readJson } from "./errors.ts";
import { generateToken } from "./token.ts";

const BRIDGE_PATH = /^\/v1\/runs\/([^/]+)\/bridge$/;

/**
 * The run id when the request is a bridge exchange, else `undefined`. Only
 * `POST` is exempt from the bearer token; other methods on the path are
 * authenticated like any request (and find no route).
 */
export function bridgeRunId(method: string, pathname: string): string | undefined {
  const match = BRIDGE_PATH.exec(pathname);
  if (match === null || method !== "POST") return undefined;
  try {
    return decodeURIComponent(match[1] as string);
  } catch {
    return undefined;
  }
}

/** Spends a run's code for its token; see {@link bridgeExchange}. */
export type BridgeExchange = (runId: string, code: string) => Promise<string>;

/** The exchange against the store: a code works once, then the run has a new token. */
export function bridgeExchange(store: Store, now: () => Date): BridgeExchange {
  return async (runId, code) => {
    const token = generateToken();
    await store.exchangeBridgeCode(runId, code, now(), token);
    return token;
  };
}

/**
 * Answers `POST /v1/runs/:id/bridge`: `{ code }` → `{ token }`, or a 403
 * `bridge_code_refused` with one message for every refusal, naming neither
 * the run nor why (§13.2).
 */
export async function answerBridge(
  request: Request,
  runId: string,
  exchange: BridgeExchange,
): Promise<Response> {
  const body = await readJson(request);
  const code =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as { code?: unknown }).code
      : undefined;
  if (typeof code !== "string" || code === "") {
    throw badRequest("invalid_request", 'the body must be { "code": "<the run\'s bridge code>" }', {
      field: "code",
    });
  }
  try {
    return json({ token: await exchange(runId, code) });
  } catch (error) {
    if (error instanceof BridgeCodeRefusedError) {
      throw forbidden(error.message, "bridge_code_refused");
    }
    throw error;
  }
}
