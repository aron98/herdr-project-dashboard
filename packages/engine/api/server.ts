/**
 * The engine's HTTP server (§13.1): `Bun.serve` with a small router under
 * `/v1`. Every `/v1` request needs the human token as a bearer token (§13.2);
 * errors use the shape of §13.3. Everything else is the web board (§3.4).
 */
import type { NextRunOf, Project, Run, Schedule, Ticket } from "@herdr-board/core";
import type { WebBundle } from "@herdr-board/web/bundle";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import type { StartRunOptions, StartRunResult } from "../dispatch/start.ts";
import type { NodesService } from "../nodes/service.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import type { Scheduler } from "../schedule/scheduler.ts";
import type { Store } from "../store/store.ts";
import {
  DeletedTicketError,
  InvalidFileError,
  StoreConflictError,
  StoreValidationError,
  UnknownDraftError,
  UnknownProjectError,
  UnknownScheduleError,
  UnknownTicketError,
} from "../store/store.ts";
import {
  type AttachLogger,
  type AttachSocket,
  attachRoutes,
  attachUpgrade,
  attachWebSocket,
  fileAttachLogger,
  newAttachSocket,
} from "./attach.ts";
import { type ResolvedBind, resolveBind } from "./bind.ts";
import { draftRoutes } from "./drafts.ts";
import {
  ApiError,
  badRequest,
  errorResponse,
  forbidden,
  notFound,
  unauthorized,
} from "./errors.ts";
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
import { nodesRoutes } from "./nodes.ts";
import { readRoutes } from "./read.ts";
import { type Caller, Router } from "./router.ts";
import { runRoutes } from "./runs.ts";
import { scheduleRoutes } from "./schedules.ts";
import { loadTls, TlsError, type TlsPaths } from "./tls.ts";
import { bearerToken, tokensEqual } from "./token.ts";
import { type WebHandler, webHandler } from "./web.ts";
import { writeRoutes } from "./write.ts";

/** The API's path prefix. */
export const API_PREFIX = "/v1";

export interface ServerOptions {
  store: Store;
  /** The human token (§13.2). */
  humanToken: string;
  /** `host:port` (§12.1), checked against the bind rules (§13.1). Port 0 picks a free port. */
  bind: string;
  /** `allow_public_bind` (§13.1). */
  allowPublicBind?: boolean;
  /** `tls_cert` and `tls_key` (§13.1): serve HTTPS when both are set. */
  tls?: TlsPaths;
  /** Called with start-up warnings (a public bind). Logs to stderr by default. */
  onWarning?: (message: string) => void;
  /** The nodes and their reachability (§4.3); without it there is no `/v1/nodes`. */
  nodes?: NodesService;
  /**
   * Called with errors that aren't API errors; they answer 500. `request` is
   * missing for errors Bun raises outside a handler. Logs to stderr by default.
   */
  onError?: ErrorReporter;
  /** Change feed timings (§13.1, §13.2); tests shorten them. */
  feed?: Partial<FeedOptions>;
  /** See {@link ApiContext}. */
  now?: () => Date;
  nextRunOf?: NextRunOf<Schedule>;
  capacity?: (project: Project, ticket: Ticket) => true | string;
  /** The node runtime, for `POST /v1/tickets/:key/submit` (§7.6). */
  runtime?: NodeRuntime;
  /** The scheduler (§10); see {@link ApiContext}. */
  scheduler?: Scheduler;
  /** See {@link ApiContext}. */
  dispatcher?: RunStarter;
  tracker?: SubmissionListener;
  /**
   * Where attach sessions are logged (§7.10); by default
   * `runtime/attach.jsonl` in the data folder, and standard error.
   */
  attachLog?: AttachLogger;
  /** The built web board, served at `/` (§3.4); without it, paths outside `/v1` are 404. */
  web?: WebBundle;
  /** See {@link ApiContext}. */
  configDir?: string;
  delivery?: StartRunOptions["delivery"];
}

/**
 * Starts runs outside a pass, in the dispatcher's turn (D60): a run again
 * (`POST /v1/runs/:id/restart`, §7.8) and a planning run
 * (`POST /v1/projects/:slug/plan`, §9.1). The dispatcher.
 */
export interface RunStarter {
  restart(run: Run): Promise<StartRunResult>;
  plan(project: Project, prompt: string): Promise<StartRunResult>;
}

/**
 * The tracker (§7.8): hears of submissions, so a resting agent's run is
 * `submitted` at once, and tells when the runs left from before are
 * reconciled, which the person's run actions wait for.
 */
export interface SubmissionListener {
  submitted(runId: string): void;
  reconciled?(): Promise<void>;
}

