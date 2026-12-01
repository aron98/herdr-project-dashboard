# Mods

Herdr app mods (gpui-kit JavaScript): `board-pulse`, `board-inbox`,
`board-view`, `board-ticket` and `board-workflow`. See the implementation
plan, §2.

## Shared code

Mods can't import from outside their folder at run time, so every mod folder
(one with a `mod.json`) gets a generated `lib/`:

- `lib/contract.js`: JSDoc types and constants generated from
  `packages/core` (`/** @typedef {import("./lib/contract.js").Ticket} Ticket */`).
- `lib/board-client.js`: the engine client. It reads `client.toml` and the
  token (§12.4), calls the API with `fetch`, follows the change feed by
  WebSocket with the long poll as fallback, and keeps the view's data in
  resources that reload when the feed names a change.
- `lib/board-io.js`: wires the client to the app (`createBoardClient`,
  `startBoardClient`, `followInboxToasts`).
- `lib/board-toasts.js`: toasts for new inbox items (spec §3.2): which kinds,
  what they say and the command they run. Every live board mod (the pulse
  drawer, the inbox) posts them with
  `startBoardClient(client, cx, followInboxToasts(client))`; the ids already
  seen are shared between mods, so each toast goes out once.

Edit the sources in `shared/`, never the copies, then run
`bun run build:mods`. The copies are committed; `mods/build.test.ts` fails
when they are out of date.

```js
import { createBoardClient, startBoardClient } from "./lib/board-io.js";

export default class Pulse extends View {
  init(_props, cx) {
    this.client = createBoardClient();
    this.health = this.client.resource("/v1/health");
    startBoardClient(this.client, cx); // redraws the view on changes
  }
  async close() {
    await this.client.stop();
  }
}
```

`dev-feed/` is the smallest mod on the client, for development: it shows the
engine's status, health and latest changes. It isn't installed by
`board mods install`. To try it, symlink it as
`~/.config/herdr-app/mods/board-dev-feed` and open it with
`herdr-app do tab.new --mod board-dev-feed --props '{"client_toml": "/path/client.toml"}'`
(`client_toml` is optional). The app doesn't reload a symlinked mod when its
files change: close and reopen the tab.

