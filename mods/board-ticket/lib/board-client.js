// Copied by mods/build.ts from mods/shared/board-client.js; do not edit.
// @ts-check
/**
 * The mods' client for the board engine (spec §12.4, §13.1, §13.2).
 *
 * - Reads `client.toml` and the human token it names.
 * - Calls the API with `fetch` and `Authorization: Bearer <token>`.
 * - Follows the change feed by WebSocket, sending the token as the first
 *   message (the Herdr app refuses credential headers on WebSockets, spike S1),
 *   and falls back to the long poll when the WebSocket isn't available.
 * - Keeps the views' data in {@link Resource}s that reload when the feed says
 *   something changed, and tells the view to redraw.
 *
 * It imports only the generated contract: everything that touches Herdr
 * comes in as {@link ClientIo}, so it runs under `bun test` too. `board-io.js` wires it to
 * the app. Copied into each mod's `lib/` by `mods/build.ts`.
 */

import {
  BOARD_CONTRACT,
  CLIENT_CONFIG_KEYS,
  CONTRACT_HEADER,
  CONTRACT_MISMATCH,
  ENGINE_URL_PATTERN,
} from "./contract.js";

/**
 * @typedef {object} ClientIo
 * @property {(path: string) => Promise<string | null>} readTextFile Text of a file, or null if absent.
 * @property {() => string} home The user's home folder, for `~`.
 * @property {(url: string, options?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<FetchResponse>} fetch
 * @property {(url: string) => Promise<FeedSocket>} connectWebSocket
 */

/**
 * @typedef {object} FetchResponse
 * @property {number} status
 * @property {boolean} ok
 * @property {() => Promise<string>} text
 */

/**
 * @typedef {object} FeedSocket
 * @property {() => Promise<string | Uint8Array>} read Waits for the next message; rejects once closed.
 * @property {(data: string) => Promise<void>} write
 * @property {() => Promise<void>} close
 */

/**
 * @typedef {object} ClientDefaults
 * @property {string} path Where `client.toml` is.
 * @property {string} url The engine, when `client.toml` doesn't say.
 * @property {string} token_file The token, when `client.toml` doesn't say.
 */

/**
 * @typedef {object} ClientOptions
 * @property {ClientDefaults} defaults From the contract's `CLIENT_CONFIG_DEFAULTS`.
 * @property {string} [configPath] Read this `client.toml` instead of the default one.
 * @property {number} [wsRetryAfterPolls] Long polls between attempts to go back to the WebSocket.
 * @property {number[]} [backoffMs] Waits after successive failures; the last one repeats.
 * @property {number} [reconnectMs] Wait before reconnecting after a WebSocket that worked closes.
 * @property {number} [mismatchCheckMs] How often a mismatched client checks the engine again.
 */

/**
 * @typedef {"starting" | "live" | "disconnected" | "offline" | "unauthorized" | "unconfigured" | "mismatched" | "stopped"} ClientStatus
 *
 * - `starting`: no answer from the engine yet.
 * - `live`: following the change feed.
 * - `disconnected`: the change feed's WebSocket closed; reconnecting.
 * - `offline`: the engine can't be reached (or answered with an error); retrying.
 * - `unauthorized`: the engine refused the token; reading it again and retrying.
 * - `unconfigured`: `client.toml` or the token file is missing or wrong; retrying.
 * - `mismatched`: the engine speaks another contract than the mods (§4.6,
 *   {@link ClientState.skew}); the client stops calling it and only reads
 *   `/v1/health` now and then, to go on once the engine or the mods are updated.
 * - `stopped`: {@link BoardClient.stop} was called.
 */

/**
 * @typedef {object} ContractSkew Which side is older when the engine and the mods don't share a contract (§4.6).
 * @property {"mods_old" | "engine_old"} side
 * @property {string} version The engine's version.
 * @property {number} contract The newest contract the engine serves.
 * @property {number} min_contract The oldest.
 * @property {number} mods_contract The mods' own: {@link BOARD_CONTRACT}.
 */

