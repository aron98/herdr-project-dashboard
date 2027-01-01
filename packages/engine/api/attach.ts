/**
 * `GET /v1/runs/:id/attach` (§7.10): a WebSocket with a run's terminal, in
 * both directions. Attaching is for the person only: typing into an agent's
 * terminal is shell access on its node, so a run token never attaches
 * (§13.2, §15).
 *
 * The client can't send credential headers on a WebSocket (spike S1): its
 * first message is `{"token": "…", "cols": 80, "rows": 24}`. The engine then
 * answers with one text message ({@link AttachReady}), the terminal's recent
 * history (`read`, 2,000 lines by default) and the live stream (the node
 * runtime's `attach`), as binary messages. The client sends keys as binary
 * messages or `{"type": "input", "data": "…"}`, and a new size as
 * `{"type": "resize", "cols": …, "rows": …}`.
 *
 * Every session is logged ({@link AttachLogEntry}): which client, which run,
 * when and how long. What is typed or shown isn't.
 */
import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  AttachClientMessageSchema,
  AttachHelloSchema,
  type AttachReady,
  type Run,
  WS_CLOSE_CONTRACT,
} from "@herdr-board/core";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { AttachSession, NodeRuntime } from "../runtime/types.ts";
import { RuntimeError } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import {
  contractRefusal,
  ENGINE_CONTRACT,
  type EngineContract,
  helloContract,
} from "./contract.ts";
import { ApiError } from "./errors.ts";
import { FEED_MAX_PAYLOAD, helloRefused, WS_CLOSE_POLICY, WS_CLOSE_TOO_BIG } from "./events.ts";
import type { Router } from "./router.ts";
import type { HumanAuth } from "./session.ts";

export const ATTACH_PATH = /^\/v1\/runs\/([^/]+)\/attach$/;

/** History lines sent before the live stream (§7.10). */
export const ATTACH_HISTORY_LINES = 2000;

/**
 * The largest first message: it holds only a token and a size. Larger
 * messages (pastes) are for sockets that have authenticated.
 */
export const ATTACH_HELLO_MAX = FEED_MAX_PAYLOAD;

/**
 * At most this many refused attaches are logged per minute (§7.10); the
 * rest are counted, and the count goes with the next one that is logged.
 * Refusals need no token, so anyone who reaches the engine can cause them.
 */
export const REFUSED_LOG_LIMIT = { count: 30, windowMs: 60_000 } as const;

/** `runtime/attach.jsonl` is moved to `attach.jsonl.1` once it reaches this size. */
export const ATTACH_LOG_MAX_BYTES = 1024 * 1024;

/** The size of a terminal whose client didn't say. */
const DEFAULT_SIZE = { cols: 80, rows: 24 };

/** Close codes (4000–4999 are the application's). */
export const ATTACH_CLOSE = {
  /** The terminal ended, or the stream to it did. */
  ended: 1000,
  /** No run with that id. */
  unknownRun: 4404,
  /** The run has no terminal (yet), or it has finished. */
  noTerminal: 4409,
  /** The node runtime couldn't open the stream. */
  unavailable: 4503,
  /** The client's contract is one the engine doesn't serve (§4.6). */
  contract: WS_CLOSE_CONTRACT,
} as const;

/** One line of `runtime/attach.jsonl`. */
export type AttachLogEntry =
  | {
      event: "attach";
      /** The session, to match its `detach`. */
      session: string;
      at: string;
      run: string;
      ticket: string | null;
      terminal: string;
      /** The client's address, and its `User-Agent`. */
      client: string | null;
      user_agent: string | null;
    }
  | {
      event: "detach";
      session: string;
      at: string;
      run: string;
      duration_ms: number;
      /** Who ended it: the client, the terminal ending, or the engine stopping. */
      reason: string;
    }
  | {
      /** An attach that was refused, for example with a run token. */
      event: "refused";
      at: string;
      run: string;
      client: string | null;
      user_agent: string | null;
      reason: string;
      /** Refused attaches before this one that weren't logged ({@link REFUSED_LOG_LIMIT}). */
      suppressed?: number;
    };

export type AttachLogger = (entry: AttachLogEntry) => void;

