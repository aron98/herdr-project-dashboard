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
  /** Called with errors that aren't API errors; they answer 500. */
  onError?: (error: unknown, request: Request) => void;
}

export interface EngineServer {
  /** The base URL, for example `http://127.0.0.1:7317`. */
  url: URL;
  port: number;
  stop(): Promise<void>;
}

/** Everything the route handlers need. */
export interface ApiContext {
  store: Store;
  startedAt: Date;
}

/** The API's routes. */
export function apiRouter(context: ApiContext): Router {
  const router = new Router();
  healthRoutes(router, context);
  return router;
}

/**
 * Answers one request. Separate from the listening socket so it can be tested
 * directly; {@link startServer} uses it.
 */
export function createHandler(
  router: Router,
  humanToken: string,
  onError: (error: unknown, request: Request) => void = logError,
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
  const router = apiRouter({ store: options.store, startedAt: new Date() });
  const handle = createHandler(router, options.humanToken, options.onError);
  const server: Server<undefined> = Bun.serve({
    hostname: address.hostname,
    port: address.port,
    fetch: handle,
    error: (error) => errorResponse(error),
  });
  const port = server.port ?? address.port;
  return {
    url: new URL(server.url.href),
    port,
    stop: () => server.stop(true),
  };
}

function logError(error: unknown, request: Request): void {
  console.error(`${request.method} ${new URL(request.url).pathname}:`, error);
}
