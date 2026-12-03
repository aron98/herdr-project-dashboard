/**
 * The change feed (§13.1), in two forms with the same content:
 *
 * - `GET /v1/events?since=<cursor>`, a long poll: it answers at once if there
 *   are changes after the cursor, otherwise when one happens or after 20 s.
 * - `GET /v1/events/ws`, a WebSocket. Clients can't send credential headers on
 *   it (spike S1), so the first message carries the token, `{"token": "…"}`,
 *   optionally with `"since": "<cursor>"` to resume (§13.2). The socket is
 *   closed if no valid token arrives within 5 s.
 *
 * Both answer with {@link ChangeBatch}es: `{ cursor, changes, reset }`.
 */
import { FeedHelloSchema } from "@herdr-board/core";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { Change, ChangeBatch, ChangeLog } from "../store/changes.ts";
import { InvalidCursorError } from "../store/changes.ts";
import { ApiError, badRequest, json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";
import { tokensEqual } from "./token.ts";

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
export const FEED_MAX_PAYLOAD = 4096;

/** WebSocket close code for a message that is too big. */
const WS_CLOSE_TOO_BIG = 1009;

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
  timer?: ReturnType<typeof setTimeout>;
  unsubscribe?: () => void;
}

export function newFeedSocket(): FeedSocket {
  return { kind: "feed", authenticated: false };
}

/** The `websocket` handlers for `Bun.serve`. */
export function feedWebSocket(
  log: ChangeLog,
  humanToken: string,
  options: FeedOptions,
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
      const hello = parseHello(message);
      if (typeof hello === "string") return ws.close(WS_CLOSE_POLICY, hello);
      if (!tokensEqual(hello.token, humanToken)) {
        return ws.close(WS_CLOSE_POLICY, "the token is not valid");
      }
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

/** The first message, {@link FeedHello}, or why it isn't one. */
function parseHello(message: string | Buffer): { token: string; since?: string } | string {
  const reason = 'the first message must be {"token": "…"}';
  if (typeof message !== "string") return reason;
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return reason;
  }
  const hello = FeedHelloSchema.safeParse(value);
  if (!hello.success) {
    return hello.error.issues.some((issue) => issue.path[0] === "since")
      ? "since must be a cursor"
      : reason;
  }
  const { token, since } = hello.data;
  return since ? { token, since } : { token };
}
