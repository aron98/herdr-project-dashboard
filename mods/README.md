# Mods

Herdr app mods (gpui-kit JavaScript): `board-pulse`, `board-inbox`,
`board-view`, `board-ticket`, `board-workflow` and `board-settings`. See the
implementation plan, §2.

`board-settings` (spec §3.1, Settings view; §12.5) edits the engine's, the
nodes', the agent profiles', the permission sets' and each project's settings through
`/v1/settings` and `/v1/projects/:slug`. Its forms come from the engine's
schema (`GET /v1/settings/schema`); `settings.js` holds its rules (the
draft and its merge patch, where a value comes from, the engine's answers,
conflicts) and runs under `bun test`.

`board-view` with `props: {project, view: "schedules"}` is the schedules
view (`schedules-panel.js`), and with `view: "chat"` (or `{chat: "<id>"}`)
the project's chat (`chat-panel.js`); `board-ticket` with `{new: true, project?}` is
New ticket and with `{plan: true, project?}` New from prompt
(`plan-panel.js`); `board-settings` with `{page: "new-project"}` is New
project (`new-project-panel.js`).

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
  `startBoardClient`, `followInboxToasts`, `takeAgentRoute`,
  `nameRunSpaces`).
- `lib/board-form.js`: what the forms are drawn from (New ticket, New from
  prompt, New project, Schedules, Chat): fields with their input states, rows with
  the engine's problems, chips, buttons and the bar under a form.
- `lib/board-sync.js`: how a ticket's waiting conflicts and its Accept are
  drawn (§14.5, §14.7), in the inbox and the ticket dialog.
- `lib/board-agent.js`: "Go to agent" (§7.10): whether the app shows a
  run's terminal (found by its `board.run` label) and so focuses it
  natively, or opens a pane with `board attach <KEY>`; and the renames that
  name run terminals' spaces and tabs after their project and ticket (§7.6).
- `lib/board-toasts.js`: toasts for new inbox items (spec §3.2): which kinds,
  what they say and the command they run. Every live board mod (the pulse
  drawer, the inbox) posts them with
  `startBoardClient(client, cx, followInboxToasts(client))`; the ids already
  seen are shared between mods, so each toast goes out once.

- `lib/run-actions.js` (`board-inbox`; `board-settings` for the wording of a
  permission set's confirmation): restart, take over and cancel
  on a run (§7.8) from `packages/core/run-actions`: which actions an item
  offers, the question asked first, and what the engine's answer or refusal
  says. The ticket dialog gets the same rules in `lib/ticket-dialog.js`.
- `lib/account-views.js` (`board-pulse`, `board-inbox` and
  `board-settings`): how the account pool (§7.11) reads, from
  `packages/core/accounts/views.ts`: the pulse's Accounts row, the Accounts
  page's lines and what an `accounts_exhausted` item lists.
- `lib/view-actions.js` (`board-inbox`, `board-ticket`, `board-view` and
  `board-settings`), from `packages/core/view-actions`: the rules of the
  issue sync's views (§14: its status, the form that links, the Issue line,
  conflicts, Accept and the issue badge), and those of the forms that start
  something: a new ticket, a plan, a new project and the
  schedule editor (what each sends, how a refusal reads, and what happens
  when a schedule changed elsewhere). The web board's pages share them.
- `lib/settings-layout.js` (`board-settings`), from
  `packages/core/settings/layout.ts`: the sections of the settings in their
  order, what each says, and the search (§12.5). The settings' names and
  explanations come with the schema. The web board's pages share them.
- `lib/chat-views.js` (`board-view` and `board-inbox`): the rules of the
  project chat (§9.3) from `packages/core/chat-views`: which chat shows and
  its messages in order, what its entries and its status line say, and its
  actions with the questions some ask first. The web board's Chat page
  shares them.
- `lib/ticket-dialog.js` (only `board-ticket`): the ticket dialog's and the
  draft view's rules from `packages/core/ticket-dialog` (the form and the
  change an edit makes, the engine's problems, the dependency graph, review
  rounds and decisions, the pull request and its fix requests, runs and their
  actions, history, the draft tree and Accept), which the
  web board's Ticket and Draft pages share. `ticket.js` and `draft.js`
  re-export them next to what is about the app only (props, Esc, the Diff
  command, the live reload's filters).
- `lib/workflow-editor.js` (only `board-workflow`): the workflow editor's
  model from `packages/core/workflow` (`layoutWorkflow`, the edit
  operations, `validateWorkflow`), bundled with what it imports (zod).

Each bundle is made by `Bun.build`, with a `.d.ts` that points `tsc` at the
source. Which mod gets which bundle is `MOD_BUNDLES` in `build.ts`. The
app's script runtime has no `structuredClone`, so code bundled for a mod
must not use it.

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

## Rows of virtual lists

The app throws when a row of a virtual list (`v_virtual_list`,
`h_virtual_list`, `uniform_list`, `list`) registers a handler, and
`herdr-app check` doesn't notice, as it never draws the rows. Put the handler
on the list (`on_item_click`) or on an element around it that works out what
is under the pointer, as `board-view` does for cards and their badges.
`virtual-lists.test.ts` draws the rows with a stand-in for the app
(`fake-app.ts`) and fails on such a handler; a mod that starts to use a
lazy list needs its drawings there.

## Tests that click

`fake-engine.ts` opens a mod's view in the fake app with canned answers, so
a test can type (`typeInto`), click (`click`), wait for the view's tasks
(`LiveCx`) and read what is drawn and what was sent. `herdr-app check`
draws the same views from the sample data of their `preview()`.

## Installing

`board mods install` (spec §3.3) copies every `board-*` folder here (without
tests and TypeScript files) into the app's `mods/`, merges `keys.json` (the
suggested keys, in the app's `keys.json` format; `cmd-` becomes `ctrl-` off
macOS) into the person's, adds the pulse drawer to their layout and runs
`herdr-app check` on each mod. It copies rather than symlinks, because the
app doesn't reload a symlinked mod when its files change: after changing a
mod, run `board mods install` again and the app reloads what changed.
Install remembers a no and doesn't ask it again; `--ask-again` asks again.
`board mods uninstall` takes it all out again. Install first asks the
engine this machine uses for its contract (spec §4.6); when the mods
don't match it, it installs the mods of the engine's release instead
(`board-mods.tar.gz`, its signature and checksum verified as the
self-update verifies a release), and when those can't be had it installs
nothing, saying which side is older and to update the engine
(`board engine update`) or to install from a checkout of the engine's
version. A release's `board` has no mods of its own, so without `--from` it
always installs those of the engine's release. The mods themselves send their contract
(`BOARD_CONTRACT` in `lib/contract.js`) with every request; against an
engine of another contract the client stops calling it, reads only
`/v1/health` now and then, and the pulse's Inbox row says what to run.
From a checkout:
`bun packages/cli/main.ts mods install`.

To try it without touching your own setup, point it at a scratch app home:
`--app-home /tmp/herdr-app-test` (or `HERDR_APP_HOME`); `herdr-app check`
works there without a window, but cloning and switching layouts need one.
The record of what install did still goes to `~/.config/herdr-board`, under
that app home's path.

`dev-feed/` is the smallest mod on the client, for development: it shows the
engine's status, health and latest changes. It isn't installed by
`board mods install`. To try it, symlink it as
`~/.config/herdr-app/mods/board-dev-feed` and open it with
`herdr-app do tab.new --mod board-dev-feed --props '{"client_toml": "/path/client.toml"}'`
(`client_toml` is optional). The app doesn't reload a symlinked mod when its
files change: close and reopen the tab.

