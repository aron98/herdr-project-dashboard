/**
 * What travels over the HTTP API (§13) beyond the model itself: the change
 * feed, health, errors, and the clients' `client.toml` (§12.4). The engine
 * produces these; the CLI, the web board and the mods (through the generated
 * `contract.js`) read them.
 */
import { z } from "zod";
import { DateTimeSchema, IdSchema, TicketKeySchema } from "./common.ts";

// ── Change feed (§13.1) ───────────────────────────────────────────────────────

const ticketChange = z.strictObject({
  kind: z.literal("ticket"),
  project: IdSchema,
  key: TicketKeySchema,
});
/** A schedule changed, appeared or went away; `id` is its file's name without `.md`. */
const scheduleChange = z.strictObject({
  kind: z.literal("schedule"),
  project: IdSchema,
  id: z.string().min(1),
});
/**
 * The project as a whole: its settings or workflow were reloaded, it was
 * loaded or unloaded, or its problems changed. Views reload it and its tickets.
 */
const projectChange = z.strictObject({
  kind: z.literal("project"),
  project: IdSchema,
});
/** A draft (§9.1) appeared, changed or went away (accepted or discarded). */
const draftChange = z.strictObject({
  kind: z.literal("draft"),
  project: IdSchema,
  id: z.string().min(1),
});
/**
 * The stored inbox (`runtime/inbox.json`, §11) changed: an item was
 * dismissed, a notice raised or pruned. Views reload the inbox.
 */
const inboxChange = z.strictObject({
  kind: z.literal("inbox"),
});

/** `config.toml` changed, through the API or by hand (§12.5). Views reload the settings. */
const settingsChange = z.strictObject({
  kind: z.literal("settings"),
});
/** A node check after a node's change, or one asked for, started or ended (§4.3, §12.5). */
const nodesChange = z.strictObject({
  kind: z.literal("nodes"),
});

/**
 * An account's usage-limit mark was set or cleared (§7.11). Views reload
 * the accounts (`GET /v1/accounts`).
 */
const accountsChange = z.strictObject({
  kind: z.literal("accounts"),
});

/** A project's chat or its messages changed (§9.3). Views read the messages they don't have yet. */
const chatChange = z.strictObject({
  kind: z.literal("chat"),
  project: IdSchema,
  id: z.string().min(1),
});

/** What changed; views reload the thing named. More kinds come with later milestones. */
export const ChangeSubjectSchema = z.discriminatedUnion("kind", [
  ticketChange,
  scheduleChange,
  projectChange,
  draftChange,
  inboxChange,
  settingsChange,
  nodesChange,
  accountsChange,
  chatChange,
]);
export type ChangeSubject = z.infer<typeof ChangeSubjectSchema>;

const changeFields = {
  /** Position in the engine's change log, from 1. */
  seq: z.int().positive(),
  /** When the change was recorded. */
  at: DateTimeSchema,
};
export const ChangeSchema = z.discriminatedUnion("kind", [
  ticketChange.extend(changeFields),
  scheduleChange.extend(changeFields),
  projectChange.extend(changeFields),
  draftChange.extend(changeFields),
  inboxChange.extend(changeFields),
  settingsChange.extend(changeFields),
  nodesChange.extend(changeFields),
  accountsChange.extend(changeFields),
  chatChange.extend(changeFields),
]);
export type Change = z.infer<typeof ChangeSchema>;

/** One answer of the change feed: the changes after a cursor, and the cursor to ask with next. */
export const ChangeBatchSchema = z.strictObject({
  cursor: z.string().min(1),
  changes: z.array(ChangeSchema),
  /**
   * The changes after the given cursor are no longer known (the engine
   * restarted, or the client fell too far behind): reload everything.
   */
  reset: z.boolean(),
});
export type ChangeBatch = z.infer<typeof ChangeBatchSchema>;

/**
 * The first message on the change feed's WebSocket (§13.2): the human token,
 * the cursor to resume from (absent, null or empty: from now) and the
 * client's contract (§4.6). Other fields are ignored.
 */
export const FeedHelloSchema = z.object({
  token: z.string().min(1),
  since: z.string().nullable().optional(),
  /** The client's contract (§4.6); absent: 1. */
  contract: z.int().optional(),
});
export type FeedHello = z.infer<typeof FeedHelloSchema>;

// ── Attach (§7.10) ───────────────────────────────────────────────────────────

