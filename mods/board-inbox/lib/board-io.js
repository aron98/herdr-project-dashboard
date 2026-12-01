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
import { newToasts, SEEN_KEY, sameIds, toastFor } from "./board-toasts.js";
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
 * Posts a toast for each new inbox item of the kinds in spec §3.2, once
 * across every mod that calls it (the seen ids are shared).
 *
 * @param {import("./board-toasts.js").InboxEntry[]} items The whole inbox, not filtered.
 * @param {boolean} first Whether this is the caller's first load: it only marks items as seen.
 */
export function postInboxToasts(items, first) {
  const before = shared(SEEN_KEY);
  const seen = Array.isArray(before) ? before.filter((id) => typeof id === "string") : [];
  const next = newToasts(items, seen, first);
  if (!sameIds(seen, next.seen)) setShared(SEEN_KEY, next.seen);
  for (const item of next.toast) notify(toastFor(item));
}
