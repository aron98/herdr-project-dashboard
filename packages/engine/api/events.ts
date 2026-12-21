/**
 * The change feed (§13.1), in two forms with the same content:
 *
 * - `GET /v1/events?since=<cursor>`, a long poll: it answers at once if there
 *   are changes after the cursor, otherwise when one happens or after 20 s.
 * - `GET /v1/events/ws`, a WebSocket. Clients can't send credential headers on
 *   it (spike S1), so the first message carries the token, `{"token": "…"}`,
 *   optionally with `"since": "<cursor>"` to resume (§13.2), and the client's
 *   `"contract"` (§4.6). The socket is closed if no valid token arrives
 *   within 5 s, and with 4426 if the engine doesn't serve the contract.
 *
 * Both answer with {@link ChangeBatch}es: `{ cursor, changes, reset }`.
 */
import { FeedHelloSchema, WS_CLOSE_CONTRACT, WS_MAX_MESSAGE } from "@herdr-board/core";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { Change, ChangeBatch, ChangeLog } from "../store/changes.ts";
import { InvalidCursorError } from "../store/changes.ts";
import {
  contractRefusal,
  ENGINE_CONTRACT,
  type EngineContract,
  helloContract,
} from "./contract.ts";
import { ApiError, badRequest, json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";
import type { HumanAuth } from "./session.ts";

export const EVENTS_PATH = "/v1/events";
export const EVENTS_WS_PATH = "/v1/events/ws";

export interface FeedOptions {
  /** How long a long poll waits for a change (§13.1: 20 s, under the mods' ~30 s fetch limit). */
  pollTimeoutMs: number;
  /** How long a WebSocket may go without a valid token (§13.2: 5 s). */
  wsAuthTimeoutMs: number;
}

export const DEFAULT_FEED_OPTIONS: FeedOptions = { pollTimeoutMs: 20_000, wsAuthTimeoutMs: 5_000 };

/** WebSocket close code for a missing, malformed or wrong token: policy violation. */
export const WS_CLOSE_POLICY = 1008;

/** The largest message a feed client may send; the first one holds a token and a cursor. */
export const FEED_MAX_PAYLOAD = WS_MAX_MESSAGE;

/** WebSocket close code for a message that is too big. */
export const WS_CLOSE_TOO_BIG = 1009;

export function eventRoutes(router: Router, context: ApiContext): void {
  router.get(EVENTS_PATH, async ({ request, url }) => {
    const since = url.searchParams.get("since") || undefined;
    const batch = await readFeed(context.store.changes, since, () =>
      context.store.changes.wait(since, {
        timeoutMs: context.feed.pollTimeoutMs,
        signal: request.signal,
      }),
    );
    return json(batch);
  });
  // Reached only by a request that isn't a WebSocket upgrade.
  router.get(EVENTS_WS_PATH, () => {
    throw new ApiError(426, "upgrade_required", "this endpoint is a WebSocket", {
      upgrade: "websocket",
    });
  });
}

async function readFeed(
  log: ChangeLog,
  since: string | undefined,
  read: () => Promise<ChangeBatch>,
): Promise<ChangeBatch> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      throw badRequest("invalid_cursor", error.message, {
        since,
        cursor: log.cursor(),
      });
    }
    throw error;
  }
}

/** Is this request a WebSocket upgrade for the change feed? */
export function isFeedUpgrade(request: Request, pathname: string): boolean {
  return (
    pathname === EVENTS_WS_PATH &&
    request.method === "GET" &&
    request.headers.get("upgrade")?.toLowerCase() === "websocket"
  );
}

/** What the server keeps for each feed socket. */
export interface FeedSocket {
  kind: "feed";
  authenticated: boolean;
  /** The web session the upgrade carried (§13.2); the first message then needs no token. */
  webSession?: string;
  timer?: ReturnType<typeof setTimeout>;
  unsubscribe?: () => void;
}

