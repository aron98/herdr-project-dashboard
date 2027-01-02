/**
 * The engine's HTTP server (§13.1): `Bun.serve` with a small router under
 * `/v1`. Every `/v1` request needs the human token as a bearer token, or the
 * web board's session cookie (§13.2); errors use the shape of §13.3.
 * Everything else is the web board (§3.4).
 */

import type { EndingRun, NextRunOf, Project, Run, Schedule, Ticket } from "@herdr-board/core";
import { WS_MAX_MESSAGE } from "@herdr-board/core";
import type { WebBundle } from "@herdr-board/web/bundle";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import type { ChatService } from "../dispatch/chats.ts";
import type { StartRunResult } from "../dispatch/start.ts";
import type { GitHubAppService } from "../forge/github/credentials.ts";
import type { NodesService } from "../nodes/service.ts";
import type { ProjectRemover } from "../projects/removal.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import type { Scheduler } from "../schedule/scheduler.ts";
import type { GlobalSettings } from "../settings/global.ts";
import { UnusableFileError } from "../store/json-file.ts";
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
import type { SyncService } from "../sync/service.ts";
import type { UpdateService } from "../update/service.ts";
import type { EngineParts } from "../update/work.ts";
import { accountRoutes } from "./accounts.ts";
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
import { answerBridge, type BridgeExchange, bridgeExchange, bridgeRunId } from "./bridge.ts";
import { chatRoutes } from "./chats.ts";
import {
  checkRequestContract,
  ENGINE_CONTRACT,
  type EngineContract,
  isContractExempt,
} from "./contract.ts";
import { draftRoutes } from "./drafts.ts";
import { elevationRoutes } from "./elevation.ts";
import {
  ApiError,
  badRequest,
  errorResponse,
  forbidden,
  json,
  notFound,
  readJson,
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
  WS_CLOSE_POLICY,
} from "./events.ts";
import { forgeRoutes } from "./forges.ts";
import { WriteGate } from "./gate.ts";
import { healthRoutes } from "./health.ts";
import { nodesRoutes } from "./nodes.ts";
import { permissionRoutes } from "./permissions.ts";
import { projectRoutes } from "./projects.ts";
import { readRoutes } from "./read.ts";
import { type Caller, type Match, Router } from "./router.ts";
import { type AwaitsAcceptance, acceptanceIn, answerForRun } from "./run-answer.ts";
import { runRoutes } from "./runs.ts";
import { scheduleRoutes } from "./schedules.ts";
import {
  clearSessionCookies,
  HumanAuth,
  requestUrl,
  requireOwnOrigin,
  sessionCookie,
  setSessionCookie,
} from "./session.ts";
import { settingsRoutes } from "./settings.ts";
import { syncRoutes } from "./sync.ts";
import { loadTls, TlsError, type TlsPaths } from "./tls.ts";
import { bearerToken } from "./token.ts";
import { engineUpdateRoutes } from "./update.ts";
import { type WebHandler, webHandler, withSecurityHeaders } from "./web.ts";
import { writeRoutes } from "./write.ts";

/** The API's path prefix. */
export const API_PREFIX = "/v1";

/** Web sign-in and sign-out (§13.2). */
export const SESSION_PATH = "/v1/session";

/**
 * On every answer of `POST /v1/session`: an id the engine makes at each start,
 * so `board doctor` can tell, without sending a token, that two addresses lead
 * to the same engine (§4.7). It is in `runtime/engine.lock` too, so `board
 * setup` can tell that the engine at an address is the one on a machine.
 */
export const ENGINE_ID_HEADER = "Board-Engine-Id";

/** Replaces the human token (`board token rotate`, §13.2). */
export const ROTATE_PATH = "/v1/token/rotate";

