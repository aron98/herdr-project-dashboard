# Shared test support

- `fixtures/`: sample data folders, and real screens of Claude Code at a
  usage limit (`fixtures/claude-screens/README.md`). The large performance
  fixture is generated instead (`packages/engine/perf/fixture.ts`).
- `fake-runtime/`: a fake node runtime (and `hc` binary) for integration tests
  (`fake-runtime/README.md`).
- `fake-github/`: a fake of GitHub's API for the board's GitHub App
  (`fake-github/README.md`).
- `fake-release/`: a fake release server for the self-update and
  `board mods install` (`fake-release/README.md`).
- `docs/`: tests of the repository's documents (`AGENTS.md` links, commands
  and paths).

## Performance budget

`packages/engine/perf/` checks spec N1 (p95 under 50 ms) and N5 (engine
memory under 200 MB) at 50 projects and 5,000 tickets. `bun test` runs a
sampled check (20 requests per endpoint); `bun run bench` runs the full one
(200 per endpoint). Both are heavy: run them through load-lock.

Measured on Linux with Bun 1.4.5 (December 2026):

| | Measured | Budget | Headroom |
|---|---|---|---|
| Slowest endpoint p95 (`GET /v1/pulse`) | 7 ms | 50 ms | about 7× |
| Engine peak memory, after start-up only | 151 MB | 200 MB | 49 MB |
| Engine peak memory, after the benchmark | 184 MB | 200 MB | **16 MB** |
| Engine resident memory at rest | 136 MB | — | — |

Memory is the tight one. Most of the peak comes from opening the data folder
(reading every ticket file and the git history); requests add about 30 MB of
peak on top. A change that adds state per ticket, or reads more at start-up,
can push it over: run `bun run bench` before and after, and note the new
figures here.

Peak memory is the process's `maxRSS`. Node and Bun report it in kibibytes
on Linux and macOS (Bun converts the bytes macOS gives); `memory.ts` tells
the unit from the resident size, so a runtime that passes bytes through
still reads correctly.