/** A terminal size in cells. */
const TerminalCellsSchema = z.int().min(1).max(1000);

/**
 * The first message on `GET /v1/runs/:id/attach` (§7.10, §13.2): the human
 * token and the client's terminal size (80 × 24 when left out).
 */
export const AttachHelloSchema = z.object({
  token: z.string().min(1),
  /** The client's contract (§4.6); absent: 1. */
  contract: z.int().optional(),
  cols: TerminalCellsSchema.optional(),
  rows: TerminalCellsSchema.optional(),
});
export type AttachHello = z.infer<typeof AttachHelloSchema>;

/**
 * Later text messages from the client: a new size, or text to type. Keys
 * may also come as binary messages, which go to the terminal as they are.
 */
export const AttachClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("resize"), cols: TerminalCellsSchema, rows: TerminalCellsSchema }),
  z.object({ type: z.literal("input"), data: z.string() }),
]);
export type AttachClientMessage = z.infer<typeof AttachClientMessageSchema>;

/**
 * The largest message a client may send on any of the engine's WebSockets
 * (§13.2): the first one holds only a token (and a size or cursor). Bun
 * reads a whole message before the engine sees it, so the limit holds for
 * every message, before the token is checked; clients send a long paste as
 * several binary messages ({@link inputChunks}).
 */
export const WS_MAX_MESSAGE = 4096;

/** Input for an attached terminal, cut into binary messages within {@link WS_MAX_MESSAGE}. */
export function inputChunks(data: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < data.length; at += WS_MAX_MESSAGE) {
    chunks.push(data.subarray(at, at + WS_MAX_MESSAGE));
  }
  return chunks;
}

/**
 * The engine's one text message, once the token is accepted; then binary
 * messages follow: the history (`history` lines asked for), then what the
 * terminal paints.
 */
export const AttachReadySchema = z.object({
  type: z.literal("attached"),
  run: z.string(),
  ticket: z.string().nullable(),
  /** The run's project; absent from an older engine of the same contract, as is `chat`. */
  project: z.string().optional(),
  /** A chat run's chat (§9.3), `null` for any other run's or one whose files are gone. */
  chat: z.object({ id: z.string(), title: z.string() }).nullish(),
  terminal: z.string(),
  history: z.int().nonnegative(),
});
export type AttachReady = z.infer<typeof AttachReadySchema>;

// ── Health (§13.3) ────────────────────────────────────────────────────────────

/** A file the engine couldn't load (§5.6). */
export const InvalidFileSchema = z.strictObject({
  /** Relative to the data folder, except the global `workflow.toml`'s and `config.toml`'s. */
  path: z.string().min(1),
  message: z.string(),
  /** The field, as a dotted path, if the problem is in one. */
  field: z.string().optional(),
  line: z.int().positive().optional(),
});
export type InvalidFile = z.infer<typeof InvalidFileSchema>;

/** A node the engine can't reach (§4.3). */
export const UnreachableNodeSchema = z.strictObject({
  node: z.string().min(1),
  message: z.string(),
});
export type UnreachableNode = z.infer<typeof UnreachableNodeSchema>;

/**
 * A setting written but not yet in use (§12.5): it waits for the engine's
 * next start. `running` is the value in use, `file` the one written.
 */
export const RestartPendingSchema = z.strictObject({
  setting: z.string().min(1),
  running: z.unknown(),
  file: z.unknown(),
});
export type RestartPending = z.infer<typeof RestartPendingSchema>;

/**
 * A forge the engine can't use as it is (§8.6, §13.3): `[github]` settings
 * it can't use (a key file that can't be read), a rate limit it waits for
 * (`until`), or one that has failed for a while.
 */
export const ForgeProblemSchema = z.strictObject({
  forge: z.string().min(1),
  message: z.string(),
  until: DateTimeSchema.optional(),
});
export type ForgeProblem = z.infer<typeof ForgeProblemSchema>;

/**
 * A part of the engine that should run and didn't start (§4.6, §13.3), after
 * a switch or one that was undone; the engine keeps trying.
 */
export const StoppedPartSchema = z.strictObject({
  /** `run tracker`, `dispatcher`, `pull request follower`, `scheduler` or `issue sync`. */
  part: z.string().min(1),
  message: z.string(),
});
export type StoppedPart = z.infer<typeof StoppedPartSchema>;