export interface ServerOptions {
  store: Store;
  /** The human token (§13.2), or the token with its web sessions. */
  humanToken: string | HumanAuth;
  /** `host:port` (§12.1), checked against the bind rules (§13.1). Port 0 picks a free port. */
  bind: string;
  /** `allow_public_bind` (§13.1). */
  allowPublicBind?: boolean;
  /** `tls_cert` and `tls_key` (§13.1): serve HTTPS when both are set. */
  tls?: TlsPaths;
  /** `web_url` (§13.2): the HTTPS origin a proxy in front of the engine answers at. */
  webUrl?: string;
  /** Called with start-up warnings (a public bind). Logs to stderr by default. */
  onWarning?: (message: string) => void;
  /** The nodes and their reachability (§4.3); without it there is no `/v1/nodes`. */
  nodes?: NodesService;
  /** `config.toml`, read and written through the API (§12.5); without it, 503. */
  settings?: GlobalSettings;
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
  /** The project chats (§9.3); without it, the chat endpoints answer 503. */
  chats?: ChatService;
  /** The board's GitHub App (§8.6); see {@link ApiContext}. */
  github?: GitHubAppService;
  /** See {@link ApiContext}. */
  pullRequests?: ForgeProblems;
  /** The issue sync (§14); without it, the sync endpoints answer 503. */
  sync?: SyncService;
  /** See {@link ApiContext}. */
  remover?: Pick<ProjectRemover, "preview" | "remove">;
  /** Seconds a silent connection stays open, for tests; by default longer than a long poll. */
  idleTimeoutS?: number;
  /** The update check (§4.6). */
  updater?: UpdateService | undefined;
  /** See {@link ApiContext}. */
  parts?: Pick<EngineParts, "problems">;
  /**
   * Where attach sessions are logged (§7.10); by default
   * `runtime/attach.jsonl` in the data folder, and standard error.
   */
  attachLog?: AttachLogger;
  /** The built web board, served at `/` (§3.4); without it, paths outside `/v1` are 404. */
  web?: WebBundle;
  /**
   * How often the sockets of web sessions are checked for sessions that
   * expired while they were open (ms); {@link SESSION_CHECK_MS} by default.
   */
  sessionCheckMs?: number;
  /** The engine's version and contract range (§4.6); this build's by default. Tests change it. */
  contract?: EngineContract;
  /** Holds changing requests back during a switch or a probation (§4.6). */
  gate?: WriteGate;
}

/** How often open sockets are checked for an expired web session: every minute. */
export const SESSION_CHECK_MS = 60_000;

/**
 * Starts runs outside a pass, in the dispatcher's turn (D60): a run again
 * (`POST /v1/runs/:id/restart`, §7.8) and a planning run
 * (`POST /v1/projects/:slug/plan`, §9.1). The dispatcher.
 */
export interface RunStarter {
  restart(run: Run): Promise<StartRunResult>;
  plan(project: Project, prompt: string): Promise<StartRunResult>;
  /** Ends the agents a project's pause is to end (§7.1); resolves with those it couldn't yet. */
  endPaused?(project: string): Promise<EndingRun[]>;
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
  /** `config.toml` (§12.5); without it, the global settings answer 503. */
  settings?: GlobalSettings | undefined;
  /** The node runtime; without it, submissions, run actions and planning runs are refused (503). */
  runtime?: NodeRuntime | undefined;
  /** Restarts runs; without it, restarts are refused (503). */
  dispatcher?: RunStarter | undefined;
  tracker?: SubmissionListener | undefined;
  /** The project chats (§9.3); without it, their endpoints answer 503. */
  chats?: ChatService | undefined;
  /** The board's GitHub App (§8.6): pushes, `/v1/health` and `POST /v1/forges/check`. */
  github?: GitHubAppService | undefined;
  /** The engine's version and contract range (§4.6); this build's when left out. */
  contract?: EngineContract | undefined;
  /** The pull requests' follower (§8.5): a forge that waits or fails, for `/v1/health`. */
  pullRequests?: ForgeProblems | undefined;
  /** The issue sync (§14): linking, unlinking and its status. */
  sync?: SyncService | undefined;
  /** Deletes projects (§7.1); without it, deleting answers 503. */
  remover?: Pick<ProjectRemover, "preview" | "remove"> | undefined;
  /** The update check (§4.6): `/v1/engine/update`, `/v1/health` and the update items. */
  updater?: UpdateService | undefined;
  /** Holds changing requests back (§4.6); `/v1/health` says whether it does. */
  gate?: WriteGate | undefined;
  /** The engine's parts that act by themselves: those that didn't start (§4.6), for `/v1/health`. */
  parts?: Pick<EngineParts, "problems"> | undefined;
}