export interface EngineServer {
  /** The base URL, for example `http://127.0.0.1:7317` or `https://100.64.0.1:7317`. */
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
  /** The clock; the real one when left out. */
  now?: (() => Date) | undefined;
  /**
   * A schedule's next run, for the pulse's `⏲` (§3.1). The scheduler's when
   * left out; without either, no schedule has a next run.
   */
  nextRunOf?: NextRunOf<Schedule> | undefined;
  /**
   * The scheduler (§10): its host time zone, its problems for the status,
   * and a check after each schedule write so a new or edited schedule starts
   * from the time of the write.
   */
  scheduler?: Scheduler | undefined;
  /**
   * The `capacity` guard (§7.4) for a ticket of a project. When left out,
   * the project's `max_agents` and the `max_agents` of the node the ticket
   * would run on (§7.3) are checked.
   */
  capacity?: ((project: Project, ticket: Ticket) => true | string) | undefined;
  nodes?: NodesService | undefined;
  /** The node runtime; without it, submissions, run actions and planning runs are refused (503). */
  runtime?: NodeRuntime | undefined;
  /** Restarts runs; without it, restarts are refused (503). */
  dispatcher?: RunStarter | undefined;
  tracker?: SubmissionListener | undefined;
  /** Where profiles' own prompt templates are (§12.3); without it, planning runs are refused. */
  configDir?: string | undefined;
  /** `BOARD_URL` for agents, known once the server listens. */
  engineUrl?: (() => string) | undefined;
  /** For `task = "send"` (tests shorten the wait for `idle`). */
  delivery?: StartRunOptions["delivery"] | undefined;
}

/** The API's routes. */
export function apiRouter(context: ApiContext): Router {
  const router = new Router();
  healthRoutes(router, context);
  eventRoutes(router, context);
  readRoutes(router, context);
  writeRoutes(router, context);
  scheduleRoutes(router, context);
  nodesRoutes(router, context);
  runRoutes(router, context);
  attachRoutes(router);
  draftRoutes(router, context);
  return router;
}

/** The unfinished run a run token belongs to, if it is one (§13.2). */
export type RunTokenLookup = (token: string) => Run | undefined;

/**
 * Answers one request. Separate from the listening socket so it can be tested
 * directly; {@link startServer} uses it. A request carries the human token or,
 * when `runOf` is given, a run token (§13.2), which may only use the routes
 * marked for it, for its own ticket and project. Paths outside `/v1` go to
 * `web`, the web board, which needs no token (§3.4); without it they are 404.
 */
export function createHandler(
  router: Router,
  humanToken: string,
  onError: ErrorReporter = logError,
  runOf?: RunTokenLookup,
  web?: WebHandler,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      const url = new URL(request.url);
      if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
        if (web) return web(request, url);
        throw notFound(`no such endpoint: ${url.pathname}`);
      }
      const token = bearerToken(request);
      if (token === undefined) throw unauthorized();
      let caller: Caller;
      if (tokensEqual(token, humanToken)) caller = { type: "human" };
      else {
        const run = runOf?.(token);
        if (!run) throw unauthorized("the token is not valid");
        caller = { type: "run", run };
      }
      const { handler, params, runToken } = router.match(request.method, url.pathname);
      if (caller.type === "run") checkRunAccess(caller.run, runToken, params);
      return await handler({ request, url, params, caller });
    } catch (error) {
      const known = storeError(error);
      if (known) return errorResponse(known);
      if (!(error instanceof ApiError)) onError(error, request);
      return errorResponse(error);
    }
  };
}

/** Refuses a run token a route it may not use, or another ticket or project (§13.2). */
function checkRunAccess(run: Run, allowed: boolean, params: Record<string, string>): void {
  if (!allowed) throw forbidden("a run token can't do this", "run_token_refused");
  if (params.key !== undefined && params.key !== run.ticket) {
    throw forbidden(`run ${run.id} may only act on its own ticket`, "run_token_refused", {
      run: run.id,
    });
  }
  if (params.slug !== undefined && params.slug !== run.project) {
    throw forbidden(`run ${run.id} may only read its own project`, "run_token_refused", {
      run: run.id,
    });
  }
}

/** The API error for an error the store throws on purpose, if it is one. */
function storeError(error: unknown): ApiError | undefined {
  if (error instanceof UnknownProjectError) {
    return notFound(error.message, { project: error.slug });
  }
  if (error instanceof UnknownScheduleError) {
    return notFound(error.message, { project: error.slug, schedule: error.id });
  }
  if (error instanceof UnknownDraftError) {
    return notFound(error.message, { draft: error.id });
  }
  if (error instanceof UnknownTicketError) {
    return notFound(error.message, { ticket: error.key });
  }
  if (error instanceof StoreValidationError) {
    return badRequest(error.code, error.message, { problems: error.problems });
  }
  if (error instanceof StoreConflictError) {
    return new ApiError(409, error.code, error.message, error.details);
  }
  if (error instanceof InvalidFileError) {
    return new ApiError(409, "invalid_file", error.message, { path: error.path });
  }
  if (error instanceof DeletedTicketError) {
    return new ApiError(409, "ticket_deleted", error.message, { path: error.path });
  }
  return undefined;
}

/**
 * Starts listening. Throws a `BindError` for an address the engine may not
 * use, and a `TlsError` for a certificate or key it can't read.
 */