/** What the server keeps for each attach socket. */
export interface AttachSocket {
  kind: "attach";
  runId: string;
  client: string | null;
  userAgent: string | null;
  authenticated: boolean;
  /** The web session the upgrade carried (§13.2); the first message then needs no token. */
  webSession?: string;
  timer?: ReturnType<typeof setTimeout>;
  session?: AttachSession;
  /** Input that arrived while the stream was opening. */
  pending: (string | Uint8Array)[];
  /** A size that arrived while the stream was opening. */
  pendingSize?: { cols: number; rows: number };
  /** Set once the socket has closed, so a stream that opens late is closed at once. */
  closed: boolean;
  /** Set once the engine has refused it (and logged why). */
  refused?: boolean;
  /** The session's id and start, once logged. */
  logged?: { id: string; started: number };
  /** Why the session ends, when the engine ends it. */
  endReason?: string;
}

/** Is this request a WebSocket upgrade for attaching? Gives the run id. */
export function attachUpgrade(request: Request, pathname: string): string | undefined {
  if (request.method !== "GET") return undefined;
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return undefined;
  const match = ATTACH_PATH.exec(pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1] as string);
  } catch {
    return undefined;
  }
}

export function newAttachSocket(
  runId: string,
  request: Request,
  client: string | null,
  session?: string,
): AttachSocket {
  return {
    kind: "attach",
    runId,
    client,
    userAgent: request.headers.get("user-agent"),
    authenticated: false,
    ...(session !== undefined ? { webSession: session } : {}),
    pending: [],
    closed: false,
  };
}

/** The plain-HTTP side: the path exists, but only as a WebSocket. */
export function attachRoutes(router: Router): void {
  router.get("/v1/runs/:id/attach", () => {
    throw new ApiError(426, "upgrade_required", "this endpoint is a WebSocket", {
      upgrade: "websocket",
    });
  });
}

export interface AttachOptions {
  store: Store;
  /** The human token and web sessions (§13.2). */
  humanToken: HumanAuth;
  /** Without it, every attach is refused (4503). */
  runtime?: NodeRuntime | undefined;
  /** How long a socket may go without a valid token (§13.2: 5 s). */
  authTimeoutMs: number;
  log: AttachLogger;
  now?: () => Date;
  historyLines?: number;
  /** How many refused attaches are logged per window; {@link REFUSED_LOG_LIMIT} by default. */
  refusedLogLimit?: { count: number; windowMs: number };
  /** The engine's version and contract range (§4.6); this build's by default. */
  contract?: EngineContract;
}