/** Forges that wait or fail (§8.5), as `/v1/health` lists them. */
export interface ForgeProblems {
  problems(): { forge: string; message: string }[];
}

/** The API's routes. */
export function apiRouter(context: ApiContext): Router {
  const router = new Router();
  healthRoutes(router, context);
  eventRoutes(router, context);
  readRoutes(router, context);
  writeRoutes(router, context);
  projectRoutes(router, context);
  scheduleRoutes(router, context);
  nodesRoutes(router, context);
  accountRoutes(router, context);
  forgeRoutes(router, context);
  syncRoutes(router, context);
  settingsRoutes(router, context);
  runRoutes(router, context);
  attachRoutes(router);
  draftRoutes(router, context);
  chatRoutes(router, context);
  permissionRoutes(router, context);
  engineUpdateRoutes(router, context);
  elevationRoutes(router, context);
  return router;
}

/** The unfinished run a run token belongs to, if it is one (§13.2). */
export type RunTokenLookup = (token: string) => Run | undefined;

/** The human token as a {@link HumanAuth}, with sessions in memory if it is a plain token. */
export function humanAuth(token: string | HumanAuth): HumanAuth {
  return typeof token === "string" ? new HumanAuth({ token }) : token;
}

/**
 * Answers one request. Separate from the listening socket so it can be tested
 * directly; {@link startServer} uses it. A request carries the human token,
 * the web board's session cookie or, when `runOf` is given, a run token
 * (§13.2), which may only use the routes marked for it, for its own ticket
 * and project (a chat run: its project and, by `projectOfKey`, its tickets),
 * and is answered through {@link answerForRun}, which asks `awaits` which
 * tickets the person hasn't accepted. A request with the cookie that changes
 * something must come from the engine's own origin: the address it was sent
 * to, or `webUrl` (`web_url`) for a request sent to that host. Paths outside
 * `/v1` go to `web`, the web
 * board, which needs no token (§3.4); without it they are 404. After its
 * credential, a request whose `Board-Contract` the engine doesn't serve is
 * refused before anything else (§4.6), except `GET /v1/health` and
 * `/v1/engine/update`; a bridge exchange, after its code is checked and
 * before it is spent. While `gate` is closed (§4.6, Switching), changing
 * requests are a 503 `updating`, but for `/v1/engine/update` and signing in
 * and out, which change nothing in the data folder.
 */