export function startServer(options: ServerOptions): EngineServer {
  const tls = loadTls(options.tls);
  const address = resolveBind(options.bind, {
    allowPublicBind: options.allowPublicBind ?? false,
    tls: tls !== undefined,
  });
  if (address.scope === "public") {
    (options.onWarning ?? logWarning)(publicBindWarning(options.bind, address));
  }
  const feed: FeedOptions = { ...DEFAULT_FEED_OPTIONS, ...options.feed };
  let origin: string | undefined;
  const router = apiRouter({
    store: options.store,
    startedAt: new Date(),
    feed,
    now: options.now,
    nextRunOf: options.nextRunOf ?? options.scheduler?.nextRunOf,
    capacity: options.capacity,
    scheduler: options.scheduler,
    nodes: options.nodes,
    runtime: options.runtime,
    dispatcher: options.dispatcher,
    tracker: options.tracker,
    configDir: options.configDir,
    engineUrl: () => {
      if (origin === undefined) throw new Error("the server isn't listening yet");
      return origin;
    },
    delivery: options.delivery,
  });
  const handle = createHandler(
    router,
    options.humanToken,
    options.onError,
    (token) => options.store.runOfToken(token),
    options.web ? webHandler(options.web) : undefined,
  );
  const sockets = webSockets(
    feedWebSocket(options.store.changes, options.humanToken, feed),
    attachWebSocket({
      store: options.store,
      humanToken: options.humanToken,
      runtime: options.runtime,
      authTimeoutMs: feed.wsAuthTimeoutMs,
      log: options.attachLog ?? fileAttachLogger(options.store.dataDir),
      ...(options.now ? { now: options.now } : {}),
    }),
  );
  const server: Server<SocketData> = serve({
    hostname: address.hostname,
    port: address.port,
    ...(tls ? { tls } : {}),
    // Long enough for a long poll; Bun's default of 10 s would cut it off.
    idleTimeout: Math.max(10, Math.ceil(feed.pollTimeoutMs / 1000) + 10),
    fetch: (request, server) => {
      // WebSockets authenticate with their first message, not a header (§13.2).
      const pathname = new URL(request.url).pathname;
      if (isFeedUpgrade(request, pathname)) {
        if (server.upgrade(request, { data: newFeedSocket() })) return undefined;
      }
      const runId = attachUpgrade(request, pathname);
      if (runId !== undefined) {
        const client = server.requestIP(request)?.address ?? null;
        if (server.upgrade(request, { data: newAttachSocket(runId, request, client) })) {
          return undefined;
        }
      }
      return handle(request);
    },
    websocket: sockets,
    error: serverErrorHook(options.onError),
  });
  const port = server.port ?? address.port;
  origin = new URL(server.url.href).origin;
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

/** What the server keeps for each WebSocket: a change feed or an attach. */
type SocketData = FeedSocket | AttachSocket;

/** The largest message a client may send: a paste into an attached terminal. */
const WS_MAX_PAYLOAD = 1024 * 1024;

/** One set of `websocket` handlers for both kinds of socket. */
function webSockets(
  feed: WebSocketHandler<FeedSocket>,
  attach: WebSocketHandler<AttachSocket>,
): WebSocketHandler<SocketData> {
  type Ws = ServerWebSocket<SocketData>;
  const asFeed = (ws: Ws) => ws as ServerWebSocket<FeedSocket>;
  const asAttach = (ws: Ws) => ws as ServerWebSocket<AttachSocket>;
  return {
    maxPayloadLength: WS_MAX_PAYLOAD,
    closeOnBackpressureLimit: true,
    open(ws) {
      if (ws.data.kind === "feed") feed.open?.(asFeed(ws));
      else attach.open?.(asAttach(ws));
    },
    message(ws, message) {
      if (ws.data.kind === "feed") return feed.message?.(asFeed(ws), message);
      return attach.message?.(asAttach(ws), message);
    },
    close(ws, code, reason) {
      if (ws.data.kind === "feed") feed.close?.(asFeed(ws), code, reason);
      else attach.close?.(asAttach(ws), code, reason);
    },
  };
}

/** `Bun.serve`, with a certificate or key OpenSSL refuses reported as a `TlsError`. */
function serve(options: Parameters<typeof Bun.serve<SocketData>>[0]): Server<SocketData> {
  try {
    return Bun.serve<SocketData>(options);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && code.startsWith("ERR_OSSL")) {
      throw new TlsError(`tls_cert and tls_key can't be used: ${(error as Error).message}`);
    }
    throw error;
  }
}

function publicBindWarning(bind: string, address: ResolvedBind): string {
  return (
    `warning: allow_public_bind is set and the engine listens on ${bind}, ` +
    `a public address (${address.hostname}); anyone who reaches it and has a token can start agents`
  );
}

function logWarning(message: string): void {
  console.warn(message);
}

function logError(error: unknown, request?: Request): void {
  const where = request ? `${request.method} ${new URL(request.url).pathname}` : "engine server";
  console.error(`${where}:`, error);
}
