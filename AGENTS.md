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
| [`docs/github-app.md`](docs/github-app.md) | Setting up the board's GitHub App: permissions, key, installation |
| [`docs/release-signing.md`](docs/release-signing.md) | Release signing: the minisign key, checking a release by hand, key rotation |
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
| `test/fake-program.ts` | Fake programs for tests that run real scripts, without macOS checking each copy |
| `test/fake-github/` | A fake of GitHub's API for the board's GitHub App |
| `test/fake-bitbucket/` | A fake of Bitbucket Data Center's API |
| `test/fake-release/` | A fake release server for the self-update and `board mods install` |
| `test/docs/` | Tests of the repository's documents (links, commands, paths) |
| `docs/` | Spec, plan, decisions, spike notes |
| `.github/` | CI workflow and rulesets |

Packages are Bun workspaces named `@herdr-board/<name>`. Keep pure logic in
`packages/core`; anything that touches files, the network or `hc` belongs in
`packages/engine`. All `hc` calls go through the node runtime adapter.

## Commands

Requires [Bun](https://bun.sh) 1.4.5 (pinned in `.bun-version`).

```sh
bun install          # install dependencies (heavy: use load-lock, below)
bun run lint         # Biome: lint and format check
bun run format       # Biome: fix formatting and safe lint issues
bun run typecheck    # TypeScript, strict
bun run build:mods   # regenerate the mods' contract.js and lib/ (after core or mods/shared changes)
bun test             # all tests (heavy: use load-lock, below)
bun test <path>      # one test file
bun run bench        # performance budget, N1 and N5 (heavy: use load-lock, below)
bun run test:web     # web board in Chromium, Firefox and WebKit, desktop and phone (heavy: use load-lock)
bun run build:binaries  # compile board-engine into dist/ (heavy: use load-lock, below)
bun run verify-release <folder>  # check a downloaded release against the pinned signing key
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
builds, dependency installs, benchmarks) through
[`load-lock`](https://github.com/aron98/load-lock), a machine-wide budget for
heavy work, so they don't starve each other:

```sh
npm install -g @aron98/load-lock     # once per machine

load-lock run --reason "install dependencies" -- bun install
load-lock run --reason "full test suite" -- bun test
```

If `load-lock` isn't installed (for example, a person working alone), run the
command directly: `bun install`, `bun test`. Single quick test files, lint and
typecheck don't need it.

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
- Tests sit next to the code as `*.test.ts` and run with `bun test`. Tests
  of the repository itself (for example, that this file's links resolve) are
  in `test/docs/`.
- `packages/core`: unit tests for every rule; property tests for file
  round-trips and dependency-order invariants.
- `packages/engine`: integration tests with a temporary data folder and
  `test/fake-runtime` (and `test/fake-github` for GitHub,
  `test/fake-bitbucket` for Bitbucket, `test/fake-release` for releases).
  Tests never call the real `hc` or GitHub, or touch
  `~/.config/herdr-app`, `~/.config/herdr-board` or
  `~/.local/share/herdr-board`.
- Web board: Playwright, desktop and phone viewports, in Chromium, Firefox
  and WebKit (`bun run test:web`, specs in `packages/web/e2e/*.e2e.ts`).
  Install the browsers once with `bunx playwright install`.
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
agent.

**The app's own manual is the source of truth for Herdr**, not this file.
The app writes it on every start, matching the installed version:

- `~/.config/herdr-app/AGENTS.md`: how the app works, layouts, mods, keys,
  and how to change them safely.
- `~/.config/herdr-app/herdr.d.ts`: the app's data and commands.
- `~/.config/herdr-app/gpui-kit.d.ts`: the elements mods are built from.
- `herdr-app --help`, `herdr-app --skill` and `hc --help`.

Read them before writing or checking a mod. The rules below are taken from
them and from the spikes (`docs/spikes/`); if they disagree, the app's manual
wins.

- **Check every mod** after each change:
  `herdr-app check mods/<board-name>`. It loads the mod once and reports what's
  wrong. Fix every error before you finish. It never draws the rows of a
  virtual list, where handlers are forbidden: `mods/virtual-lists.test.ts`
  does (`mods/README.md`).
- **Never edit shipped mods or layouts.** The mods and layouts that come with
  Herdr (for example `~/.config/herdr-app/layouts/main.json`, `~/.config/herdr-app/mods/agents`) are
  Herdr's. Shipped layouts are read-only: to change one, clone it
  (`layout.clone`) into a personal layout, and ask the person before switching
  to it.
- **Don't edit `~/.config/herdr-app/AGENTS.md`**: the app rewrites it on every
  start.
- Our mods are developed in `mods/` here and installed by
  `board mods install`; don't hand-edit installed copies under
  `~/.config/herdr-app/mods`.
- Mods can't import from outside their folder at run time; shared types and
  the engine client reach them in a generated `lib/` (`mods/README.md`).
  Edit `mods/shared/`, never the copies, and run `bun run build:mods`.
- After changing a file under `~/.config/herdr-app`, look for a `<name>.error`
  file next to it; the app keeps the last good version when a file is invalid.
- Don't start, stop or send input to other people's terminals or agents with
  `hc` unless the issue asks for it.

## Public repository

This repository is public. Never commit private host names, addresses,
tokens or personal paths; use the neutral example host names `homelab`,
`gpu-box` and `server` (D30).