export const HEALTH_STATUSES = ["ok", "degraded"] as const;
export const NODE_REACHABILITIES = ["unknown", "checked"] as const;

/** `GET /v1/health`'s `update` (§4.6, §13.3). */
export const UpdateHealthSchema = z.strictObject({
  channel: z.enum(["stable", "off"]),
  /** Whether this engine switches its binary by itself (§4.6). */
  can_switch: z.boolean(),
  state: z.enum(["idle", "checking", "downloading", "ready", "blocked", "switching"]),
  /** Changing requests are refused with `updating` for now. */
  changes_held: z.boolean().optional(),
  /** The newest verified release, when it is newer and not installed. */
  available: z.string().nullable(),
  /** The version kept as `board-engine.previous`. */
  previous: z.string().nullable(),
  /** The versions marked failed. */
  failed: z.array(z.string()),
  /** The latest switch's result; `null` before the first. */
  last: z
    .strictObject({
      result: z.enum(["updated", "rolled_back", "refused"]),
      from: z.string(),
      to: z.string(),
      at: DateTimeSchema,
      reason: z.string().nullable(),
    })
    .nullable(),
});
export type UpdateHealth = z.infer<typeof UpdateHealthSchema>;

/** `GET /v1/health`. `ok` with no problems, `degraded` otherwise; the engine runs either way. */
export const HealthSchema = z.strictObject({
  status: z.enum(HEALTH_STATUSES),
  version: z.string().min(1),
  /**
   * The API contract the engine speaks and the oldest it still serves
   * (§4.6). Older engines leave them out: they speak contract 1 only.
   */
  contract: z.int().positive().optional(),
  min_contract: z.int().positive().optional(),
  /** The data folder's format (§4.6); older engines leave it out. */
  data_format: z.int().positive().optional(),
  /** The self-update (§4.6); older engines, and engines that don't check, leave it out. */
  update: UpdateHealthSchema.optional(),
  started_at: DateTimeSchema,
  /**
   * Whether nodes have been checked: `unknown` until the first check (and
   * without a node service), so an empty `unreachable_nodes` then says
   * nothing. Unknown reachability alone doesn't make the status `degraded`.
   */
  node_reachability: z.enum(NODE_REACHABILITIES),
  /** When the nodes were last checked; `null` while unknown. */
  nodes_checked_at: DateTimeSchema.nullable(),
  problems: z.strictObject({
    invalid_files: z.array(InvalidFileSchema),
    unreachable_nodes: z.array(UnreachableNodeSchema),
    /** Forges the engine can't use as it is (§8.6); older engines leave it out. */
    forges: z.array(ForgeProblemSchema).optional(),
    /** Parts of the engine that didn't start (§4.6); left out when all run. */
    stopped_parts: z.array(StoppedPartSchema).optional(),
  }),
  /** Settings written but not yet in use (§12.5); not a problem. Older engines leave it out. */
  restart_pending: z.array(RestartPendingSchema).optional(),
});
export type Health = z.infer<typeof HealthSchema>;

// ── Errors (§13.3) ────────────────────────────────────────────────────────────

/** Every error answer: `{ "error": { "code", "message", "details"? } }`. */
export const ApiErrorBodySchema = z.strictObject({
  error: z.strictObject({
    code: z.string().min(1),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

// ── Clients: ~/.config/herdr-board/client.toml (§12.4) ────────────────────────

/** The engine's base URL in `client.toml`: `http(s)://host[:port]`, no path; trailing slashes are dropped. */
export const ENGINE_URL_PATTERN = /^https?:\/\/[^/\s?#]+\/*$/;

/** Where the mods (and other clients) find the engine and the human token. */
export const ClientConfigSchema = z.strictObject({
  url: z.string().regex(ENGINE_URL_PATTERN, "must be http(s)://host:port").optional(),
  token_file: z.string().min(1).optional(),
});
export type ClientConfig = z.infer<typeof ClientConfigSchema>;

/** The settings `client.toml` may have: {@link ClientConfigSchema}'s keys. */
export const CLIENT_CONFIG_KEYS = ClientConfigSchema.keyof().options;

/** The client config's file, and the values it may leave out. */
export const CLIENT_CONFIG_DEFAULTS = {
  path: "~/.config/herdr-board/client.toml",
  url: "http://127.0.0.1:7317",
  token_file: "~/.config/herdr-board/token",
} as const;
