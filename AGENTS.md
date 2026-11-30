# AGENTS.md

Instructions for coding agents (and people) working in this repository. Read
this file, then the issue you were given, then the spec and plan sections the
issue lists.

## What this is

The Herdr Project Dashboard shows the status of every project at a glance and
manages its tickets with a kanban board, inside the
[Herdr](https://herdr.dev) desktop app. It has:

- **`board-engine`** (TypeScript on Bun): owns all state, serves one HTTP API,
  runs the workflow, scheduler, dispatcher and review loop, and keeps tickets
  in a data folder that is a git repository.
- **`board` CLI**: a thin HTTP client for the person and for agents.
- **Mods** (gpui-kit JavaScript for the Herdr app): pulse, inbox, board,
  ticket and workflow views. Views only; they call the API.
- **Web board** (Preact), served by the engine: the same views in a browser.
- **`board-bridge`**: an omac skill that lets sandboxed agents reach the
  engine.

## Documents

**[`docs/spec.md`](docs/spec.md) is the source of truth.** If an issue and
the spec disagree, follow the spec and say so in your summary or pull
request.

| Document | What's in it |
|---|---|
| [`docs/spec.md`](docs/spec.md) | What the product does and how it behaves |
| [`docs/implementation-plan.md`](docs/implementation-plan.md) | Technology (§1), repository layout (§2), milestones (§3), testing strategy (§4), risks (§5), process (§6) |
| [`docs/decisions.md`](docs/decisions.md) | Decision log: what was decided, and why |
| [`docs/spikes/`](docs/spikes/README.md) | Results of the M0 spikes (mod HTTP, labels, `hc events`, omac, pulse drawer, relay) |
| [`.github/rulesets/`](.github/rulesets/README.md) | Branch and tag protection, as applied on GitHub |
| [`README.md`](README.md) | Overview and development setup |

Issues live on GitHub
([aron98/herdr-project-dashboard](https://github.com/aron98/herdr-project-dashboard/issues)).
Each one names the milestone (`M<n>.<m>: …`), the spec and plan sections to
read, its scope, its acceptance criteria and the issues it is blocked by.
Read one with:

```sh
gh issue view <number> --repo aron98/herdr-project-dashboard
```

## Repository layout

The full layout is in the
[implementation plan, §2](docs/implementation-plan.md#2-repository-layout).

| Path | Contents |
|---|---|
| `packages/core/` | Pure domain logic, no I/O: model, workflow, graph, metrics, inbox |
| `packages/engine/` | I/O around the core: store, API, node runtime, dispatch, review, schedule, sandbox |
| `packages/cli/` | The `board` command |
| `packages/web/` | The web board (Preact), built into the engine binary |
| `mods/` | Herdr app mods, one folder each, prefixed `board-` |
| `omac/` | The `board-bridge` omac skill and sidecar |
| `prompts/` | Built-in prompt templates |
| `test/fixtures/` | Sample data folders |
| `test/fake-runtime/` | A fake node runtime (and `hc` binary) for integration tests |
| `docs/` | Spec, plan, decisions, spike notes |
| `.github/` | CI workflow and rulesets |

Packages are Bun workspaces named `@herdr-board/<name>`. Keep pure logic in
`packages/core`; anything that touches files, the network or `hc` belongs in
`packages/engine`. All `hc` calls go through the node runtime adapter.

## Commands

Requires [Bun](https://bun.sh) 1.4.5 (pinned in `.bun-version`).

```sh
bun install          # install dependencies
bun run lint         # Biome: lint and format check
bun run format       # Biome: fix formatting and safe lint issues
bun run typecheck    # TypeScript, strict
bun test             # all tests
bun test <path>      # one test file
```

All three of `bun run lint`, `bun run typecheck` and `bun test` must pass
before you finish. CI runs the same commands.

## How work flows

Work is done by agents in parallel, each on its own issue:

1. **Implementer agents** each work in their own git worktree, on one branch
   named after the issue (for example `m0.3-agents-md`). A branch may be based
   on another issue's branch when the issue is blocked by it.
2. Implementers **commit only on their branch**. They never push, open pull
   requests, merge, or touch `main`.
3. An **orchestrator** pushes the branches and opens them as **stacked pull
   requests** (`gh stack`): each pull request targets the branch it is based
   on, and contains `Closes #<issue>`.
4. An **adversarial reviewer agent** reviews each pull request and comments
   its verdict on it. Findings are fixed on the same branch.
5. `main` takes squash merges only, with linear history and every
   conversation resolved (see the rulesets). A milestone ends with a tag
   `v0.<milestone>.<patch>`.

### Heavy commands

Several agents share one machine. Run heavy commands (the full test suite,
builds, dependency installs, benchmarks) through `load-lock` so they don't
starve each other:

```sh
load-lock run --reason "full test suite" -- bun test
load-lock run --reason "install dependencies" -- bun install
```

Single quick test files and lint runs don't need it.

### Scope and finishing

- Keep to the issue's scope. Small pull requests, one topic each.
- Note every new third-party dependency, and why, in your summary.
- Before finishing: lint, typecheck and tests pass, everything is committed,
  `git status` is clean.
- Finish with a short summary: what you did, your commits, how you tested,
  and anything unresolved.
- If you are blocked on a decision only a person can make, say so clearly and
  wait.

### Commits

One logical change per commit. Subject line in the imperative, sentence case,
no trailing full stop (for example "Set up the Bun workspace, TypeScript,
Biome and tests").

## Testing

The strategy is in the
[implementation plan, §4](docs/implementation-plan.md#4-testing-strategy).

- Cover each acceptance criterion of the issue with tests.
- Tests sit next to the code as `*.test.ts` and run with `bun test`.
- `packages/core`: unit tests for every rule; property tests for file
  round-trips and dependency-order invariants.
- `packages/engine`: integration tests with a temporary data folder and
  `test/fake-runtime`. Tests never call the real `hc` or touch
  `~/.config/herdr-app`, `~/.config/herdr-board` or
  `~/.local/share/herdr-board`.
- Web board: Playwright, desktop and phone viewports.
- Mods: `herdr-app check` (below); CI can't run the app.

## Decisions and spec changes

If your work changes behaviour described in the spec, or you must deviate from
it:

1. Update [`docs/spec.md`](docs/spec.md) in the same branch.
2. Add a row at the bottom of [`docs/decisions.md`](docs/decisions.md): the
   next id (`D<n>`), the decision, and why.
3. Say so in your summary.

Never change the spec silently, and never leave a spec item described as
"later": every feature has a milestone (D27).

## Working with Herdr

The Herdr app reads everything from `~/.config/herdr-app` and redraws itself
from those files while it runs. herdr-core (`hc`) runs every terminal and
agent. `herdr-app --help`, `herdr-app --skill` and `hc --help` describe both;
the type files `~/.config/herdr-app/gpui-kit.d.ts` and `herdr.d.ts` are the
truth for the mod API.

- **Check every mod** after each change:
  `herdr-app check mods/<board-name>`. It loads the mod once and reports what's
  wrong. Fix every error before you finish.
- **Never edit shipped mods or layouts.** The mods and layouts that come with
  Herdr (for example `layouts/main.json`, `mods/agents`, `mods/tabs`) are
  Herdr's. Shipped layouts are read-only: to change one, clone it
  (`layout.clone`) into a personal layout, and ask the person before switching
  to it.
- **Don't edit `~/.config/herdr-app/AGENTS.md`**: the app rewrites it on every
  start.
- Our mods are developed in `mods/` here and installed by
  `board mods install`; don't hand-edit installed copies under
  `~/.config/herdr-app/mods`.
- Mods can't import from outside their folder at run time; shared types reach
  them as a generated `contract.js` (plan §1).
- After changing a file under `~/.config/herdr-app`, look for a `<name>.error`
  file next to it; the app keeps the last good version when a file is invalid.
- Don't start, stop or send input to other people's terminals or agents with
  `hc` unless the issue asks for it.

## Public repository

This repository is public. Never commit private host names, addresses,
tokens or personal paths; use the neutral example host names `homelab`,
`gpu-box` and `server` (D30).