export function createHandler(
  router: Router,
  humanToken: string | HumanAuth,
  onError: ErrorReporter = logError,
  runOf?: RunTokenLookup,
  web?: WebHandler,
  bridge?: BridgeExchange,
  contract: EngineContract = ENGINE_CONTRACT,
  gate: WriteGate = new WriteGate(),
  webUrl?: URL,
  engineId: string = crypto.randomUUID(),
  awaits?: AwaitsAcceptance,
  projectOfKey: (key: string) => string | undefined = () => undefined,
): (request: Request, keepOpen?: () => void) => Promise<Response> {
  const auth = humanAuth(humanToken);
  const own = authRoutes(auth);
  return async (request, keepOpen) => {
    let isWeb = false;
    let byRun = false;
    let isSignIn = false;
    const answer = (response: Response): Response => {
      if (isSignIn) response.headers.set(ENGINE_ID_HEADER, engineId);
      return isWeb ? withSecurityHeaders(response) : response;
    };
    try {
      const url = requestUrl(request, webUrl);
      if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
        if (!web) throw notFound(`no such endpoint: ${url.pathname}`);
        isWeb = true;
        return web(request, url);
      }
      // Sign-in carries the token in its body (§13.2).
      if (request.method === "POST" && url.pathname === SESSION_PATH) {
        isSignIn = true;
        return answer(await signIn(request, url, auth, contract));
      }
      // An omac run's sidecar carries the run's one-time code in its body (§7.9, §13.2).
      const bridgeRun = bridge ? bridgeRunId(request.method, url.pathname) : undefined;
      if (bridge && bridgeRun !== undefined) {
        const leave = gate.enter();
        try {
          return await answerBridge(request, bridgeRun, bridge, () =>
            checkRequestContract(request, contract),
          );
        } finally {
          leave();
        }
      }
      const caller = authenticate(request, url, auth, runOf);
      byRun = caller.type === "run";
      if (!isContractExempt(request.method, url.pathname)) checkRequestContract(request, contract);
      const match = matchRoute(own, router, request.method, url.pathname);
      const { handler, params } = match;
      if (caller.type === "run") checkRunAccess(caller.run, match, projectOfKey);
      const gated =
        isChanging(request.method) &&
        url.pathname !== SESSION_PATH &&
        !isContractExempt(request.method, url.pathname);
      const leave = gated ? gate.enter() : undefined;
      try {
        const response = await handler({ request, url, params, caller, keepOpen });
        return byRun ? await answerForRun(response, awaits) : response;
      } finally {
        leave?.();
      }
    } catch (error) {
      const known = storeError(error);
      if (!known && !(error instanceof ApiError)) onError(error, request);
      const response = answer(errorResponse(known ?? error));
      return byRun ? answerForRun(response, awaits) : response;
    }
  };
}

/** Whether a request may change something: anything but `GET` and `HEAD`. */
function isChanging(method: string): boolean {
  return method !== "GET" && method !== "HEAD";
}

/**
 * Who a request comes from (§13.2): a bearer token, else the session cookie.
 * A request with the cookie that changes something must come from the
 * engine's own origin.
 */
function authenticate(
  request: Request,
  url: URL,
  auth: HumanAuth,
  runOf: RunTokenLookup | undefined,
): Caller {
  const token = bearerToken(request);
  if (token !== undefined) {
    if (auth.isHumanToken(token)) return { type: "human", via: "token" };
    const run = runOf?.(token);
    if (!run) throw unauthorized("the token is not valid");
    return { type: "run", run };
  }
  const cookie = sessionCookie(request, url);
  if (cookie === undefined) throw unauthorized();
  const session = auth.session(cookie);
  if (session === undefined) throw unauthorized("the session has ended; sign in again");
  if (isChanging(request.method)) requireOwnOrigin(request, url);
  return { type: "human", via: "session", session };
}

/** The route for a request: the engine's own sign-in and token routes, else the API's. */
function matchRoute(own: Router, router: Router, method: string, pathname: string): Match {
  if (pathname === SESSION_PATH || pathname === ROTATE_PATH) return own.match(method, pathname);
  return router.match(method, pathname);
}

/**
 * `DELETE /v1/session` (sign-out) and `POST /v1/token/rotate`. Sign-in,
 * `POST /v1/session`, needs no token, so the handler answers it first.
 */
function authRoutes(auth: HumanAuth): Router {
  const router = new Router();
  router.post(SESSION_PATH, () => {
    throw new Error("sign-in is answered before authentication");
  });
  router.delete(SESSION_PATH, async ({ url, caller }) => {
    if (caller?.type === "human" && caller.session !== undefined) {
      await auth.signOut(caller.session);
    }
    const headers = new Headers({ "Cache-Control": "no-store" });
    for (const cookie of clearSessionCookies(url)) headers.append("Set-Cookie", cookie);
    return new Response(null, { status: 204, headers });
  });
  router.post(ROTATE_PATH, async ({ caller }) => {
    // The web board never holds the token, so it can't be given a new one.
    if (caller?.type === "human" && caller.via === "session") {
      throw forbidden("rotating the token needs the human token itself", "token_required");
    }
    if (!auth.canRotate) {
      throw new ApiError(503, "unavailable", "the engine has no token file to rotate");
    }
    const token = await auth.rotate();
    return json({ token }, 200, { "Cache-Control": "no-store" });
  });
  return router;
}

