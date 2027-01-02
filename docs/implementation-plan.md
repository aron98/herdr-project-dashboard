# Herdr Project Dashboard: Implementation plan

| | |
|---|---|
| Status | Draft for review |
| Date | 2026-11-30 |
| Specification | [spec.md](spec.md) |

The plan delivers the at-a-glance views early (read-only), then adds
automation step by step. Every milestone ends with something usable.

---

## 1. Technology

| Area | Choice | Why |
|---|---|---|
| Engine and CLI | TypeScript on **Bun** | Runs TypeScript directly; `bun build --compile` gives one binary to copy to the engine host; built-in HTTP server and test runner |
| HTTP | `Bun.serve` with a small router | No framework needed for about 30 endpoints |
| Validation | `zod` | One schema per type, used for files, API bodies and the reviewer's JSON |
| Files | `yaml` (front matter), `smol-toml` (config) | Small, well-maintained |
| Scheduling | `croner` | Cron expressions with time zones |
| Lint and format | Biome | One fast tool |
| Tests | `bun test` | Built in |
| Mods | gpui-kit JavaScript for the Herdr app | Required by the app |
| Web board | TypeScript with **Preact**, bundled by `bun build`, embedded in the engine binary; **xterm.js** for the agent terminal | Small, no build server; one binary to deploy |
| Web tests | **Playwright** (Chromium, WebKit, Firefox; desktop and phone viewports) | Runs headless in CI |
| omac skill | `board-bridge`: a `SKILL.md`, an `omac.yaml` and a sidecar in TypeScript compiled with Bun | omac's skill contract |
| Shared types | `packages/core` exports types; a build step generates a JSDoc `contract.js` that is copied into each mod | Mods can't import from outside their folder at run time |

Third-party dependencies stay minimal; every new one is noted in the pull
request that adds it.

## 2. Repository layout

```
herdr-project-dashboard/
├── docs/                     spec, plan, decisions, spike notes
├── packages/
│   ├── core/                 pure domain logic, no I/O
│   │   ├── model/            types and zod schemas
│   │   ├── files/            ticket and schedule files: parse, serialise, checklist
│   │   ├── workflow/         loading, validation, guards, transitions
│   │   ├── graph/            dependencies: cycles, order, unblock counts
│   │   ├── metrics/          pulse rows, progress
│   │   ├── inbox/            deriving and ranking inbox items
│   │   ├── chat-views/       the project chat's rules, for the web board and the board mod
│   │   └── ticket-dialog/    the ticket dialog's and draft view's rules, for the ticket mod and web board
│   ├── engine/               I/O around the core
│   │   ├── store/            data folder, atomic writes, git auto-commit, file watching
│   │   ├── api/              HTTP routes, auth, change feed
│   │   ├── runtime/          node runtime interface + herdr-core implementation
│   │   ├── nodes/            topology, reachability, `board nodes connect`
│   │   ├── attach/           terminal streams over WebSocket
│   │   ├── dispatch/         eligibility, capacity, machines, checkouts, runs
│   │   ├── review/           review runs and policy
│   │   ├── schedule/         recurring, deferred, due
│   │   ├── forge/            forges (§8.6): the interface, `github/` (the App, its tokens and pushes), `bitbucket/` (calls made on a node)
│   │   ├── update/           self-update (§4.6): release signatures, pinned keys, `verify-release`
│   │   └── sandbox/          none, omac
│   ├── cli/                  the `board` command
│   └── web/                  the web board (Preact), built into the engine binary
├── mods/
│   ├── board-pulse/
│   ├── board-inbox/
│   ├── board-view/
│   ├── board-ticket/
│   ├── board-workflow/
│   ├── board-settings/
│   ├── shared/               engine client, copied with contract.js into each mod's lib/
│   └── build.ts              generates contract.js and the lib/ folders
├── omac/
│   └── board-bridge/         omac skill and sidecar for sandboxed agents
├── prompts/                  built-in prompt templates
├── test/
│   ├── fixtures/             sample data folders
│   ├── fake-runtime/         a fake node runtime (and `hc` binary) for integration tests
│   ├── fake-program.ts       fake programs for tests that run real scripts
│   ├── fake-github/          a fake of GitHub's API for the board's GitHub App
│   ├── fake-bitbucket/       a fake of Bitbucket Data Center's API, called by a real `curl`
│   └── fake-release/         a fake release server for the self-update
└── .github/
    ├── workflows/ci.yml
    └── rulesets/             branch and tag rules as JSON
```