export function newFeedSocket(session?: string): FeedSocket {
  return session === undefined
    ? { kind: "feed", authenticated: false }
    : { kind: "feed", authenticated: false, webSession: session };
}

/** The `websocket` handlers for `Bun.serve`. */
export function feedWebSocket(
  log: ChangeLog,
  auth: HumanAuth,
  options: FeedOptions,
  contract: EngineContract = ENGINE_CONTRACT,
): WebSocketHandler<FeedSocket> {
  return {
    maxPayloadLength: FEED_MAX_PAYLOAD,
    closeOnBackpressureLimit: true,
    open(ws) {
      ws.data.timer = setTimeout(
        () => ws.close(WS_CLOSE_POLICY, "no token arrived in time"),
        options.wsAuthTimeoutMs,
      );
    },
    message(ws, message) {
      // The server shares one limit with attach sockets, which take pastes.
      const size = typeof message === "string" ? Buffer.byteLength(message) : message.length;
      if (size > FEED_MAX_PAYLOAD) return ws.close(WS_CLOSE_TOO_BIG, "message too big");
      if (ws.data.authenticated) return; // clients have nothing more to say
      clearTimeout(ws.data.timer);
      const hello = parseHello(message, ws.data.webSession !== undefined);
      if (typeof hello === "string") return ws.close(WS_CLOSE_POLICY, hello);
      const refused = helloRefused(auth, hello.token, ws.data.webSession);
      if (refused) return ws.close(WS_CLOSE_POLICY, refused);
      const mismatch = contractRefusal(helloContract(hello.contract), contract);
      if (mismatch) return ws.close(WS_CLOSE_CONTRACT, mismatch);
      let first: ChangeBatch;
      try {
        first = log.since(hello.since);
      } catch (error) {
        if (error instanceof InvalidCursorError) {
          return ws.close(WS_CLOSE_POLICY, "since is not a change feed cursor");
        }
        throw error;
      }
      ws.data.authenticated = true;
      send(ws, first);
      ws.data.unsubscribe = log.subscribe((change: Change) => {
        send(ws, { cursor: log.cursorAfter(change), changes: [change], reset: false });
      });
    },
    close(ws) {
      clearTimeout(ws.data.timer);
      ws.data.unsubscribe?.();
    },
  };
}

function send(ws: ServerWebSocket<FeedSocket>, batch: ChangeBatch): void {
  ws.send(JSON.stringify(batch));
}

/**
 * Why a socket's first message doesn't authenticate it, if it doesn't: its
 * token isn't the human token, or it has none and the socket's web session
 * (§13.2) has ended.
 */
export function helloRefused(
  auth: HumanAuth,
  token: string | undefined,
  session: string | undefined,
): string | undefined {
  if (token !== undefined) return auth.isHumanToken(token) ? undefined : "the token is not valid";
  if (session !== undefined && auth.isCurrent(session)) return undefined;
  return "the session has ended; sign in again";
}

/** A first message without the token, for sockets with a web session. */
const SessionFeedHelloSchema = FeedHelloSchema.partial({ token: true });

/**
 * The first message, {@link FeedHello}, or why it isn't one. With a web
 * session (`session`), the token may be left out.
 */
function parseHello(
  message: string | Buffer,
  session: boolean,
): { token?: string; since?: string; contract?: number } | string {
  const reason = 'the first message must be {"token": "…"}';
  if (typeof message !== "string") return reason;
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return reason;
  }
  const hello = (session ? SessionFeedHelloSchema : FeedHelloSchema).safeParse(value);
  if (!hello.success) {
    const field = hello.error.issues[0]?.path[0];
    if (field === "since") return "since must be a cursor";
    if (field === "contract") return "contract must be a whole number";
    return reason;
  }
  const { token, since, contract } = hello.data;
  return {
    ...(token !== undefined ? { token } : {}),
    ...(since ? { since } : {}),
    ...(contract !== undefined ? { contract } : {}),
  };
}
