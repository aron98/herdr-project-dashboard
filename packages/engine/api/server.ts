/**
 * The engine's HTTP server (§13.1): `Bun.serve` with a small router under
 * `/v1`. Every `/v1` request needs the human token as a bearer token (§13.2);
 * errors use the shape of §13.3.
 */
import type { Server } from "bun";
import type { Store } from "../store/store.ts";
import { UnknownProjectError } from "../store/store.ts";
import { resolveBind } from "./bind.ts";
import { ApiError, errorResponse, notFound, unauthorized } from "./errors.ts";
import {
  DEFAULT_FEED_OPTIONS,
  eventRoutes,
  type FeedOptions,
  type FeedSocket,
  feedWebSocket,
  isFeedUpgrade,
  newFeedSocket,
} from "./events.ts";
import { healthRoutes } from "./health.ts";
import { Router } from "./router.ts";
import { bearerToken, tokensEqual } from "./token.ts";

/** The API's path prefix. */
export const API_PREFIX = "/v1";

export interface ServerOptions {
  store: Store;
  /** The human token (§13.2). */
  humanToken: string;
  /** `host:port` (§12.1); loopback only for now. Port 0 picks a free port. */
  bind: string;
  /**
   * Called with errors that aren't API errors; they answer 500. `request` is
   * missing for errors Bun raises outside a handler. Logs to stderr by default.
   */
  onError?: ErrorReporter;
  /** Change feed timings (§13.1, §13.2); tests shorten them. */
  feed?: Partial<FeedOptions>;
}

export interface EngineServer {
  /** The base URL, for example `http://127.0.0.1:7317`. */
  url: URL;
  port: number;
  stop(): Promise<void>;
}

export type ErrorReporter = (error: unknown, request?: Request) => void;

/** Everything the route handlers need. */
export interface ApiContext {
  store: Store;
  startedAt: Date;
  feed: FeedOptions;
}

/** The API's routes. */
export function apiRouter(context: ApiContext): Router {
  const router = new Router();
  healthRoutes(router, context);
  eventRoutes(router, context);
  return router;
}

/**
 * Answers one request. Separate from the listening socket so it can be tested
 * directly; {@link startServer} uses it.
 */
export function createHandler(
  router: Router,
  humanToken: string,
  onError: ErrorReporter = logError,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      const url = new URL(request.url);
      if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
        throw notFound(`no such endpoint: ${url.pathname}`);
      }
      const token = bearerToken(request);
      if (token === undefined) throw unauthorized();
      if (!tokensEqual(token, humanToken)) throw unauthorized("the token is not valid");
      const { handler, params } = router.match(request.method, url.pathname);
      return await handler({ request, url, params });
    } catch (error) {
      if (error instanceof UnknownProjectError) {
        return errorResponse(notFound(error.message, { project: error.slug }));
      }
      if (!(error instanceof ApiError)) onError(error, request);
      return errorResponse(error);
    }
  };
}

/** Starts listening. Throws a `BindError` for an address the engine may not use. */
export function startServer(options: ServerOptions): EngineServer {
  const address = resolveBind(options.bind);
  const feed: FeedOptions = { ...DEFAULT_FEED_OPTIONS, ...options.feed };
  const router = apiRouter({ store: options.store, startedAt: new Date(), feed });
  const handle = createHandler(router, options.humanToken, options.onError);
  const server: Server<FeedSocket> = Bun.serve({
    hostname: address.hostname,
    port: address.port,
    // Long enough for a long poll; Bun's default of 10 s would cut it off.
    idleTimeout: Math.max(10, Math.ceil(feed.pollTimeoutMs / 1000) + 10),
    fetch: (request, server) => {
      // The WebSocket authenticates with its first message, not a header (§13.2).
      if (isFeedUpgrade(request, new URL(request.url).pathname)) {
        if (server.upgrade(request, { data: newFeedSocket() })) return undefined;
      }
      return handle(request);
    },
    websocket: feedWebSocket(options.store.changes, options.humanToken, feed),
    error: serverErrorHook(options.onError),
  });
  const port = server.port ?? address.port;
  return {
    url: new URL(server.url.href),
    port,
    stop: () => server.stop(true),
  };
}

/**
 * `Bun.serve`'s `error` hook, for errors Bun raises itself: reports them, then
 * answers in the error format.
 */
export function serverErrorHook(onError: ErrorReporter = logError): (error: Error) => Response {
  return (error) => {
    if (!(error instanceof ApiError)) onError(error);
    return errorResponse(error);
  };
}

function logError(error: unknown, request?: Request): void {
  const where = request ? `${request.method} ${new URL(request.url).pathname}` : "engine server";
  console.error(`${where}:`, error);
}