Mod folders are prefixed with `board-` so they don't clash with Herdr's own
or personal mods (the app's manual uses `board` as an example name).

## 3. Milestones

```mermaid
flowchart LR
    M0["M0<br/>Foundations<br/>+ spikes"] --> M1["M1<br/>Core domain"]
    M1 --> M2["M2<br/>Engine: read/write,<br/>API, CLI"]
    M2 --> M3["M3<br/>Pulse + inbox<br/>mods"]
    M2 --> M4["M4<br/>Board + ticket<br/>mods"]
    M2 --> M5["M5<br/>Dispatch"]
    M5 --> M6["M6<br/>Review loop"]
    M3 --> M6
    M4 --> M6
    M2 --> M7["M7<br/>Scheduling"]
    M5 --> M8["M8<br/>Ticket creation<br/>by agents"]
    M4 --> M9["M9<br/>Workflow editor"]
    M6 --> M10["M10<br/>Remote<br/>control node"]
    M10 --> M11["M11<br/>Web board"]
    M5 --> M12["M12<br/>omac sandbox"]
    M5 --> M17["M17<br/>Account pool<br/>+ model routing"]
    M12 --> M17
    M12 --> M16["M16<br/>Permission sets<br/>+ elevation"]
    M17 --> M16
    M14 --> M16
    M10 --> M13["M13<br/>Self-update"]
    M4 --> M14["M14<br/>Everything<br/>from the views"]
    M11 --> M14
    M6 --> M15["M15<br/>GitHub<br/>issue sync"]
    M14 --> M15
    M8 --> M18["M18<br/>Project chat"]
    M11 --> M18
    M17 --> M18
    M16 --> M18

    classDef glance fill:#d8ecff,stroke:#2b6cb0,color:#1a365d
    classDef auto fill:#e6f4ea,stroke:#2f855a,color:#1c4532
    classDef ops fill:#fdf0e1,stroke:#c05621,color:#652b19
    class M3,M4,M9,M11,M14 glance
    class M5,M6,M8,M12,M15,M16,M17,M18 auto
    class M10,M13 ops
```

Blue: what you see. Green: agent automation. Orange: where the engine runs
and how it is kept running. M3 is the first milestone that
gives a daily-usable at-a-glance view. Every milestone is part of the scope;
the numbers are identifiers, and the arrows give the order that matters.

Each milestone is delivered as a sequence of small pull requests and ends
with a tag (§6).

---

### M0: Foundations and spikes

**Goal:** a working toolchain and answers to the open technical questions
before they shape the code.

Tasks:
- Bun workspace, TypeScript strict mode, Biome, `bun test`.
- CI (`.github/workflows/ci.yml`): install, lint, type check, test. Once it is
  green on `main`, add it as a required status check to the `main` ruleset.
- `docs/decisions.md` kept up to date; spike notes in `docs/spikes/`.

Spikes (each ends with a short note and a yes/no). **Done on 2026-11-30**;
results in [`docs/spikes/`](spikes/README.md).

| Spike | Question | Answers |
|---|---|---|
| S1 | Can a mod `fetch` a local HTTP server, long-poll it, and does streaming (SSE) work? | Q4 |
| S2 | Does `hc run --label herdr.space=… --label herdr.tab=…` with unknown ids create a space and tab in the app, also when the terminal runs on a worker the app reaches over SSH (`ProxyJump`)? | Q3 |
| S3 | What does `hc events` emit (shape, agent status, reconnection), and how does `hc ls --json --all` look across machines? | §7.8 |
| S4 | Can omac-herdr start an agent non-interactively with a working directory, model and task, and can the sandboxed agent reach the engine through an omac skill? | Q2 |
| S5 | Floating drawer with `peek` plus `setBadge`: does a minimal pulse feel right? | §3.1 |
| S6 | Can a laptop's herdr-core reach a worker through the control node's herdr-core (relay, multi-hop), without SSH access to the worker? And does the framed `attach` stream of `hc connect` work through the control node for `board attach`? | Q6, §7.10 |

**Done when:** CI is green and required; all six spike notes are merged.

---

### M1: Core domain

**Goal:** all rules as pure, tested functions.

- Model and zod schemas: Ticket, Project, Workflow, Run, Review, Schedule,
  Draft.
- Front-matter parse and serialise, keeping unknown fields and the body
  unchanged.
- Workflow: built-in default, loading, the section-replace override rule,
  validation (§6.4), transition checks with actors and guards, with reasons
  for rejections.
- Dependency graph: cycle detection, unblock counts, dispatch order (§7.2).
- Pulse rows and progress (§3.1), inbox derivation and ranking (§11).

**Done when:** at least 90 % line coverage in `packages/core`; property tests
for serialise(parse(x)) = x and for the dependency order.

---

### M2: Engine (read/write), API and CLI

**Goal:** tickets can be managed from the command line; the API serves
everything the views need.

- Store: data folder layout (§5.1), lock, atomic writes, ticket key counter,
  batched git auto-commit, watching for manual edits.
- API: auth (human token), all read endpoints, ticket create, update and
  transition (the human actor; agent and system actors come with M5 and M6),
  change feed (long poll and WebSocket, §13.1), `/v1/health`.
- CLI: `init`, `engine start | status`, `project add`, `ticket new | show |
  list | edit | move`, `inbox`, `workflow show | validate`.
- Start-up as a kept herdr-core terminal: `board engine start` runs
  `hc run --keep --bg --name board-engine …`.

**Done when:** a test project can be created and its tickets moved through the
default workflow with the CLI; editing a ticket file by hand is picked up and
committed; API p95 under 50 ms with a 5,000-ticket fixture.

---

### M3: Pulse and inbox mods

**Goal:** the at-a-glance views, read-only.

- `board-pulse`: floating drawer (edge, `peek`), one row per project, Dock
  badge, colours from the theme, click opens the project or the inbox.
- `board-inbox`: ranked list; opening an item shows a read-only ticket view;
  "Go to agent" for blocked runs.
- Toasts for new inbox items (§3.2).
- `board mods install`: copies the mod folders into
  `~/.config/herdr-app/mods/` (copies, not symlinks: the app doesn't reload a
  symlinked mod; D57), merges suggested keys and palette entries (asking
  before replacing keys), adds the pulse drawer to a personal layout, and
  runs `herdr-app check` on each mod; `board mods uninstall` takes out
  exactly what it added.

**Done when:** `herdr-app check` passes for both mods; changing a ticket with
the CLI updates pulse and inbox within 2 s; the drawer looks right in light
and dark themes (checked with `herdr-app shot`).

---

### M4: Board and ticket mods

**Goal:** the board is usable for planning and manual work.

- `board-view` (opened as a tab with `props: {project}`): columns from the
  effective workflow, swimlanes per parent, dependency order inside cells,
  dimmed blocked cards, collapsible lanes, filter, project switcher.
- Drag and drop with allowed targets from
  `GET /v1/tickets/:key/transitions`; a rejected move springs back with a
  toast.
- `board-ticket` dialog: Details (editable), Dependencies, History; Review and
  Runs tabs show placeholders until M5 and M6. It also opens as a tab
  (`props: {ticket, tab}`), which is how toasts open it (§3.2, D54).
- Virtual lists for large columns.

**Done when:** a 300-ticket project scrolls smoothly; every card move is
validated by the engine; editing in the dialog round-trips to the file.

---

### M5: Agent dispatch

**Goal:** agents pick up refined tickets by themselves.

```mermaid
sequenceDiagram
    participant P as Person
    participant E as Engine
    participant H as hc
    participant A as Agent
    P->>E: move DASH-42 to Refined (board)
    E->>E: ready? deps done, capacity, machine
    E->>H: prepare clone + worktree (hc exec --on)
    E->>H: hc run --on machine (labels, run token)
    H-->>E: terminal address
    A->>E: board submit DASH-42
    E->>E: in_progress → agent_review
```

- Nodes and roles (§4.3), the node runtime interface with its herdr-core
  implementation (§4.4), reachability checks, `GET /v1/nodes`.
- Agent profiles, prompt templates, task delivery (`argv`, `send`).
- Node choice (§7.3), with node capabilities and the project's, ticket's
  and profiles' requirements; capacity (§7.4), checkout preparation (§7.5).
- Runs: start, labels, run tokens, tracking via `hc events`, stop grace,
  reconciliation, restart and cancel.
- `board submit`; actor `agent` for transitions.
- Sandbox `none`. Sandbox `omac` is milestone M12; until it was done, omac
  profiles are rejected at validation (§7.9).
- Reaching an agent (§7.10): `board nodes connect` for the native path;
  the attach WebSocket and `board attach` for the fallback; "Go to agent"
  in the mods picks the path.
- Board and ticket mods: `●` and `⛔` from runs; Runs tab.

Integration tests use `test/fake-runtime`, which records calls and simulates
nodes, terminals and agent status events.

**Done when:** with the fake hc, a ticket goes from Refined to Agent review
end to end; with real hc, an agent on the control node and one on a worker
node each complete a small ticket; from the laptop, "Go to agent" reaches the
worker's agent natively after `board nodes connect`, and through
`board attach` without it; killing the engine during a run and starting it
again recovers the run.

---

### M6: Review loop

**Goal:** adversarial review and the human review policy.

```mermaid
flowchart TD
    S[Agent submits] --> R[Review run<br/>separate worktree]
    R --> V{Verdict}
    V -- reject, rounds left --> W[Rework run<br/>with findings] --> S
    V -- reject, no rounds left --> H[Human review<br/>review_exhausted]
    V -- pass --> K{Risk low and<br/>policy = risk?}
    K -- yes --> M[Merging<br/>auto-merge on]
    K -- no --> H
    H -- approve --> M
    H -- request changes --> W
    M -- merged --> D[Done]
    M -- failing checks or conflict --> W
    M -- closed unmerged --> H
```

- Review run in a separate worktree; `board review submit`; schema
  validation; `pass` with blockers becomes `reject`.
- Rounds and `max_review_rounds`.
- Human review policy (`risk`, `always`, `never`).
- Integration modes `pr` (the default, Q1), `merge` and `none` (spec §8.5):
  worktrees from `origin/<base_branch>`; under `pr`, a draft pull request
  at the first submission, reviews and decisions posted on it, ready in
  human review, auto-merge on approval, `done` once merged (the `merging`
  state), the forge polled, fix runs from failing checks and conflicts.
- The board's GitHub App: its key on the control node, installation
  tokens, a push token for the worker's `git push` only (spec §8.6).
- The pull request on cards, the ticket dialog and the web Ticket page.
- Forge operations on a node and a Bitbucket Data Center adapter (spec §8.6), after
  node capabilities (M5.12).
- Ticket dialog Review tab: findings, criteria, diff (opens Herdr's Changes
  panel on the worktree, or a diff view), Approve / Request changes / Cancel.
- Inbox kinds `human_review`, `review_exhausted`, `auto_done`,
  `integration_failed`, `pr_closed`, `pr_blocked`, `pr_failed`, `pr_merged`.

**Done when:** a seeded faulty change is rejected and fixed in a second round;
a low-risk change closes by itself under policy `risk`; approving merges as
configured; on a real GitHub repository, a ticket's pull request goes from
draft to merged with the reviews on it and the ticket reaches `done` only
once it merged; a failing required check and a pull request closed by hand
are followed.

---

### M7: Scheduling

- Recurring schedules with cron and time zones, `skip_if_open`, at most one
  catch-up run after downtime.
- `not_before` guard and `⏲` badge; `due` warnings and `⏰` badge.
- Pulse shows the next scheduled run; inbox kinds `due`, `schedule_skipped`.
- CLI `board schedule …`.

**Done when:** tests with a fake clock cover each rule; a weekly schedule runs
end to end with a real agent.

---

### M8: Ticket creation by agents

- Planning runs and drafts (§9.1); the draft view in the ticket mod with a
  checkbox tree; accept and discard.
- Discovered tickets to triage, duplicate check, per-run limit (§9.2).
- Inbox kinds `draft` and `triage`.

**Done when:** a prompt produces an accepted epic with stories and tasks and
correct dependencies; an agent's discovery lands in triage and a duplicate
becomes a comment.

---

### M9: Workflow editor

**Goal:** workflows are edited visually (spec §3.1, Workflow editor).

- `board-workflow` mod as a tab: canvas with state boxes and transition
  arrows, automatic first layout by category, positions saved in `[layout]`.
- Editing: add, rename, delete states (with a target for tickets in a deleted
  state); draw transitions by dragging; side panel for categories, board
  order, flags, effects, actors and guards.
- Live validation (§6.4) with problems listed and marked; saving through
  `PUT /v1/projects/:slug/workflow`.
- Read-only view of the default workflow with **Customise for this project**.
- The core's graph layout and validation are shared with the web board's
  read-only workflow page (M11).

**Done when:** a custom workflow made in the editor validates, saves, and
drives the board and dispatcher; deleting a state with tickets moves them as
chosen; invalid edits can't be saved.

---

### M10: Remote control node

**Goal:** the engine runs on an always-on node (spec §4.5).

- Compiled engine and `board` binaries (`bun build --compile`) for Linux
  x64, Linux arm64 and macOS arm64, attached to releases.
- Ready workers (§4.3): `board nodes setup --on <worker>` puts `board` there;
  the node check holds runs back from a worker without `board` or a git
  identity (or `[nodes.<name>] git_author`).
- `board engine install --on <node>`: copy the binary, check herdr-core and
  lingering, create the config, start the engine as a kept terminal, add the
  startup entry (systemd user unit or launchd agent), write the client config.
- `board engine move --to <node>`: move a running single-node setup.
- Guided setup (spec §4.7): `board setup`, `board nodes add` (worker fixes,
  tunnels with restricted keys, the control node's side) and `board doctor`.
- Bind rules and encryption (§13.1): private addresses only, HTTPS with
  `tls_cert`/`tls_key`, plain HTTP only on loopback and Tailscale addresses.
- `tailscale serve` in front of the web board (§4.7, §13.2): `web_url`,
  `board setup --tailscale-serve` and its check in `board doctor`.
- Mods and CLI read `client.toml`; a clear error in the pulse when the engine
  is unreachable.

**Done when:** a single-node setup is moved to another node with
`board engine move`; with the laptop closed, a scheduled ticket runs on a
worker, is reviewed, and waits for approval; after rebooting the control node
the engine comes back and reconciles its runs.

---

### M11: Web board

**Goal:** the same views in a browser, including on a phone (spec §3.4).

- Static build embedded in the engine, served at `/`; Content-Security-Policy.
- Sign-in with the human token, session cookie, origin checks, sign-out,
  `board token rotate` (§13.2).
- Pages: Home (pulse and inbox), Board (drag on desktop, **Move to…** on
  phones, one column at a time below 640 px), Ticket (all tabs, review
  decisions), Draft, Agent (xterm.js over the attach WebSocket, key bar on
  phones), Workflow (read-only graph), Settings.
- Live updates from `/v1/events/ws` with reconnect; in-page notifications and
  browser notifications over HTTPS; tab title count.
- Light and dark from the system; web app manifest.
- Playwright tests for every page in desktop and phone viewports, in CI.

**Done when:** from a phone on the private network, the person signs in, sees
the pulse and inbox, approves a review, moves a card, and answers a blocked
agent in the Agent page; the page weight stays under 300 kB compressed
without the terminal view.

---

### M12: omac sandbox

**Goal:** agents can run in an omac sandbox (spec §7.9).

- omac-herdr: contribute `--model` and `--effort` options to
  `omac-herdr start` (in the omac-herdr repository, version 0.5.0), so the
  engine can choose each run's model and reasoning effort.
- `board-bridge` omac skill in `omac/board-bridge/`: `SKILL.md`, `omac.yaml`,
  the in-sandbox `board` commands, and the sidecar that forwards the five
  allowed operations with the run token.
- Engine: start omac runs through `omac-herdr start`, `task = "send"` for omac
  profiles, one-time bridge codes and `POST /v1/runs/:id/bridge`.
- Profiles: the `model` and `effort` keys (spec §12.1, D87), checked by
  omac-herdr's rules whatever the sandbox; passed to omac-herdr as `--model`
  and `--effort`, or, with `sandbox = "none"`, to Claude Code as its own
  flags.
- Validation and `board doctor`: omac-herdr version, `board-bridge` installed
  on the run's node; `board doctor` runs them through `POST /v1/nodes/check`
  (D111).

**Done when:** a ticket is implemented and reviewed by agents running in omac
sandboxes, with the model chosen per profile; the sandbox never contains the
run token; a sandboxed agent can't call any engine operation other than the
five allowed ones.

---

### M13: Self-update

**Goal:** an engine left running on a node keeps itself up to date, safely
(spec §4.6).

- Signed releases: the release workflow signs `SHA256SUMS` with minisign
  and attaches `SHA256SUMS.minisig` and `board-mods.tar.gz`; the public key
  is committed and compiled into the engine and `board`; a verification
  module in `packages/engine` and `bun run verify-release` for people who
  download by hand; key rotation documented (§6).
- Update check, download and verification: `[update] channel` and
  `interval`, the check from the latest release's signed `SHA256SUMS` (the
  names the engine uses required, unknown ones ignored), the platform's
  binary verified in a temporary file; `channel = "off"` raises
  `update_available`; refusals, a frozen source (`stale_release`) and
  failed checks raise `update_failed` on an engine that can switch; `board engine update [--check]`, `GET` and `POST
  /v1/engine/update` and `POST /v1/engine/update/check`;
  `board engine install --update`.
- Swap, restart and rollback: the quiet moment, `board-engine.previous`,
  the start script run in its own terminal with `--update`, the health check
  within 3 minutes, no writes during the probation after a migration, the
  automatic switch back and the failed mark,
  `~/.local/state/herdr-board/update.json`; `board` and the `board-bridge`
  sidecar retry `updating`; `board engine status` shows it.
- Version contract: `contract` and `min_contract` in `/v1/health`, the
  `Board-Contract` header (sent by the `board-bridge` sidecar too) checked
  after the token, and `contract_mismatch`; the CLI, the mods (pulse note,
  `board mods install` from the release) and the web board (reload) react;
  workers whose `board` speaks another contract are not ready, and ones
  whose `board-bridge` does are not ready for `omac` runs; a switch waits
  (`blocked`, `contract_blocked`) while the new contract range would leave
  out a ready or busy worker's `board` or `board-bridge`, or a running
  `omac` run's bridge (D109).
- Data folder migrations: `data-format`, ordered steps each after a commit,
  a failed step put back, a newer data folder refused, the data folder
  restored on a rollback across a migration.
- Inbox items `update_available`, `update_failed` and `update_done`, and the
  pulse note.
- The M13 section of `docs/e2e.md`, run on the Linux engine node.

**Done when:** an engine installed with `board engine install` on a remote
node, on the `stable` channel, picks up a newly tagged release by itself: it
verifies the release's signature, replaces its binary, restarts without
ending any agent run, migrates the data folder if the release needs it, and
rolls back by itself when the new binary fails its health check. A release
whose contract range leaves out a worker's `board` or `board-bridge` waits,
names the worker, and installs once it is updated. An engine
with the channel `off` never updates by itself. A CLI or mod older than the
engine's contract says so and how to update.

---

### M14: Everything from the views

**Goal:** everything a person can do with the CLI, and every setting in the
config files, can also be done in the web board and the Herdr mods (spec
§3.1, §3.4, §12.5, §13.4).

- Spec: the settings that can be edited and those that stay in files, what
  a change needs, conflicts, elevated settings, and the list of actions per
  CLI command (M14.1).
- Engine: `GET` and `PATCH /v1/settings`, `GET /v1/settings/schema`,
  `PATCH /v1/projects/:slug` with `version`, `confirm` and `dry_run`;
  writes that keep the file's comments and order; the copy of `config.toml`
  committed to the data folder's history; watching `config.toml` and
  applying changes without a restart where §12.5 says so; node checks after
  a node's change; the omac checks of `board doctor` among a node's
  warnings (spec §7.9); `restart_pending`, for
  hand edits of the settings that stay in files too, and `check_pending`,
  with a `nodes` change on the feed when a check starts and ends; refusing
  to remove a node a project's `clone` names (M14.2).
- Web board: Settings, Project settings and New project pages; Schedules
  page; New ticket and New from prompt on the board (M14.3, M14.5).
- Mods: the `board-settings` mod; the schedules view; New ticket, New from
  prompt and New project (M14.4, M14.5).
- A parity test that lists every `board` command and fails when one has
  neither a counterpart in both views nor a place on §13.4's list of
  exceptions (M14.5).

**Done when:** every `board` command that acts on the board has a
counterpart in both the web board and the mods, checked by the parity test;
the engine, node and project settings and the agent profiles can be read and
edited from both, with the engine's validation, the files' precedence, a
conflict when a file changed underneath, confirmation of elevated settings,
and each change committed to the data folder's history.

---

### M15: GitHub issue sync

**Goal:** a project on GitHub can be linked to its repository's issues, so
its tickets are mirrored there and, two-way, changes on GitHub come back,
while the tickets stay local and the engine their owner (spec §14, D116).

- Spec: linking, direction, the mapping, comments, changes and conflicts,
  mechanics, security and the room for other trackers (spec §14), the
  milestone, the e2e section and the decision that reverses D6 (M15.1).
- Engine: the issue adapter for GitHub through the board's App (Issues
  permission); `[sync]` and its validation; linking with a dry run, the
  first import (`--import`, `--into`), which changes nothing on GitHub but
  the hidden line (values it doesn't take left on GitHub, untyped parents
  typed from their sub-issues, relationships the board can't hold left
  alone and listed), and the first export; the hidden
  marker, trusted only in a body the App or `people` wrote, and duplicates
  refused; `external` on tickets; the base in `runtime/sync/<slug>.json`;
  `board sync link`, `unlink` and `status`, and the `sync` endpoints
  (M15.2).
