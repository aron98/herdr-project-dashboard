# Fake node runtime

Two fakes of herdr-core for tests. Tests never run the real `hc` (AGENTS.md).

## `runtime.ts`: the in-process fake

`FakeRuntime` implements the node runtime interface (§4.4,
`packages/engine/runtime/types.ts`) without herdr-core, for integration
tests of the engine. It:

- **records every call** (`runtime.calls`, `runtime.callsOf("start")`);
- **simulates nodes**: the configured `Topology`, worker machines that can be
  `connected`, `unreachable` and so on (`runtime.machine(…)`), or unknown
  (`forgetMachine`). Calls to a worker that isn't connected fail
  `unavailable`, its terminals are left out of snapshots and of `list`
  without a node, and send no events. Like the herdr-core adapter, `list` on
  that node doesn't fail: it gives its terminals as they were when it was
  last connected (stale). When it connects again, open streams get a fresh
  snapshot.
  An unknown node fails `unknown_node`, an unknown machine
  `machine_unknown`;
- **simulates terminals** with herdr-core's addresses (`t1`, `gpu-box/t2`),
  labels, environment, screen, `send` (refused while `blocked` unless
  forced), `keys`, `read`, `attach` and `kill` (SIGHUP, reason `killed`);
- **simulates programs**: `runtime.terminal(address)` gives a
  `FakeTerminal` whose methods are what the program does: `status(…)`
  (OSC 7501; leaving `working` counts a turn and sends a `turn` event after
  the `status` one), `print`, `labels`, `foreground`, `exit`, `end`. Or
  register a `FakeProgram` (`runtime.program("claude", { start, send, keys })`)
  that reacts by itself;
- **simulates the event stream**: a snapshot first, then changes with a
  rising `seq`, filtered by labels, delivered asynchronously and in order
  (never before the call that caused them has answered). `restartCore()`
  starts a new herdr-core process with a low `seq` (a new subscription with
  the old cursor says `restarted`), `missed()` sends a fresh snapshot,
  `coreDown()` makes every call fail;
- **injects failures**: `failNext(op, error)`.

`await runtime.settle()` waits until every event is delivered and every
program hook has returned, and rejects with the first error a `start` hook
threw (`send` and `keys` hooks fail the call that ran them).

The event sequence it produces is checked against herdr-core's recording
(`packages/engine/runtime/fixtures/events-local.jsonl`) as the adapter reads
it, in `runtime.test.ts`. `run.e2e.test.ts` runs a ticket from Refined to
Agent review with it, with the engine's store, API and node checks;
`dispatch.e2e.test.ts` does the same with the engine as `board-engine`
starts it, its dispatcher, and a fake agent running `board submit`. `review.e2e.test.ts` goes on from there: the
dispatcher starts a review run in its own worktree, and a fake reviewer
runs `board review submit` (§8.2). `track.e2e.test.ts` tracks runs (§7.8): the
engine is stopped and started again during a run and recovers it, statuses
become run states and inbox items, the stop grace stops an idle agent, the
person restarts, cancels and takes over runs, and changes lost while
herdr-core restarted or a worker was away are reconciled.

## `hc`: the fake binary

`hc` (and `hc.ts`) stand in for the `hc` program in the herdr-core
adapter's process tests (`packages/engine/runtime/hc-transport.test.ts`):
`hc connect` answers JSON-RPC requests from canned answers, and `hc attach`
echoes what is typed. See the comment at the top of `hc.ts`.