/** The `websocket` handlers for attach sockets. */
export function attachWebSocket(options: AttachOptions): WebSocketHandler<AttachSocket> {
  const now = () => options.now?.() ?? new Date();
  const engineContract = options.contract ?? ENGINE_CONTRACT;
  const limit = options.refusedLogLimit ?? REFUSED_LOG_LIMIT;
  const refusals = { windowStart: Number.NEGATIVE_INFINITY, logged: 0, suppressed: 0 };
  const logRefusal = (ws: ServerWebSocket<AttachSocket>, reason: string) => {
    ws.data.refused = true;
    const at = now();
    if (at.getTime() - refusals.windowStart >= limit.windowMs) {
      refusals.windowStart = at.getTime();
      refusals.logged = 0;
    }
    if (refusals.logged < limit.count) {
      refusals.logged++;
      const suppressed = refusals.suppressed;
      refusals.suppressed = 0;
      options.log({
        event: "refused",
        at: at.toISOString(),
        run: ws.data.runId,
        client: ws.data.client,
        user_agent: ws.data.userAgent,
        reason,
        ...(suppressed > 0 ? { suppressed } : {}),
      });
    } else {
      refusals.suppressed++;
    }
  };
  const refuse = (ws: ServerWebSocket<AttachSocket>, code: number, reason: string) => {
    logRefusal(ws, reason);
    ws.close(code, reason);
  };

  const open = async (ws: ServerWebSocket<AttachSocket>, size: { cols: number; rows: number }) => {
    const run = options.store.run(ws.data.runId);
    if (!run)
      return refuse(ws, ATTACH_CLOSE.unknownRun, closeReason(`unknown run: ${ws.data.runId}`));
    if (run.terminal === null) {
      return refuse(ws, ATTACH_CLOSE.noTerminal, `run ${run.id} has no terminal yet`);
    }
    const runtime = options.runtime;
    if (!runtime) return refuse(ws, ATTACH_CLOSE.unavailable, "the engine has no node runtime");
    const lines = options.historyLines ?? ATTACH_HISTORY_LINES;
    let history: string;
    let session: AttachSession | undefined;
    // The stream opens first and what it paints waits until the history is
    // sent: output written while the history is read isn't lost. (Some of it
    // may be in both.)
    const early: Uint8Array[] = [];
    let live = false;
    try {
      session = await runtime.attach(run.terminal, { ...size, history: 0 });
      session.onData((data) => {
        if (!live) early.push(data);
        else if (!ws.data.closed) ws.send(data);
      });
      history = (await runtime.read(run.terminal, lines)).text;
    } catch (error) {
      session?.close();
      const finished = error instanceof RuntimeError && /^(finished|not_found)$/.test(error.kind);
      return refuse(
        ws,
        finished ? ATTACH_CLOSE.noTerminal : ATTACH_CLOSE.unavailable,
        closeReason(`can't attach to ${run.terminal}: ${describe(error)}`),
      );
    }
    if (ws.data.closed) {
      session.close();
      return;
    }
    ws.data.session = session;
    logAttach(ws, run);
    const ready: AttachReady = {
      type: "attached",
      run: run.id,
      ticket: run.ticket,
      project: run.project,
      chat: chatOf(run),
      terminal: run.terminal,
      history: lines,
    };
    ws.send(JSON.stringify(ready));
    if (history !== "") ws.send(new TextEncoder().encode(toTerminalLines(history)));
    for (const data of early.splice(0)) ws.send(data);
    live = true;
    for (const input of ws.data.pending.splice(0)) session.write(input);
    if (ws.data.pendingSize) session.resize(ws.data.pendingSize.cols, ws.data.pendingSize.rows);
    session.closed.then(() => {
      if (ws.data.closed) return;
      ws.data.endReason = "the terminal ended";
      ws.close(ATTACH_CLOSE.ended, "the terminal ended");
    });
  };

  const chatOf = ({ chat }: Run): AttachReady["chat"] => {
    const record = chat === undefined ? undefined : options.store.chats.get(chat)?.record;
    return record === undefined ? null : { id: record.id, title: record.title };
  };

  const logAttach = (ws: ServerWebSocket<AttachSocket>, run: Run) => {
    const id = `a_${randomBytes(6).toString("hex")}`;
    const at = now();
    ws.data.logged = { id, started: at.getTime() };
    options.log({
      event: "attach",
      session: id,
      at: at.toISOString(),
      run: run.id,
      ticket: run.ticket,
      terminal: run.terminal as string,
      client: ws.data.client,
      user_agent: ws.data.userAgent,
    });
  };

  return {
    open(ws) {
      ws.data.timer = setTimeout(
        () => refuse(ws, WS_CLOSE_POLICY, "no token arrived in time"),
        options.authTimeoutMs,
      );
    },
    message(ws, message) {
      if (ws.data.authenticated) return input(ws, message);
      clearTimeout(ws.data.timer);
      // The server's own limit (WS_MAX_MESSAGE) already refuses these; this
      // keeps the handler safe with any server.
      const size = typeof message === "string" ? Buffer.byteLength(message) : message.length;
      if (size > ATTACH_HELLO_MAX) return refuse(ws, WS_CLOSE_TOO_BIG, "message too big");
      const hello = parseHello(message, ws.data.webSession !== undefined);
      if (typeof hello === "string") return refuse(ws, WS_CLOSE_POLICY, hello);
      const refused = helloRefused(options.humanToken, hello.token, ws.data.webSession);
      if (refused) {
        // A run token can never attach (§7.10): it would be shell access.
        const reason =
          hello.token !== undefined && options.store.runOfToken(hello.token)
            ? "a run token can't attach; attaching needs the human token"
            : refused;
        return refuse(ws, WS_CLOSE_POLICY, reason);
      }
      const mismatch = contractRefusal(helloContract(hello.contract), engineContract);
      if (mismatch) return refuse(ws, ATTACH_CLOSE.contract, mismatch);
      ws.data.authenticated = true;
      open(ws, hello.size).catch((error: unknown) => {
        refuse(ws, ATTACH_CLOSE.unavailable, closeReason(describe(error)));
      });
    },
    close(ws, code, reason) {
      clearTimeout(ws.data.timer);
      ws.data.closed = true;
      if (closedTooBig(code, reason) && !ws.data.refused) {
        if (!ws.data.authenticated) logRefusal(ws, "message too big");
        else ws.data.endReason ??= "message too big";
      }
      ws.data.session?.close();
      const logged = ws.data.logged;
      if (logged) {
        const at = now();
        options.log({
          event: "detach",
          session: logged.id,
          at: at.toISOString(),
          run: ws.data.runId,
          duration_ms: Math.max(0, at.getTime() - logged.started),
          reason: ws.data.endReason ?? "the client detached",
        });
      }
    },
  };
}