- Engine: the poll (issues and comments since the cursor, conditional
  requests, the GraphQL details of changed issues, and the project's items
  under `status = "project"`); writing the board's
  changes within 10 s; the field-by-field merge with the body merged by
  lines and labels as sets; `people`, for project-field changes too (their
  actors read from the timeline or the field value); states through the
  workflow; new issues' labels and type only as `people` set them; run
  entries marked `board-run` and the base's record of who wrote each
  `## Comments` entry;
  conflicts, refused changes, new issues into triage, discovered tickets
  held in triage, deleted tickets and lost issues; the rate budget shared
  with the pull requests and the secondary limits; `Closes #<n>` in the
  pull request; the inbox kinds `sync_conflict`, `sync_refused`,
  `sync_failed` and `sync_unlinked`; `board sync now` and `resolve`
  (M15.3).
- Views: the Issue sync section of the project's settings in the web board
  and the settings view (link with a dry run, status, Sync now, Unlink),
  the issue badge on cards, the ticket's Issue line with Keep board's and
  Take GitHub's, the `sync_conflict` item's actions, Accept on a ticket
  that waits for the person to accept an outsider's text (spec §14.7), and
  the parity test's rows for `board sync` and `board ticket accept`
  (M15.4).
- End to end on a real scratch repository (M15.5).