/**
 * @typedef {object} ClientState
 * @property {ClientStatus} status
 * @property {"websocket" | "poll" | null} transport How the feed is followed now.
 * @property {string | null} error Why the client isn't live, for the view to show.
 * @property {string | null} url The engine's base URL, once known.
 * @property {string | null} cursor The change feed's cursor.
 * @property {import("./contract.js").Change[]} recentChanges The latest changes, oldest first (at most 20).
 * @property {ContractSkew | null} skew Set while `mismatched`.
 */

/**
 * @typedef {object} Runner What a view's task hands to {@link BoardClient.run}.
 * @property {(ms: number) => Promise<void>} sleep `cx.sleep`: mods have no `setTimeout`.
 * @property {() => void} notify `cx.notify`: redraw the view.
 */

const DEFAULT_BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
const DEFAULT_WS_RETRY_AFTER_POLLS = 10;
const DEFAULT_RECONNECT_MS = 1000;
/** How often a mismatched client asks `/v1/health` whether the engine changed. */
const DEFAULT_MISMATCH_CHECK_MS = 60_000;
const RECENT = 20;

/** An error answer from the API (§13.3), or a failure to reach it. */
export class BoardApiError extends Error {
  /**
   * @param {number} status HTTP status; 0 when the engine couldn't be reached.
   * @param {string} code Such as `unauthorized`, `not_found`, `unreachable`.
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = "BoardApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** `client.toml` or the token can't be used. */
export class BoardConfigError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "BoardConfigError";
  }
}

// ── client.toml ───────────────────────────────────────────────────────────────

/**
 * Parses the small TOML subset `client.toml` uses: top-level `key = "string"`
 * pairs (basic or literal strings) and comments. Throws a
 * {@link BoardConfigError} naming the line for anything else.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseClientToml(text) {
  /** @type {Record<string, string>} */
  const values = {};
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    const value = match ? tomlString(/** @type {string} */ (match[2])) : undefined;
    if (!match || value === undefined) {
      throw new BoardConfigError(`client.toml, line ${index + 1}: expected key = "text"`);
    }
    const key = /** @type {string} */ (match[1]);
    if (Object.hasOwn(values, key)) {
      throw new BoardConfigError(`client.toml, line ${index + 1}: ${key} is set twice`);
    }
    values[key] = value;
  }
  return values;
}

/**
 * A TOML basic ("…") or literal ('…') string followed by an optional comment,
 * or undefined if `text` isn't one.
 *
 * @param {string} text
 * @returns {string | undefined}
 */
function tomlString(text) {
  const literal = /^'([^'\n]*)'\s*(#.*)?$/.exec(text);
  if (literal) return literal[1];
  const basic = /^"((?:[^"\\\n]|\\.)*)"\s*(#.*)?$/.exec(text);
  if (!basic) return undefined;
  /** @type {Record<string, string>} */
  const escapes = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
  let ok = true;
  const value = /** @type {string} */ (basic[1]).replace(
    /\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g,
    (_, sequence) => {
      if (sequence.length > 1) return String.fromCodePoint(Number.parseInt(sequence.slice(1), 16));
      if (sequence in escapes) return /** @type {string} */ (escapes[sequence]);
      ok = false;
      return "";
    },
  );
  return ok ? value : undefined;
}

/**
 * `~` and `~/…` relative to `home`; other paths as they are.
 *
 * @param {string} path
 * @param {string} home
 */
export function expandHome(path, home) {
  if (path === "~") return home;
  if (path.startsWith("~/")) return `${home.replace(/\/+$/, "")}/${path.slice(2)}`;
  return path;
}

/**
 * Reads `client.toml` (missing: the defaults) and the token file it names.
 *
 * @param {ClientIo} io
 * @param {ClientDefaults} defaults
 * @param {string} [configPath]
 * @returns {Promise<{ url: string; token: string }>}
 */
