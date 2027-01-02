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
- [The board's GitHub App](docs/github-app.md): creating it, its permissions, where its key goes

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
bun run build:binaries  # compile board-engine and board for Linux x64, Linux arm64, macOS arm64
bun packages/cli/main.ts --help   # the board CLI from a checkout
```

In a checkout, `board engine start --bin <path>` names the engine program
when `board-engine` isn't on the `PATH` (for example a script that runs
`bun packages/engine/bin.ts`).

### Guided setup

Three commands set everything up (spec §4.7); each shows every change it
would make to your computer or another machine, and makes it only if you
agree:

```sh
board setup                              # where the engine runs, how it's reached
board nodes add gpu-box --ssh gpu-box    # a worker the control node reaches over SSH
board nodes add laptop --tunnel          # this computer as a worker behind NAT or a VPN
board doctor                             # what's wrong, one line each
```

1. **`board setup`** on your computer asks where the engine runs (`here`, or
   the SSH host of an always-on machine, for example a cloud VM reached
   through AWS SSM in `~/.ssh/config`) and how the other machines reach it:
   the same private **network**, **Tailscale**, or SSH **tunnels** (the
   engine listens on `127.0.0.1`, nothing needs an open port but SSH). It
   starts the engine (`board engine install` for another machine) and
   writes `client.toml`; with tunnels, it also keeps one from this computer
   to the engine (a systemd user unit or a launchd agent, with a key that
   may only reach the engine's port). To open the web board from your phone
   too, see [the web board on your tailnet](#the-web-board-on-your-tailnet).
2. **`board nodes add <name>`** once per worker: with `--ssh <target>` for a
   worker the control node reaches, with `--tunnel` for one it can't (run it
   on the worker, or add `--ssh` to do it from here). On the worker it puts
   `~/.local/bin` on the non-interactive `PATH`, installs `board`, sets git's
   identity and makes the agent trust `worktree_root`; with `--tunnel` it
   sets up the tunnel and both machines' keys (restricted in
   `authorized_keys`); on the control node it runs `hc machine add`, adds
   `[nodes.<name>]` to the engine's config and restarts the engine. The
   worker's SSH server may listen on `127.0.0.1` only.
3. **`board doctor`** checks the tunnels, the engine, its version and clock,
   and every node's reachability and readiness (`board`, git, the agent's
   login and trust, the clock), and says what to fix. Readiness is the
   engine's last check: a worker that was ready is checked again every 5
   minutes, one that wasn't every 30 s.

`--yes` makes every change without asking (for scripts); every command takes
`--help`.

### The web board on your tailnet

With [Tailscale](https://tailscale.com) there are two ways to open the web
board from your other devices:

- **The engine on the Tailscale address** (`board setup --reach tailscale`):
  every worker is on the tailnet and reaches the engine there, without
  tunnels. The board is at `http://<tailscale-ip>:7317`.
- **`tailscale serve` in front of the engine** (`board setup
  --tailscale-serve`): the engine stays on `127.0.0.1` and workers keep their
  SSH tunnels, so they needn't be on the tailnet. The board is at
  `https://<machine>.<tailnet>.ts.net`, with a real certificate.

To add `tailscale serve` to an engine that is already set up on `127.0.0.1`
(any port), name where it runs. The address comes from the engine's own
config, and your tunnels, `client.toml` and the installed engine stay as they
are; it asks before it runs `tailscale serve`, adds `web_url` to the engine's
config and restarts the engine:

```sh
board setup --engine homelab --tailscale-serve   # or --engine here
board doctor                                     # the address answers and leads to this engine
```

It needs Tailscale signed in on the engine's machine, and MagicDNS and HTTPS
certificates turned on for the tailnet (the DNS page of Tailscale's admin
console), and `curl` there when that is another machine. An engine on another
address (`localhost` too: write `bind = "127.0.0.1:7317"`), or one too old for `web_url` (update
it with `board engine update`), is refused before anything changes; one on
another machine must be running. `--engine here` (the default) is for the
engine's own machine: on a computer that only reaches the engine through a
tunnel it is refused, so name the engine's machine. If your user there may
not change Tailscale's settings, run `sudo tailscale set --operator=$USER` there once. A port that
already serves something else is left alone; to use another one, put `web_url
= "https://<machine>.<tailnet>.ts.net:8443"` at the top of the engine's
`config.toml` and run the command again.

**Everyone your tailnet lets reach that machine can open the sign-in page.**
Signing in still takes the human token; the tailnet's access rules narrow who
gets that far. Never put the board behind Tailscale Funnel, which is the
public internet.

To turn it off, on the engine's machine: `tailscale serve --https=443 off`,
remove `web_url` from `~/.config/herdr-board/config.toml`, and restart the
engine.

### By hand

`board engine install --on <node>` puts the engine on an always-on machine
over SSH (spec §4.5): it compiles the binary for the node's platform from the
checkout (or takes `--bin`, which a release's `board` needs), starts it there
as a kept herdr-core terminal, adds a startup entry and points this machine's
`client.toml` at it.
`board engine move --to <node>` does the same and moves an existing
single-node setup there: it stops the local engine and copies the data
folder (git history and `runtime/`), the global `workflow.toml` and the
settings of `config.toml` before starting the engine on the node.

On the node:

- **Restart** the engine, for example after changing its config, with
  `~/.local/bin/board-engine-start` as the engine's user (`sudo -iu <user>
  .local/bin/board-engine-start`; `systemctl --user` fails under `sudo -iu`
  without `XDG_RUNTIME_DIR`). It waits until the engine listens, or prints
  why it ended; an engine still starting after 30 s runs on, with a note
  (see `hc read board-engine --lines 30`).
- **`hc` over SSH:** herdr-core installs `hc` in `~/.local/bin`, which Ubuntu
  puts on the `PATH` of login shells only, so `ssh <node> hc …` can't find
  it. Put `export PATH="$HOME/.local/bin:$PATH"` at the top of `~/.bashrc`
  there, above the line that returns early for non-interactive shells.
- **Agents elsewhere:** to run no agents on the node, give it `roles =
  ["control"]` under `[nodes.self]` and set `default_node` to a worker.
- **Its data:** the control node holds every project's tickets, comments,
  reviews and run summaries (the data folder, spec §4.5); for a company's
  projects, put it where that company's data may be kept.

### Workers

A worker runs agents, and the engine starts a run there only once its node
check finds the worker ready (spec §4.3). Each worker needs:

- **herdr-core**, known to the control node's (`hc machine add <worker>` on
  the control node), and SSH with a key from the control node to it;
- **the `board` CLI** on the `PATH` that herdr-core runs agents with there
  (a non-interactive one): every agent submits with it.
  `board nodes setup --on <worker>` compiles it for the worker's platform
  from the checkout (or takes `--bin`), copies it to `~/.local/bin/board`
  there and says whether that folder is on the `PATH`;
- **a git identity** (`user.name` and `user.email`), or one given to its
  runs in the engine's config: `[nodes.<name>] git_author = "Name <email>"`;
- **the coding agent** of each profile (for example `claude`), logged in,
  and trusting the folders under `worktree_root` so it starts without asking;
- **a clock in sync** (NTP), where agents sign requests with it (AWS-signed
  connections, such as models on Amazon Bedrock, fail with a skewed clock);
- **a way to the engine's API** (`public_url`, or the node's `engine_url`).

The control node's herdr-core can list, read and type into **every**
terminal of the user it logs in as on a worker, not only the agent runs. On
a personal computer, run the agents under a dedicated user and add that
user's herdr-core (`hc machine add <user>@<host>`) (spec §4.3).

`board engine status` lists the workers that aren't ready, and why.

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

`bun run build:binaries` compiles the engine (`packages/engine/bin.ts`) and
the CLI (`packages/cli/main.ts`) with `bun build --compile` into
`dist/board-engine-<os>-<arch>` and `dist/board-<os>-<arch>`; `--target
linux-x64` builds one platform, `--program board` one program, `--tag
v0.10.0` sets the version they report. Pushing a `v*` tag runs the
[release workflow](.github/workflows/release.yml), which checks, builds and
attaches the six binaries, a `SHA256SUMS` file and its minisign signature
`SHA256SUMS.minisig` to the tag's GitHub release. The workflow never creates
tags. `bun run verify-release <folder>` checks a release downloaded by hand
against the pinned key ([release signing](docs/release-signing.md)).

The layout follows the [implementation plan, §2](docs/implementation-plan.md#2-repository-layout).

## Contributing

Read [AGENTS.md](AGENTS.md) first: documents, commands, branch and pull
request rules, testing, decisions, and working with Herdr.

`main` is protected: changes go through pull requests, which are squash-merged
to keep a linear history. Release tags (`v*`) can't be moved or deleted.

## License

[MIT](LICENSE)