**Done when:** (a) a project linked to a GitHub repository with existing
issues imports them into triage and exports its tickets as issues, with
types, labels, priority, risk, state, sub-issues and dependencies as spec
§14.3 maps them; (b) changes on either side, comments included, arrive on
the other within a poll, and an agent's moves of its ticket show on the
issue; (c) a field changed on both sides waits as a conflict the person
settles from the views, and a change by an account not in `people` is put
back; (d) a ticket an agent discovers isn't an issue until the person
accepts it; (e) unlinking leaves every ticket and issue in place, and
linking again finds them.

---

### M16: Permission sets and elevation

**Goal:** agents run with as little as they need. Profiles say who runs,
named permission sets say what a run may do, and anything beyond what a
project pre-approves needs the person's sign-off, for one run (spec §7.12).
It builds on M17 (hand-offs, an account's `env` and the run's `account` and
`tier`, spec §7.11) and M14 (the settings views, the elevated-settings
confirmation of spec §12.5 and the parity table), so it starts after both.

- Spec: permission sets, the `default` and `readonly` sets, requests,
  pre-approval, sign-off, enforcement through omac and `sandbox = "none"`
  (spec §7.12, with §5.2, §5.3, §7.1, §7.3, §7.9, §9, §11, §12, §13, §15),
  the milestone and its decisions; an M16 section in `docs/e2e.md` (M16.1).