export async function readClientConfig(io, defaults, configPath) {
  const home = io.home();
  const path = expandHome(configPath ?? defaults.path, home);
  const text = await readFile(io, path, "client.toml");
  const values = text === null ? {} : parseClientToml(text);
  for (const key of Object.keys(values)) {
    if (!(/** @type {readonly string[]} */ (CLIENT_CONFIG_KEYS).includes(key))) {
      throw new BoardConfigError(`client.toml: unknown setting ${key}`);
    }
  }
  /** @type {import("./contract.js").ClientConfig} */
  const config = values;
  const url = config.url ?? defaults.url;
  if (!ENGINE_URL_PATTERN.test(url)) {
    throw new BoardConfigError(`client.toml: url must be http(s)://host:port, not ${url}`);
  }
  const tokenFile = expandHome(config.token_file ?? defaults.token_file, home);
  const token = (await readFile(io, tokenFile, "the token file"))?.trim();
  if (token === undefined) {
    throw new BoardConfigError(`no token at ${tokenFile}: is the engine set up on this machine?`);
  }
  if (token === "") throw new BoardConfigError(`the token file ${tokenFile} is empty`);
  return { url: url.replace(/\/+$/, ""), token };
}

/**
 * @param {ClientIo} io
 * @param {string} path
 * @param {string} what
 */
async function readFile(io, path, what) {
  try {
    return await io.readTextFile(path);
  } catch (error) {
    throw new BoardConfigError(`can't read ${what} ${path}: ${messageOf(error)}`);
  }
}

// ── Resources ─────────────────────────────────────────────────────────────────

/**
 * One thing a view shows, loaded from the API and reloaded when the change
 * feed names something it depends on.
 *
 * @template T
 */
export class Resource {
  /**
   * @param {BoardClient} client
   * @param {string | null} path Such as `/v1/health`; null while there is nothing to load.
   * @param {(change: import("./contract.js").Change) => boolean} affects Which changes make it reload.
   */
  constructor(client, path, affects) {
    this.client = client;
    this.path = path;
    this.affects = affects;
    /** @type {T | undefined} The latest data; kept while a reload fails. */
    this.data = undefined;
    /** @type {BoardApiError | null} Why the latest load failed. */
    this.error = null;
    this.loading = false;
    /** @type {Date | null} */
    this.loadedAt = null;
    /** Bumped by {@link moveTo}, so a load of an older path is dropped. */
    this.generation = 0;
  }

  /**
   * Points it at another path and forgets what the old one loaded. A load of
   * the old path still in flight is dropped when it answers.
   *
   * @param {string | null} path
   */
  moveTo(path) {
    if (path === this.path) return;
    this.path = path;
    this.generation++;
    this.data = undefined;
    this.error = null;
    this.loading = false;
    this.loadedAt = null;
  }

  /**
   * Loads it now. Never throws: a failure is kept in {@link error}. Does
   * nothing without a path, and drops the answer if {@link moveTo} was called
   * while it was on its way.
   */
  async reload() {
    const path = this.path;
    if (path === null) return;
    const generation = this.generation;
    this.loading = true;
    try {
      const data = /** @type {T} */ (await this.client.get(path));
      if (generation !== this.generation) return;
      this.data = data;
      this.error = null;
      this.loadedAt = new Date();
    } catch (error) {
      if (generation !== this.generation) return;
      this.error = toApiError(error);
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }
}

// ── The client ────────────────────────────────────────────────────────────────

export class BoardClient {
  /**
   * @param {ClientIo} io
   * @param {ClientOptions} options
   */
  constructor(io, options) {
    this.io = io;
    this.options = options;
    /** @type {ClientState} */
    this.state = {
      status: "starting",
      transport: null,
      error: null,
      url: null,
      cursor: null,
      recentChanges: [],
      skew: null,
    };
    /** @type {{ url: string; token: string } | null} */
    this.config = null;
    /** @type {Resource<any>[]} */
    this.resources = [];
    /** @type {FeedSocket | null} */
    this.socket = null;
    this.stopped = false;
  }

  /**
   * Something the view shows. Register resources before {@link run}; they load
   * when the client connects and reload on matching changes (all by default).
   *
   * @template [T=unknown]
   * @param {string | null} path Null while there is nothing to load (see {@link Resource.moveTo}).
   * @param {{ affects?: (change: import("./contract.js").Change) => boolean }} [options]
   * @returns {Resource<T>}
   */
  resource(path, options = {}) {
    /** @type {Resource<T>} */
    const resource = new Resource(this, path, options.affects ?? (() => true));
    this.resources.push(resource);
    return resource;
  }

