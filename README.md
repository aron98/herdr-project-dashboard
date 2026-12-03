# Herdr Project Dashboard

See the status of every project at a glance, and manage its tickets with a
kanban board, inside the [Herdr](https://herdr.dev) desktop app. Coding agents
pick up refined tickets in dependency order, an adversarial agent reviews
their work, and you review based on risk.

> **Status:** implementation has started; see the [roadmap](https://github.com/aron98/herdr-project-dashboard/issues/82).

## Documents

- [AGENTS.md](AGENTS.md): how to work in this repository (agents and people)
- [Specification](docs/spec.md): what it does and how it behaves
- [Implementation plan](docs/implementation-plan.md): milestones, technology, testing
- [Decision log](docs/decisions.md): what was decided, and why
- [End-to-end checklist](docs/e2e.md): manual checks per milestone, with the setup each needs

## In one picture

```mermaid
flowchart LR
    subgraph Herdr app
        pulse[Pulse drawer<br/>+ Dock badge] --> inbox[Inbox] --> board[Board]
    end
    pulse & inbox & board -- HTTP --> engine[board-engine]
    engine -- "hc run --on machine" --> agents[Agents in worktrees]
    agents -- "board submit" --> engine
```

## Development

Requires [Bun](https://bun.sh) 1.4.5 (pinned in `.bun-version` and
`packageManager`).

```sh
bun install
bun run lint        # Biome: lint and format check (`bun run format` fixes)
bun run typecheck   # TypeScript, strict
bun test
bun run bench       # read endpoints at 50 projects and 5,000 tickets (spec N1, N5)
bun run test:web    # web board in Chromium, Firefox and WebKit (Playwright)
bun run build:binaries  # compile board-engine for Linux x64, Linux arm64, macOS arm64
bun packages/cli/main.ts --help   # the board CLI from a checkout
```

In a checkout, `board engine start --bin <path>` names the engine program
when `board-engine` isn't on the `PATH` (for example a script that runs
`bun packages/engine/bin.ts`).

`board engine install --on <node>` puts the engine on an always-on machine
over SSH (spec §4.5): it compiles the binary for the node's platform from the
checkout (or takes `--bin`), starts it there as a kept herdr-core terminal,
adds a startup entry and points this machine's `client.toml` at it.
`board engine move --to <node>` does the same and moves an existing
single-node setup there: it stops the local engine and copies the data
folder (git history and `runtime/`), the global `workflow.toml` and the
settings of `config.toml` before starting the engine on the node.

`bun run bench` generates a data folder of 50 projects and 5,000 tickets
(`packages/engine/perf/fixture.ts`), starts the engine on it and times every
read endpoint; it fails when an endpoint's p95 reaches 50 ms or the engine's
memory reaches 200 MB. `bun test` runs a sampled version of the same check.

`bun run test:web` runs the web board's Playwright specs
(`packages/web/e2e/*.e2e.ts`) on desktop and phone viewports against an engine
with an empty temporary data folder; install the browsers once with
`bunx playwright install`. The engine builds the web board (`packages/web`)
in memory and `bun build --compile` embeds it in the binary, so there is no
separate build step.

`bun run build:binaries` compiles the engine (`packages/engine/bin.ts`) with
`bun build --compile` into `dist/board-engine-<os>-<arch>`; `--target
linux-x64` builds one, `--tag v0.10.0` sets the version it reports. Pushing a
`v*` tag runs the [release workflow](.github/workflows/release.yml), which
checks, builds and attaches the three binaries and a `SHA256SUMS` file to the
tag's GitHub release. The workflow never creates tags.

The layout follows the [implementation plan, §2](docs/implementation-plan.md#2-repository-layout).

## Contributing

Read [AGENTS.md](AGENTS.md) first: documents, commands, branch and pull
request rules, testing, decisions, and working with Herdr.

`main` is protected: changes go through pull requests, which are squash-merged
to keep a linear history. Release tags (`v*`) can't be moved or deleted.

## License

[MIT](LICENSE)