- Core and engine: `[permissions.*]` in the global config and a project's
  `[permissions] approved`, validated (unknown names, `git_push` on
  `default`, sets a project that runs unsandboxed (any profile that runs
  its code, review and planning included, without a sandbox) can't
  pre-approve, with a warning naming the profile, `git_push` sets for a project with an HTTPS `repo`,
  `read` and `write` entries that open a clone, its git folder, the board's
  folders, the home folder, `~/.ssh`, `~/.config`, `~/.local/bin` or shell
  startup files); the ticket's `permissions` field; a set's `requires`
  in placement; eligibility; the granted sets recorded on each run, with
  `enforced`; `GET /v1/permissions` and `board permissions`; the elevated
  settings of §12.5 (M16.2).
- Engine and views: the `elevation` inbox item, approve and refuse
  (`POST /v1/tickets/:key/permissions/approve` and `refuse`, `board
  permissions approve | refuse`), grants kept in `runtime/grants.json` until
  their run starts, cancelled only by an added request (removing a set keeps
  the grant for the rest); `board permissions request` through
  `board-bridge` (its sixth operation; discovered tickets' and drafts' sets
  are asked for in M16.2, D130),
  which ends the run and continues it after approval with `{{elevation}}`,
  added with `{{permissions}}` to the template placeholders and the
  built-in templates;
  the inbox, ticket dialog, Runs tab, settings and the draft view (the sets
  a proposed ticket asks for, which the person may drop) in the mods and the
  web board; the parity test's rows (M16.3).