  /**
   * Calls the API. Resolves with the parsed JSON body; rejects with a
   * {@link BoardApiError} (or a {@link BoardConfigError} before configuration).
   *
   * @param {string} method
   * @param {string} path Under the engine's URL, such as `/v1/health`.
   * @param {unknown} [body] Sent as JSON.
   * @returns {Promise<unknown>}
   */
  async request(method, path, body) {
    // Against an engine of another contract the mods stop calling it (§4.6):
    // only `/v1/health`, which every contract may read, still goes out.
    const skew = this.state.skew;
    if (this.state.status === "mismatched" && skew !== null && path !== "/v1/health") {
      throw new BoardApiError(409, CONTRACT_MISMATCH, skewMessage(skew));
    }
    const config = this.config ?? (await this.configure());
    /** @type {Record<string, string>} */
    const headers = {
      Authorization: `Bearer ${config.token}`,
      Accept: "application/json",
      [CONTRACT_HEADER]: String(BOARD_CONTRACT),
    };
    /** @type {{ method: string; headers: Record<string, string>; body?: string }} */
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await this.io.fetch(`${config.url}${path}`, init);
    } catch (error) {
      throw new BoardApiError(0, "unreachable", `can't reach ${config.url}: ${messageOf(error)}`);
    }
    const text = await response.text();
    /** @type {unknown} */
    let parsed;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      throw new BoardApiError(response.status, "bad_response", `${path}: the answer isn't JSON`);
    }
    if (!response.ok) throw errorFromBody(response.status, parsed);
    return parsed;
  }

  /**
   * @param {string} path
   * @returns {Promise<unknown>}
   */
  get(path) {
    return this.request("GET", path);
  }

  /** Reads `client.toml` and the token again. */
  async configure() {
    const config = await readClientConfig(this.io, this.options.defaults, this.options.configPath);
    this.config = config;
    this.state.url = config.url;
    return config;
  }

  /**
   * Follows the change feed until {@link stop}: connects, loads the
   * resources, reloads them on changes, and reconnects after failures. Run it
   * from a view's task: `cx.spawn(async (cx) => client.run({ sleep: (ms) =>
   * cx.sleep(ms), notify: () => cx.notify() }))`.
   *
   * @param {Runner} runner
   */
  async run(runner) {
    const backoff = this.options.backoffMs ?? DEFAULT_BACKOFF_MS;
    const wsRetry = this.options.wsRetryAfterPolls ?? DEFAULT_WS_RETRY_AFTER_POLLS;
    const reconnect = this.options.reconnectMs ?? DEFAULT_RECONNECT_MS;
    const mismatchCheck = this.options.mismatchCheckMs ?? DEFAULT_MISMATCH_CHECK_MS;
    let failures = 0;
    let pollsUntilWs = 0;
    while (!this.stopped) {
      try {
        await this.configure();
        if (this.state.status === "mismatched") {
          // Only /v1/health, which every contract may read (§4.6).
          const skew = contractSkewOf(await this.get("/v1/health"));
          if (skew !== null) {
            this.mismatched(skew);
            runner.notify();
            await runner.sleep(mismatchCheck);
            continue;
          }
          this.state.skew = null;
          this.state.status = "starting";
          pollsUntilWs = 0;
        }
        if (pollsUntilWs === 0) {
          const followed = await this.followWebSocket(runner, () => {
            failures = 0;
          });
          if (this.stopped) break;
          // It worked for a while: reconnect after a short wait, so an engine
          // that keeps closing the socket can't cause a tight loop. It never
          // did: long poll.
          if (followed) {
            await runner.sleep(reconnect);
            continue;
          }
          pollsUntilWs = wsRetry;
        }
        await this.pollOnce(runner);
        failures = 0;
        pollsUntilWs -= 1;
      } catch (error) {
        if (this.stopped) break;
        const skew = mismatchSkew(error);
        if (skew !== null) {
          this.mismatched(skew);
          runner.notify();
          failures = 0;
          await runner.sleep(mismatchCheck);
          continue;
        }
        this.fail(error);
        pollsUntilWs = 0; // after a failure, try the WebSocket first again
        runner.notify();
        const wait = backoff[Math.min(failures, backoff.length - 1)] ?? 1000;
        failures += 1;
        await runner.sleep(wait);
      }
    }
    this.state.status = "stopped";
    this.state.transport = null;
  }

  /** Stops {@link run} and closes the WebSocket. */
  async stop() {
    this.stopped = true;
    const socket = this.socket;
    this.socket = null;
    if (socket) await socket.close().catch(() => {});
  }

  /**
   * Follows the WebSocket until it closes. Resolves true if it delivered at
   * least one batch, false if it never got that far.
   *
   * @param {Runner} runner
   * @param {() => void} onBatch
   */
  async followWebSocket(runner, onBatch) {
    const config = /** @type {{ url: string; token: string }} */ (this.config);
    let socket;
    try {
      socket = await this.io.connectWebSocket(`${config.url.replace(/^http/, "ws")}/v1/events/ws`);
    } catch {
      return false;
    }
    this.socket = socket;
    let delivered = false;
    try {
      /** @type {import("./contract.js").FeedHello} */
      const hello = { token: config.token, contract: BOARD_CONTRACT };
      if (this.state.cursor) hello.since = this.state.cursor;
      await socket.write(JSON.stringify(hello));
      while (!this.stopped) {
        const message = await socket.read();
        const batch = parseBatch(typeof message === "string" ? message : decode(message));
        delivered = true;
        onBatch();
        await this.apply(batch, "websocket", runner);
      }
    } catch (error) {
      if (error instanceof BoardApiError && error.code === "bad_response") throw error;
      // Closed: by the engine (a restart, a refused token) or the network.
    } finally {
      if (this.socket === socket) this.socket = null;
      await socket.close().catch(() => {});
    }
    if (delivered && !this.stopped) {
      // Say so now, not only when reconnecting fails.
      this.state.status = "disconnected";
      this.state.transport = null;
      this.state.error = "the change feed closed; reconnecting";
      runner.notify();
    }
    return delivered;
  }

  /**
   * One long poll (§13.1): answers at once with changes, otherwise after 20 s.
   *
   * @param {Runner} runner
   */
  async pollOnce(runner) {
    const since = this.state.cursor ? `?since=${encodeURIComponent(this.state.cursor)}` : "";
    let batch;
    try {
      batch = parseBatch(await this.get(`/v1/events${since}`));
    } catch (error) {
      // A cursor the engine doesn't understand: start over.
      if (error instanceof BoardApiError && error.code === "invalid_cursor") {
        this.state.cursor = null;
        return;
      }
      throw error;
    }
    await this.apply(batch, "poll", runner);
  }

  /**
   * Takes in one batch: reloads what it touches (everything on a reset or on
   * the first batch after connecting) and redraws.
   *
   * @param {import("./contract.js").ChangeBatch} batch
   * @param {"websocket" | "poll"} transport
   * @param {Runner} runner
   */
  async apply(batch, transport, runner) {
    if (this.stopped) return; // the view may be gone
    const first = this.state.status !== "live" || this.state.transport !== transport;
    const everything = first || batch.reset || this.state.cursor === null;
    this.state.status = "live";
    this.state.transport = transport;
    this.state.error = null;
    this.state.skew = null;
    this.state.cursor = batch.cursor;
    if (batch.changes.length > 0) {
      this.state.recentChanges = [...this.state.recentChanges, ...batch.changes].slice(-RECENT);
    }
    const stale = everything
      ? this.resources
      : this.resources.filter((r) => batch.changes.some((change) => r.affects(change)));
    if (first) runner.notify(); // show "live" before the loads finish
    if (stale.length > 0 || first) {
      await Promise.all(stale.map((resource) => resource.reload()));
      runner.notify();
    }
  }

  /**
   * The engine speaks another contract: stop following it (§4.6).
   *
   * @param {ContractSkew} skew
   */
  mismatched(skew) {
    this.state.status = "mismatched";
    this.state.transport = null;
    this.state.skew = skew;
    this.state.error = skewMessage(skew);
  }

  /** @param {unknown} error */
  fail(error) {
    this.state.transport = null;
    this.state.error = messageOf(error);
    if (error instanceof BoardConfigError) this.state.status = "unconfigured";
    else if (error instanceof BoardApiError && error.status === 401) {
      this.state.status = "unauthorized";
    } else this.state.status = "offline";
  }
}

