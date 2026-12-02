// Copied by mods/build.ts from mods/shared/board-io.js; do not edit.
/**
 * Wires {@link BoardClient} to the Herdr app: its file reads, `fetch` and
 * WebSocket, the contract's defaults, and a view's task. Copied into each
 * mod's `lib/` by `mods/build.ts`.
 *
 * In a view:
 *
 *   init(props, cx) {
 *     this.client = createBoardClient();
 *     this.health = this.client.resource("/v1/health");
 *     startBoardClient(this.client, cx);
 *   }
 *   async close() { await this.client.stop(); }
 */
import { checking, home, notify, readTextFile, setShared, shared } from "herdr";
import { WebSocket } from "websocket";
import { BoardClient } from "./board-client.js";
import { inboxToastHook, SEEN_KEY } from "./board-toasts.js";
import { CLIENT_CONFIG_DEFAULTS } from "./contract.js";

export { BoardApiError, BoardClient, BoardConfigError } from "./board-client.js";

/** The app's side of the client. */
export const herdrIo = {
  readTextFile: (path) => readTextFile(path),
  home: () => home(),
  fetch: (url, options) => fetch(url, options),
  connectWebSocket: (url) => WebSocket.connect(url),
};

/**
 * A client for the engine named in `client.toml`.
 *
 * @param {{ configPath?: string }} [options] `configPath`: another `client.toml`.
 */
export function createBoardClient(options = {}) {
  return new BoardClient(herdrIo, { defaults: CLIENT_CONFIG_DEFAULTS, ...options });
}

/**
 * Starts following the engine in a task of the view whose `cx` this is; the
 * view redraws on every change. `onUpdate`, if given, runs before each
 * redraw, when the client's state or a resource changed. Does nothing during
 * `herdr-app check`.
 *
 * @param {BoardClient} client
 * @param {any} cx
 * @param {() => void} [onUpdate]
 */
export function startBoardClient(client, cx, onUpdate) {
  if (checking()) return;
  cx.spawn(async (cx) => {
    await client.run({
      sleep: (ms) => cx.sleep(ms),
      notify: () => {
        onUpdate?.();
        cx.notify();
      },
    });
  });
}

/**
 * Posts toasts for new inbox items (spec §3.2) from this mod. Safe in any
 * live board mod, and in several at once: each toast goes out once (the seen
 * ids are shared). Call it before {@link startBoardClient} and pass what it
 * returns as `onUpdate`:
 *
 *   startBoardClient(this.client, cx, followInboxToasts(this.client));
 *
 * It follows the whole inbox, reusing the client's `/v1/inbox` resource if
 * it has one (see `inboxToastHook`). Does nothing during `herdr-app check`.
 *
 * @param {BoardClient} client
 * @returns {() => void}
 */
export function followInboxToasts(client) {
  if (checking()) return () => {};
  return inboxToastHook(client, {
    getSeen: () => shared(SEEN_KEY),
    setSeen: (seen) => setShared(SEEN_KEY, seen),
    notify: (toast) => notify(toast),
    now: () => Date.now(),
    log: (message) => console.log(message),
  });
}