- Enforcement: the run's omac sandbox profile written from its granted sets
  and passed with `omac-herdr start --sandbox-profile` (contributed to
  omac-herdr, spec Q8), opening only `objects/`, the ticket branch's ref,
  lock file and reflog and the run's own `worktrees/<id>/` of the clone's
  git folder; before every git command the engine runs on a clone, a check
  of its whole config (and what it includes) that refuses with an `error`
  item on includes, drivers, filters, textconvs and other keys that run a
  program and that the engine can't override on its command line (not
  `core.hooksPath`, pager, editor, askpass or SSH command, which it
  overrides), and of the worktree's `.git` file, `commondir`, `gitdir` and
  `objects/info/`; git run with hooks off and `GIT_CONFIG_NOSYSTEM`, and
  the git folder given explicitly; if omac can't allow create-only in
  `objects/`, a hash check of the base tree before it is used;
  `git_push` over SSH only, approvals of it for an HTTPS `repo` refused
  (`needs_ssh_remote`); review and planning runs read-only, writing their
  JSON to the run's scratch folder outside the worktree (`$TMPDIR`), with
  `{{board.submit}}` and the built-in `review` and `plan` templates changed
  to match (a review runs tests in a copy of the worktree in `$TMPDIR`);
  the omac-herdr version and each set's skills in validation and the node
  check; elevations refused when any profile that runs the project's code
  (review and planning included) has `sandbox = "none"`, also a restart,
  hand-off or approved run whose project became unsandboxed after the
  grant, and the project marked "runs unsandboxed" in the views; a
  project that shares a node with another project that runs unsandboxed
  warned about in validation and marked in its settings, the ticket's
  Details and the `elevation` item, naming the node, the project and the
  profile, without refusing anything; `gc.auto=0` in a run's environment
  (M16.4).
- End-to-end on real sandboxed agents (M16.5).

**Done when:** (a) a ticket dispatches with its project's default (mostly
read-only) set, and one asking only for pre-approved sets dispatches the
same way; (b) a ticket that asks for more, including one an agent created
or asked for during its run, waits for the person's sign-off in the inbox
before it runs, and the approval is recorded on that run only; (c) the
granted set is enforced through the omac sandbox, and an elevation for an
unsandboxed profile is refused; (d) review runs are always read-only.

---

### M17: Account pool and model routing

**Goal:** the engine owns a pool of accounts and models, picks one for each
run by the ticket's tier and the run's kind, and hands a run off to the next
account when a usage limit is reached (spec §7.11).

- Spec: accounts, tiers, routing, usage limits, hand-off and the review
  family policy (spec §7.11, §8.1, §12.1), the milestone and its decision.
- Core: the account, pool and tier config and their validation; the ticket's
  tier; a pure router (kind, tier, profile, marks and review family in; an
  account, model and effort out, or the earliest reset).
- Engine: runs started with the chosen account's credential reference (its
  `env`, which omac follows for the harness's config home) and model; the
  run's `account`, `model`, `effort` and `tier`.
- Engine: limit detection from the run's terminal, marks in
  `runtime/accounts.json`, the hand-off in the same worktree with the
  `{{handoff}}` note, waiting when every account is out, the
  `accounts_exhausted` inbox item, `GET /v1/accounts`,
  `POST /v1/accounts/:name/clear` and `board accounts`; the node check's
  warning for an account `env` value that is a path missing on a worker
  (M17.3).