// ── The version contract (§4.6) ───────────────────────────────────────────────

/**
 * The skew between the mods and an engine of contracts `min`…`max`, or null
 * when the engine serves the mods' contract.
 *
 * @param {string} version
 * @param {number} max
 * @param {number} min
 * @returns {ContractSkew | null}
 */
function skewAgainst(version, max, min) {
  const base = { version, contract: max, min_contract: min, mods_contract: BOARD_CONTRACT };
  if (BOARD_CONTRACT < min) return { side: "mods_old", ...base };
  if (BOARD_CONTRACT > max) return { side: "engine_old", ...base };
  return null;
}

/**
 * The skew an engine's `/v1/health` shows, or null. An engine from before
 * the contract reports none: it speaks contract 1.
 *
 * @param {unknown} health
 * @returns {ContractSkew | null}
 */
export function contractSkewOf(health) {
  const h =
    /** @type {{ version?: unknown; contract?: unknown; min_contract?: unknown } | null} */ (
      health
    );
  const max = typeof h?.contract === "number" ? h.contract : 1;
  const min = typeof h?.min_contract === "number" ? h.min_contract : max;
  return skewAgainst(typeof h?.version === "string" ? h.version : "?", max, min);
}

/**
 * The skew a `contract_mismatch` refusal names, or null for any other error.
 *
 * @param {unknown} error
 * @returns {ContractSkew | null}
 */
