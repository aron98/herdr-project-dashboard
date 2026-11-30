# Decision log

Decisions made while brainstorming and from the spikes (2026-11-29 and 2026-11-30). New decisions are added at
the bottom, and the spec is updated in the same pull request.

| Id | Decision | Why |
|---|---|---|
| D1 | Three levels of detail: pulse, inbox, board. The inbox is the core. | The person wants to see status at a glance, not read summaries. |
| D2 | Built as **Herdr desktop app mods** (gpui-kit JavaScript), not as a terminal plugin for the `herdr` TUI. | The target is the Herdr app; native UI makes drag and drop and a graph editor realistic. |
| D3 | A separate **engine** (TypeScript) owns all state and serves one HTTP API; mods are views. | Mods run only while the window is open and can write only under `~/.config/herdr-app`; the engine must keep dispatching. |
| D4 | The engine may run on an always-on machine and starts agents on any machine with `hc run --on`. | Agents keep working while the laptop sleeps; agents on several machines. |
| D5 | A web board is a second client of the same API, **reachable only over a private network**. | The engine can start shells on every machine; it must not be public. |
| D6 | **Local tickets only**; the format stays compatible with GitHub's issue model. No sync with GitHub, Jira or other trackers. | The person's projects use Jira or nothing; keep the scope small. |
| D7 | Tickets are stored in the engine's data folder (default `~/.local/share/herdr-board`), **not in the code repositories** and not under `~/.config/herdr-app`. The folder is a git repo committed automatically. | Keeps repos clean, avoids merge conflicts with agent worktrees, and the engine may run elsewhere. |
| D8 | The workflow is a graph; each transition names its actors (`human`, `agent`, `system`) and guards. A default workflow exists; projects override it. | Where agents may act is a property of the workflow, set once. |
| D9 | Agent review is always adversarial. Human review is **risk-based** by default (`risk`), configurable to `always` or `never`. | Mandatory human review leads to rubber-stamping. |
| D10 | Tickets that agents discover go to **Triage** only. Breakdowns become drafts a human accepts. | Agents must not fill their own backlog. |
| D11 | Node choice: `node:<name>` label on the ticket, otherwise a configurable default per project. | Explicit when needed, simple otherwise. |
| D12 | The engine prepares clones and worktrees; agents never set up their own checkout. | Predictable environments; reviewers get separate worktrees. |
| D13 | Scheduled tickets: recurring (cron, skipped while the previous one is open), deferred (`not_before`), due dates. | Recurring maintenance and timed work. |
| D14 | Parallel agents: configurable, default **3** per project. | A reasonable default that doesn't overload machines. |
| D15 | Sandboxing is configurable per agent profile, **compatible with omac**. | The person uses omac; not every project needs it. |
| D16 | Agents and models are configurable per profile (implementer, reviewer, planner) and per project. | Different models for implementation and adversarial review. |
| D17 | Public repository `aron98/herdr-project-dashboard`, MIT license, protected `main` and release tags. | Requested; sober protection rules. |
| D18 | The topology is a **graph of nodes with roles**: one `control` node (the engine), any number of `worker` nodes (agents) and `client` nodes (Herdr app, browser). One node can hold several roles. | Describes laptop-only and remote setups with one model; clients only need to reach the control node. |
| D19 | herdr-core is the **node runtime** behind a small interface, not the model the spec is written in. | Keeps the engine's logic independent of `hc` command lines and testable with a fake runtime. |
| D20 | **Two ways to reach an agent:** the Herdr app uses SSH (with `ProxyJump` through the control node) for native terminals; the board and web board attach through the engine over a WebSocket. | Native experience where SSH exists; the engine path works everywhere, including phones. |
| D21 | **One engine per person.** Others run their own engine; sharing an engine is out of scope. | Keeps auth simple (one human token). |
| D22 | Agent runs are started with `--no-parent`. | Otherwise they are children of the engine's terminal: they end when it restarts and herdr-core types notes into the engine's input (spike S3). |
| D23 | Change feed: long poll (≤ 20 s) and a WebSocket; no Server-Sent Events. WebSocket tokens go in the first message. | Mods' `fetch` can't stream and gives up after ~30 s; the app refuses credential headers on WebSockets (spike S1). |
| D24 | The board mod names the spaces and tabs that agent runs create in the Herdr app. | Labels create them (spike S2), but the engine can't control the app from another node. |
| D25 | omac support needs a model option in omac-herdr and a `board-bridge` omac skill; both are part of the plan (M12). | Found in spike S4; keeps sandboxed agents' engine access behind omac's facade. |
| D26 | The pulse drawer floats on the tab area (`main` block), peeking about 66 px; the installer uses a personal layout. | Spike S5: on the root it covers the tab bar; shipped layouts are read-only. |
| D27 | **Nothing is deferred.** Every feature in the spec has a milestone in the plan: the web board (M11), the workflow editor (M9), the remote control node (M10) and omac sandboxing (M12). Non-goals are excluded, not postponed. | The spec and plan describe the whole product. |
| D28 | The web board has the same views as the mods, phone-friendly; the workflow is edited only in the Herdr app and shown read-only on the web. Web sign-in uses the human token once, then a `SameSite=Strict` session cookie. | Parity where it helps on a phone; the canvas editor needs a pointer and a large screen. |
| D29 | On non-loopback addresses the engine requires encryption: HTTPS, or a Tailscale address. | The API can start shells on every node. |
| D30 | Docs use neutral example host names (`homelab`, `gpu-box`, `server`). | No private host names in a public repository. |
| D31 | The `board` CLI is its own workspace package, `packages/cli`, compiled into the same binary as the engine. | Matches the repository layout (plan §2); keeps the CLI a thin client while deploying one binary. |
| D33 | Model types use the field names of the files and the API (`depends_on`, `not_before`, …), not camelCase; zod schemas validate but never fill in defaults or trim values. A loaded `Project` carries its effective workflow. `Run` gains `kind` (`implement`, `review`, `plan`), `project` and the submitted `summary`; a stored review gains `verdict_note`, saying why the engine turned a `pass` into a `reject`. | No mapping layer between the data folder, the API and the mods; parsed files say exactly what the file says, which keeps round trips and layered defaults simple. |
| D34 | Gaps closed while writing the schemas: two transitions are duplicates only if `from`, `to`, actor **and** guards match; the review round limit is `[review] max_rounds`; `stop_grace` (2m), `due_warning` (2d) and `max_discovered_per_run` (5) are global config keys, overridable per project; the global workflow override is `~/.config/herdr-board/workflow.toml`, in the same format as a project's; the editor layout is `[layout.<state>]` with `x` and `y`; new inbox kinds `state_removed` (dismissible) and `integration_failed`, both weighted 70; a node named `self` must have the `control` role; `bind` ports are 1–65535; prompt paths stay inside `~/.config/herdr-board/`. | The default workflow needs two `agent_review → human_review` transitions (guards only combine with "and"), which the earlier rule forbade; §8.3 and §12.1 used two names for one setting; the other values and the inbox items of §6.4 and §8.5 were named in the spec but had no place or kind; `self` is defined as the control node. |
| D35 | A valid workflow has at least one `todo` state. | Tickets whose state was removed move to the first `todo` state (§6.4), so one must exist; without it the move has no target. |
