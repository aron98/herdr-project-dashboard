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
import { checking, home, readTextFile } from "herdr";
import { WebSocket } from "websocket";
import { BoardClient } from "./board-client.js";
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
 * view redraws on every change. Does nothing during `herdr-app check`.
 */
export function startBoardClient(client, cx) {
  if (checking()) return;
  cx.spawn(async (cx) => {
    await client.run({ sleep: (ms) => cx.sleep(ms), notify: () => cx.notify() });
  });
}