export function mismatchSkew(error) {
  if (!(error instanceof BoardApiError) || error.code !== CONTRACT_MISMATCH) return null;
  const d = error.details ?? {};
  if (typeof d.contract !== "number" || typeof d.min_contract !== "number") return null;
  return skewAgainst(typeof d.version === "string" ? d.version : "?", d.contract, d.min_contract);
}

/**
 * What the mods say about a skew: which side is older and what to run.
 *
 * @param {ContractSkew} skew
 */
export function skewMessage(skew) {
  return skew.side === "mods_old"
    ? `the board mods are too old for the engine (${skew.version}); run board mods install from a checkout of v${skew.version}`
    : `the engine (${skew.version}) is older than the board mods; update it: board engine update (from M13.3; until then, start a newer board-engine)`;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * A change batch, or a {@link BoardApiError} if the value isn't one.
 *
 * @param {unknown} value A parsed batch, or its JSON text.
 * @returns {import("./contract.js").ChangeBatch}
 */
export function parseBatch(value) {
  let batch = value;
  if (typeof value === "string") {
    try {
      batch = JSON.parse(value);
    } catch {
      batch = undefined;
    }
  }
  const b = /** @type {Record<string, unknown> | null | undefined} */ (batch);
  if (
    typeof b !== "object" ||
    b === null ||
    typeof b.cursor !== "string" ||
    !Array.isArray(b.changes) ||
    typeof b.reset !== "boolean"
  ) {
    throw new BoardApiError(0, "bad_response", "the change feed sent something that isn't a batch");
  }
  return /** @type {import("./contract.js").ChangeBatch} */ (/** @type {unknown} */ (b));
}

/**
 * @param {number} status
 * @param {unknown} body
 */
function errorFromBody(status, body) {
  const error =
    /** @type {{ error?: { code?: unknown; message?: unknown; details?: unknown } }} */ (body)
      ?.error;
  const code = typeof error?.code === "string" ? error.code : `http_${status}`;
  const message = typeof error?.message === "string" ? error.message : `HTTP ${status}`;
  const details =
    typeof error?.details === "object" && error.details !== null
      ? /** @type {Record<string, unknown>} */ (error.details)
      : undefined;
  return new BoardApiError(status, code, message, details);
}

/** @param {unknown} error */
function toApiError(error) {
  if (error instanceof BoardApiError) return error;
  return new BoardApiError(0, "client", messageOf(error));
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {Uint8Array} bytes */
function decode(bytes) {
  return new TextDecoder().decode(bytes);
}