/**
 * Whether Bun closed the socket for a message over the server's limit
 * (§13.2), before the handlers saw it. The client gets 1009; the server's
 * `close` handler gets 1006 with Bun's reason.
 */
function closedTooBig(code: number, reason: string | undefined): boolean {
  return code === WS_CLOSE_TOO_BIG || reason === BUN_TOO_BIG_REASON;
}

/** The reason Bun gives when it closes a socket for a message over the limit. */
const BUN_TOO_BIG_REASON = "Received too big message";

/** Input after the token: keys to type, or a new size. */
function input(ws: ServerWebSocket<AttachSocket>, message: string | Buffer): void {
  const session = ws.data.session;
  if (typeof message !== "string") {
    const bytes = new Uint8Array(message);
    if (session) session.write(bytes);
    else ws.data.pending.push(bytes);
    return;
  }
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return;
  }
  const parsed = AttachClientMessageSchema.safeParse(value);
  if (!parsed.success) return;
  const command = parsed.data;
  if (command.type === "resize") {
    if (session) session.resize(command.cols, command.rows);
    else ws.data.pendingSize = { cols: command.cols, rows: command.rows };
  } else if (session) session.write(command.data);
  else ws.data.pending.push(command.data);
}

/** A first message without the token, for sockets with a web session (§13.2). */
const SessionAttachHelloSchema = AttachHelloSchema.partial({ token: true });

function parseHello(
  message: string | Buffer,
  session: boolean,
): { token?: string; contract?: number; size: { cols: number; rows: number } } | string {
  const reason = 'the first message must be {"token": "…", "cols": …, "rows": …}';
  if (typeof message !== "string") return reason;
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return reason;
  }
  const hello = (session ? SessionAttachHelloSchema : AttachHelloSchema).safeParse(value);
  if (!hello.success) return reason;
  return {
    ...(hello.data.token !== undefined ? { token: hello.data.token } : {}),
    ...(hello.data.contract !== undefined ? { contract: hello.data.contract } : {}),
    size: {
      cols: hello.data.cols ?? DEFAULT_SIZE.cols,
      rows: hello.data.rows ?? DEFAULT_SIZE.rows,
    },
  };
}

/** `read`'s text as a terminal shows it: line breaks as CR LF, ending with one. */
function toTerminalLines(text: string): string {
  return `${text.replace(/\r?\n/g, "\r\n")}\r\n`;
}

/** A WebSocket close reason is at most 123 bytes. */
function closeReason(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= 123) return text;
  return `${new TextDecoder().decode(bytes.slice(0, 119)).replace(/�$/, "")}…`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Appends attach log entries to `runtime/attach.jsonl` in the data folder
 * (not committed, mode `0600`) and prints each to standard error. A file
 * that reaches `maxBytes` is moved to `attach.jsonl.1` (replacing it).
 */
export function fileAttachLogger(
  dataDir: string,
  print = true,
  maxBytes = ATTACH_LOG_MAX_BYTES,
): AttachLogger {
  const dir = join(dataDir, "runtime");
  const path = join(dir, "attach.jsonl");
  let queue: Promise<void> = Promise.resolve();
  return (entry) => {
    if (print) console.error(`attach: ${describeEntry(entry)}`);
    queue = queue
      .then(async () => {
        await mkdir(dir, { recursive: true });
        const line = `${JSON.stringify(entry)}\n`;
        const size = await stat(path).then(
          (s) => s.size,
          () => 0,
        );
        if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
          await rename(path, `${path}.1`);
        }
        await appendFile(path, line, { mode: 0o600 });
        await chmod(path, 0o600);
      })
      .catch((error: unknown) => console.error("attach log:", error));
  };
}

/**
 * One log entry as a line for standard error. A refused attach's run id
 * comes from the URL, and its reason may quote it: both are printed as JSON
 * strings, so they can't carry escape sequences to the terminal.
 */
export function describeEntry(entry: AttachLogEntry): string {
  switch (entry.event) {
    case "attach":
      return `${entry.session} ${entry.client ?? "?"} attached to run ${entry.run} (${entry.terminal})`;
    case "detach":
      return `${entry.session} left run ${entry.run} after ${Math.round(entry.duration_ms / 1000)} s: ${entry.reason}`;
    case "refused": {
      const more =
        entry.suppressed !== undefined ? ` (${entry.suppressed} more before it not logged)` : "";
      return `${entry.client ?? "?"} refused for run ${JSON.stringify(entry.run)}: ${JSON.stringify(entry.reason)}${more}`;
    }
  }
}