/**
 * `POST /v1/session` (§13.2): `{ "token": "…" }` with the human token starts
 * a session and sets its cookie. It must come from the engine's own origin,
 * so no other page can sign a browser in. The page's contract is checked
 * once the token is (§4.6).
 */
async function signIn(
  request: Request,
  url: URL,
  auth: HumanAuth,
  contract: EngineContract,
): Promise<Response> {
  requireOwnOrigin(request, url);
  const body = await readJson(request);
  const token = (body as { token?: unknown } | null)?.token;
  if (typeof token !== "string" || token === "") {
    throw badRequest("invalid_body", 'the body must be {"token": "…"}');
  }
  if (!auth.isHumanToken(token)) throw unauthorized("the token is not the human token");
  checkRequestContract(request, contract);
  const session = await auth.signIn(token);
  if (!session) throw unauthorized("the token is not the human token");
  return json({ expires_at: session.expiresAt.toISOString() }, 200, {
    "Set-Cookie": setSessionCookie(session, url),
    "Cache-Control": "no-store",
  });
}

/**
 * The session a WebSocket upgrade carries (§13.2). An upgrade with the
 * session cookie is refused unless it comes from the engine's own origin;
 * a current session authenticates the socket, otherwise its first message
 * must carry the token as usual.
 */
export function upgradeSession(request: Request, url: URL, auth: HumanAuth): string | undefined {
  const cookie = sessionCookie(request, url);
  if (cookie === undefined) return undefined;
  requireOwnOrigin(request, url);
  return auth.session(cookie);
}

/**
 * Refuses a run token a route it may not use, or another ticket or project
 * (§13.2). A chat run has routes of its own, and any ticket of its project.
 */
