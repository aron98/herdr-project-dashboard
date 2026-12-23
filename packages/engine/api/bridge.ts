/**
 * `POST /v1/runs/:id/bridge` (§7.9, §13.3): the `board-bridge` sidecar of an
 * omac run exchanges the run's one-time code for its run token. The request
 * carries no bearer token: the code in its body is the credential (§13.2).
 */

import { BridgeCodeRefusedError, type Store } from "../store/store.ts";
import { ApiError, badRequest, forbidden, json } from "./errors.ts";
import { generateToken } from "./token.ts";

const BRIDGE_PATH = /^\/v1\/runs\/([^/]+)\/bridge$/;

/**
 * The most an exchange's body may hold. A code is 64 characters or fewer,
 * so `{ "code": … }` fits many times over; the endpoint takes no bearer
 * token, so it never reads more than this.
 */
export const BRIDGE_BODY_LIMIT = 1024;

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

/**
 * Spends a run's code for its token; see {@link bridgeExchange}. `check`
 * runs after the code is checked and before it is spent, and may refuse by
 * throwing; it returns the sidecar's contract, kept on the run (§4.6).
 */
export type BridgeExchange = (
  runId: string,
  code: string,
  check?: () => number | undefined,
) => Promise<string>;

/** The exchange against the store: a code works once, then the run has a new token. */
export function bridgeExchange(store: Store, now: () => Date): BridgeExchange {
  return async (runId, code, check) => {
    const token = generateToken();
    await store.exchangeBridgeCode(runId, code, now(), token, check);
    return token;
  };
}

/**
 * Answers `POST /v1/runs/:id/bridge`: `{ code }` → `{ token }`, or a 403
 * `bridge_code_refused` with one message for every refusal, naming neither
 * the run nor why (§13.2). `check` is passed on to the exchange: the
 * sidecar's contract (§4.6).
 */
export async function answerBridge(
  request: Request,
  runId: string,
  exchange: BridgeExchange,
  check?: () => number | undefined,
): Promise<Response> {
  const body = await readCappedJson(request, BRIDGE_BODY_LIMIT);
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
    return json({ token: await exchange(runId, code, check) });
  } catch (error) {
    if (error instanceof BridgeCodeRefusedError) {
      throw forbidden(error.message, "bridge_code_refused");
    }
    throw error;
  }
}

function tooLarge(limit: number): ApiError {
  return new ApiError(413, "payload_too_large", `the request body is over ${limit} bytes`);
}

/**
 * Reads a JSON body of at most `limit` bytes, and stops reading past it: a
 * longer body is a 413 `payload_too_large`, one that isn't JSON a 400
 * `invalid_json`.
 */
async function readCappedJson(request: Request, limit: number): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(limit);
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw tooLarge(limit);
      }
      chunks.push(value);
    }
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("invalid_json", "the request body is not valid JSON");
  }
}