- Views: each run's account, model and tier and a waiting hand-off in the
  Runs tab, with Cancel run on a review run whose hand-off waits; the
  pulse's Accounts row with marked accounts and their reset
  times; the `accounts_exhausted` item's list; the Accounts page of the
  settings view and the web board's Settings page (marks with Clear, and
  the accounts, `[pool]` and `[tiers.*]` edited as other settings); the
  parity test's row for `board accounts`.

**Done when:** (a) runs use the first available account in the configured
order, with the tier's model for its provider; (b) a run that hits a usage
limit is restarted in the same worktree on the next account with a hand-off
note, and the account is avoided until its reset; (c) with
`model_family = "different"`, reviews run on another model family; (d) the
views show which account each run used and when marked accounts reset.

---

### M18: Project chat

**Goal:** the person opens a chat in a project, from the web board, the
mods or a terminal, asks about its tickets, states, runs and reviews, and
gets answers from the engine's current data; asking for work gives a draft
of tickets the person accepts or edits, as planning does (spec §9.3).
It builds on M8 (drafts and planning runs), M11 (the web board's Chat
page), M17 and M16, so it starts after all four. M17 gives it the router
that sends a chat run to the tier `standard`, usage-limit detection and the
hand-off a chat goes on through, and the `accounts_exhausted` item that
lists a waiting chat and refuses to open one; through M17 it also has M12's
`board-bridge`, which M18.2 extends with the chat's routes. M16 gives it
the `readonly` set and the run's `$TMPDIR` that a chat run gets, the
"runs unsandboxed" check the `chat` profile joins, and the refusal of
`board permissions request` that a chat run shares with planning runs.

- Spec: what a chat is and knows, what it may do (read, propose drafts,
  reply; no moves or edits, not even as proposals), the transport, history,
  limits, security and its fit with M16 and M17 (spec §9.3, §3.1, §3.4,
  §7.8, §7.9, §7.12, §12.1, §13, §15), the milestone and its decisions
  (M18.1).
- Core: the chat and message model and their schemas; the run kind `chat`;
  the chat token's scope; the `chat` profile and `[chat]` settings and their
  validation.
- Engine: chat runs placed and started as planning runs, with a
  `chat-<run id>` worktree and `.board/chat.md`; messages kept in
  `runtime/chats/`, delivered with `send` when the agent rests, `queued`
  meanwhile; `board chat reply`; the engine's notes; one open chat per
  project, capacity, the idle timeout, End, Reopen, Delete and `keep`;
  drafts from a chat with their limit and the agent's `title` (their
  `prompt` and file name never taken from the chat's text); hand-off on a
  usage limit; the chat run's `readonly` set and `$TMPDIR`, the `chat`
  profile in the "runs unsandboxed" check, and `board permissions
  request` refused to it; the chat
  endpoints and the `chat` change; run actions refused on a chat run (409
  `chat_run`); an inbox item about a chat run naming its `chat`; the chat run's states (a resting chat
  stays `working`, no stop grace, a draft doesn't submit it) and the
  chat's `agent`; the `builtin:chat` template, with each message typed in
  as `Message <seq> from the person:`; `board chat`, `list`, `end`,
  `rename`, `delete` and `reply`; the read commands the template names that the CLI
  lacks (`board ticket show --runs --history`, and `board inbox
  --project` printing a `draft` item's draft id); the bridge's chat
  routes, exactly those of spec §7.9 (M18.2).
- Views: the board mod's Chat tab and the web board's Chat page, with the
  list of chats, the messages, Send, New chat, Reopen, Rename, End chat,
  Delete, Open draft and Go to agent; the web page's address
  (`/projects/<slug>/chat`) and breadcrumb, and the Agent page's for a chat
  run; an item about a chat run opening its chat; a waiting chat in the
  `accounts_exhausted` item (M18.3, M18.4). Answers arrive live, a reply
  at a time, through the change feed (spec §9.3: not as they are typed).
- End to end on real agents: a chat on a worker answers from the project
  and proposes a draft that is accepted (M18.5).
- A busy worker: a chat needs no free place of `max_agents`, chats have a
  limit per node of their own (`[chat] max_open`), the agents shown are
  those the limit counts, and a chat's start and refusals say what they wait
  for where the person types (M18.6).

**Done when:** from the web board, the mods and `board chat`, the person
opens a chat for a project and asks about its tickets, statuses, runs and
reviews, getting answers grounded in the engine's current data; asking for
work produces a draft the person accepts or edits; the chat runs on a
worker with a token that reads its project, replies in its chat and submits
drafts, and nothing more; it ends when idle, keeps its history outside the
data folder's git, and can be named and reopened.

---

## 4. Testing strategy

| Level | What | Where |
|---|---|---|
| Unit | All rules in `packages/core` | `bun test`, in CI |
| Property | Round-trips of files; dependency order invariants | `bun test`, in CI |
| Integration | Engine with a temporary data folder and `fake-runtime` | `bun test`, in CI |
| Mods | `herdr-app check` for every mod | Locally and in `board mods install`; CI can't run the app |
| Mods' lists | Rows of virtual lists drawn by a fake app (`mods/fake-app.ts`), which refuses handlers in them as the app does; `herdr-app check` never draws them | `bun test`, in CI |
| Web | Playwright: every page, desktop and phone viewports, three browser engines | In CI |
| End to end | Real herdr-core, real agents, a scratch project | Manual checklist per milestone in [`docs/e2e.md`](e2e.md) |
| Visual | `herdr-app shot` in light and dark themes | Manual, screenshots attached to the pull request |

## 5. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| gpui-kit limits (complex drag and drop, graph drawing) | M4, M9 harder | Streaming was settled by S1 (long poll and WebSocket); the workflow editor is last |
| The Herdr app or hc changes their APIs | Mods or the hc adapter break | All hc calls in one adapter; the app's `.d.ts` checked on upgrade; `min` versions documented |
| The omac-herdr change isn't accepted upstream | M12 blocked | The change is small and in a repository the person maintains; `sandbox = "none"` works without it |
| M16's enforcement needs a new omac-herdr option (`--sandbox-profile`) and, if omac can't take a sandbox profile per start, an upstream omac change; omac's filtered network with its prompt turned off, per-start sandbox profiles, and filesystem rules that allow one named file, deny a path inside an allowed folder, or allow only creating files in a folder are unverified (spike S4 saw network go through omac's approval prompts, spec Q8) | M16.4 blocked or narrowed | M16.4 first checks each on omac and records the result in spec Q8; for the filesystem rules the spec gives the engine's fallback (checking the branch's head, checking the worktree's git files before each command, hashing the base tree; checks before use, whose race with the clone's other live runs the spec accepts as a risk), so M16.4 isn't blocked by them; omac-herdr is a repository the person maintains, and the option is as small as `--model` was; sets, requests and sign-off (M16.2, M16.3) don't depend on it |
| Phone browsers handle the terminal view poorly (keyboard, resizing) | Answering agents from a phone is awkward | xterm.js with a key bar; Playwright phone viewports; tested on a real phone in M11 |
| Terminal streams through the engine behave differently from SSH (resize, images, mouse) | `board attach` feels worse than native | Spike S6; the native SSH path stays the primary way in the Herdr app |
| Agents ignore the submit protocol | Runs end as stopped | Stop grace, inbox item, restart from the inbox; prompt templates tested with each agent |
| Merge conflicts on integration | Tickets stuck | `merge` falls back to human review with a clear inbox item; under `pr`, a conflict starts a fix run that rebases, limited by `max_fix_runs`, then asks the person |
| The issue sync loses or overwrites an edit | A person's text is lost on one side | Changes merged field by field against a recorded base, the body by lines; a real conflict waits for the person instead of picking a side; tests against a fake GitHub for each rule (spec §14.5) |
| Linking rewrites the repository's issues | The person's labels, types, sub-issues, blockers or project board are changed or lost on GitHub | The first import writes only the hidden line; values it doesn't take are left on GitHub, untyped parents get their type from their sub-issues, and a relationship the board can't hold is left alone and listed, never removed (spec §14.3, §14.6); tests against a fake GitHub, and an e2e item on a repository with a sub-issue hierarchy |
| GitHub's API limits or outages | Pull requests not followed, tickets wait in `merging` | One poll per repository, the rate budget spread and its reset honoured; forge steps retried, never holding a ticket's move; waiting forges shown in `/v1/health` |
| A broken release reaches every engine on the `stable` channel | Engines stop working on their own | The health check and automatic rollback (spec §4.6); the failed version isn't retried; releases that aren't ready are drafts or pre-releases |
| A release raises `min_contract` past the workers' `board` or `board-bridge` | Running agents can't submit; workers not ready | The switch waits until every ready or busy worker's `board` and `board-bridge`, and every running `omac` run's bridge, is in range (spec §4.6, D109) |
| A mirror or a man in the middle keeps serving an old signed release | Engines silently stop updating | `stale_release` when the newest signed release is older than the running one or over 90 days old (spec §4.6, D110) |
| The signing key leaks or is lost | Forged updates, or no way to sign | Key only in the `release` environment and an offline backup; rotation by releases that pin both keys (§6) |