function checkRunAccess(
  run: Run,
  { params, runToken, chatToken }: Pick<Match, "params" | "runToken" | "chatToken">,
  projectOfKey: (key: string) => string | undefined,
): void {
  const isChat = run.kind === "chat";
  if (!(isChat ? chatToken : runToken)) {
    throw forbidden("a run token can't do this", "run_token_refused");
  }
  if (isChat && params.key !== undefined && projectOfKey(params.key) !== run.project) {
    throw forbidden(`run ${run.id} may only read its own project`, "run_token_refused", {
      run: run.id,
    });
  }
  if (!isChat && params.key !== undefined && params.key !== run.ticket) {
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
  if (error instanceof UnusableFileError) {
    return new ApiError(409, "invalid_file", error.message, { path: error.file });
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
  const webUrl = options.webUrl === undefined ? undefined : new URL(options.webUrl);
  const feed: FeedOptions = { ...DEFAULT_FEED_OPTIONS, ...options.feed };
  const auth = humanAuth(options.humanToken);
  const router = apiRouter({
    store: options.store,
    startedAt: new Date(),
    feed,
    now: options.now,
    nextRunOf: options.nextRunOf ?? options.scheduler?.nextRunOf,
    capacity: options.capacity,
    scheduler: options.scheduler,
    nodes: options.nodes,
    settings: options.settings,
    runtime: options.runtime,
    dispatcher: options.dispatcher,
    tracker: options.tracker,
    chats: options.chats,
    github: options.github,
    contract: options.contract,
    pullRequests: options.pullRequests,
    sync: options.sync,
    remover: options.remover,
    updater: options.updater,
    parts: options.parts,
    gate: options.gate,
  });
  const handle = createHandler(
    router,
    auth,
    options.onError,
    (token) => options.store.runOfToken(token),
    options.web ? webHandler(options.web, options.contract?.version) : undefined,
    bridgeExchange(options.store, options.now ?? (() => new Date())),
    options.contract,
    options.gate,
    webUrl,
    options.store.engineId,
    acceptanceIn(options.store),
    (key) => options.store.projectOfKey(key)?.slug,
  );
  const open = new Set<ServerWebSocket<SocketData>>();
  const sockets = webSockets(
    open,
    feedWebSocket(options.store.changes, auth, feed, options.contract),
    attachWebSocket({
      store: options.store,
      humanToken: auth,
      runtime: options.runtime,
      authTimeoutMs: feed.wsAuthTimeoutMs,
      ...(options.contract ? { contract: options.contract } : {}),
      log: options.attachLog ?? fileAttachLogger(options.store.dataDir),
      ...(options.now ? { now: options.now } : {}),
    }),
  );
  const server: Server<SocketData> = serve({
    hostname: address.hostname,
    port: address.port,
    ...(tls ? { tls } : {}),
    // Long enough for a long poll; Bun's default of 10 s would cut it off.
    idleTimeout: options.idleTimeoutS ?? Math.max(10, Math.ceil(feed.pollTimeoutMs / 1000) + 10),
    fetch: (request, server) => {
      // WebSockets authenticate with their first message, not a header, or
      // with the web board's session cookie (§13.2).
      const url = requestUrl(request, webUrl);
      const isFeed = isFeedUpgrade(request, url.pathname);
      const runId = isFeed ? undefined : attachUpgrade(request, url.pathname);
      if (isFeed || runId !== undefined) {
        let session: string | undefined;
        try {
          session = upgradeSession(request, url, auth);
        } catch (error) {
          return errorResponse(error);
        }
        if (isFeed) {
          if (server.upgrade(request, { data: newFeedSocket(session) })) return undefined;
        } else {
          const client = server.requestIP(request)?.address ?? null;
          const data = newAttachSocket(runId as string, request, client, session);
          if (server.upgrade(request, { data })) return undefined;
        }
      }
      return handle(request, () => server.timeout(request, 0));
    },
    websocket: sockets,
    error: serverErrorHook(options.onError),
  });
  const port = server.port ?? address.port;
  const stopClosing = closeEndedSockets(auth, open, options.sessionCheckMs ?? SESSION_CHECK_MS);
  return {
    url: new URL(server.url.href),
    port,
    stop: () => {
      stopClosing();
      return server.stop(true);
    },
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

/**
 * The largest message a client may send on either socket (§13.2). Bun reads
 * a whole message before the handlers see it, and its limit is one for the
 * server, so it is the first message's: a client without a token can't
 * make the engine hold more. Attach clients send pastes in pieces.
 */
const WS_MAX_PAYLOAD = WS_MAX_MESSAGE;

/**
 * Closes the open sockets a sign-out or a rotated token ends (§13.2): a
 * session's sockets when it signs out, every authenticated socket when the
 * token is rotated, so clients reconnect with the new one. Every
 * `checkMs`, it also closes the sockets of sessions that expired while they
 * were open. Returns how to stop.
 */
function closeEndedSockets(
  auth: HumanAuth,
  open: Set<ServerWebSocket<SocketData>>,
  checkMs: number,
): () => void {
  const close = (ws: ServerWebSocket<SocketData>, reason: string) => {
    if (ws.data.kind === "attach") ws.data.endReason = reason;
    ws.close(WS_CLOSE_POLICY, reason);
  };
  const stopListening = auth.onEnd((end) => {
    for (const ws of open) {
      if (end.kind === "all" ? !ws.data.authenticated : ws.data.webSession !== end.session)
        continue;
      close(ws, end.kind === "all" ? "the human token was rotated" : "signed out");
    }
  });
  const timer = setInterval(() => {
    for (const ws of open) {
      const session = ws.data.webSession;
      if (session !== undefined && !auth.isCurrent(session)) close(ws, "the session expired");
    }
  }, checkMs);
  timer.unref?.();
  return () => {
    stopListening();
    clearInterval(timer);
  };
}

/** One set of `websocket` handlers for both kinds of socket; `open` holds the open ones. */
function webSockets(
  open: Set<ServerWebSocket<SocketData>>,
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
      open.add(ws);
      if (ws.data.kind === "feed") feed.open?.(asFeed(ws));
      else attach.open?.(asAttach(ws));
    },
    message(ws, message) {
      if (ws.data.kind === "feed") return feed.message?.(asFeed(ws), message);
      return attach.message?.(asAttach(ws), message);
    },
    close(ws, code, reason) {
      open.delete(ws);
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
