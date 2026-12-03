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
import {
  checking,
  home,
  notify,
  panes,
  readTextFile,
  run,
  setShared,
  shared,
  spaces,
  terminals,
} from "herdr";
import { WebSocket } from "websocket";
import { projectNames } from "./board-agent.js";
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

/**
 * Takes a "Go to agent" route (`goToAgent` in `board-agent.js`, §7.10): runs
 * its command, and after attaching through the engine posts a toast that
 * suggests `board nodes connect`. Returns why nothing could be done, or null.
 *
 * @param {import("./board-agent.js").AgentRoute} route
 * @returns {string | null}
 */
export function takeAgentRoute(route) {
  if (route.kind === "none") return route.reason;
  run(route.command.name, route.command.args);
  if (route.kind === "attach") {
    notify({ title: "Attached through the board engine", body: route.hint, level: "info" });
  }
  return null;
}

/**
 * Names the spaces and tabs run terminals appear in after their project and
 * ticket (§7.6, `spaceRenames` in `board-agent.js`). Call it from `render`,
 * which runs again whenever the app's spaces or terminals change; each
 * rename goes out once per `namer`. Waits for the projects (`GET
 * /v1/projects`) so a space gets the project's name, not its slug. Does
 * nothing during `herdr-app check`.
 *
 * @param {import("./board-agent.js").SpaceNamer} namer
 * @param {unknown} projects The answer of `GET /v1/projects`, or undefined while loading.
 */
export function nameRunSpaces(namer, projects) {
  if (projects === undefined || checking()) return;
  const app = { terminals: terminals(), panes: panes(), spaces: spaces() };
  for (const command of namer.next(app, projectNames(projects))) {
    run(command.name, command.args);
  }
}