## 6. Process

- **Branches:** `main` is protected (see the repository rulesets). All changes
  go through pull requests with squash merge and linear history.
- **Pull requests:** small, one topic each; a milestone is several of them.
- **Versions:** SemVer tags `v0.<milestone>.<patch>` while milestones are
  being delivered; `v1.0.0` when every milestone in this plan is done. Release
  tags (`v*`) are protected from being moved or deleted.
- **Releases:** an admin pushes a `v*` tag; the release workflow
  (`.github/workflows/release.yml`) runs lint, typecheck and tests, builds
  the binaries for every platform and `board-mods.tar.gz`, smoke-tests them,
  writes `SHA256SUMS`, signs it with minisign (`-t "herdr-board <tag>
  <UTC time>"`, the time as `2026-12-01T07:00:00Z`) into
  `SHA256SUMS.minisig`, verifies the signature with the committed
  public key, and only then publishes the release. The private key is a
  secret of a GitHub environment `release` that only `v*` tags can use, so
  no pull request or branch workflow can read it; it is never written to a
  file the workflow uploads. Engines on the `stable` channel install a
  release within one check interval of it being published (spec §4.6), so
  a release that isn't ready is a draft or a pre-release: a tag with a
  pre-release part (`v0.14.0-rc.1`) is published with `--prerelease`, and
  engines don't install such a version anyway. A release may add
  assets (engines ignore names they don't use), but one that renames or
  drops an asset engines use (`board-engine-<platform>`, `board-<platform>`,
  `board-mods.tar.gz`) says in its notes that engines must be updated by
  hand, and one that raises `min_contract` says to update the workers'
  `board` and rebuild the `board-bridge` skill.
- **Signing key:** the maintainer creates the minisign key pair on their
  own machine, stores the private key as the `release` environment's
  secret and in an offline backup, and commits the public key. Rotating it
  (spec §4.6): commit the new public key next to the old one and release;
  then sign with the new key, and also with the old one as
  `SHA256SUMS.<old key id>.minisig` until the key is retired; a release
  that retires the old key removes it from the committed keys. A leaked key
  is retired at once, and the release notes say that engines older than
  that release must be updated by hand.
- **Decisions** that change the spec are recorded in `docs/decisions.md` and
  the spec is updated in the same pull request.
