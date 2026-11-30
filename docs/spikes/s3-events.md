# S3: `hc events` and `hc ls`

**Question:** what do `hc events` and `hc ls` give the engine, across
machines? (Spec §7.8.)

**Setup:** `hc events --json --label board.run=s3` on the laptop, while a fake
agent on `server` went through `working → blocked → working → idle` and
exited.

## Results

- `hc events` streams JSON-RPC notifications. The first line is a snapshot
  (`{"seq", "terminals": [...]}`), then one `event` per change, **including
  terminals on other machines** (`server/t7c`), filtered by label.
- Event types seen: `created` (full terminal record with labels, argv, cwd,
  pid, parent), `status` (`{"status": {"app", "state"}}`, `null` when cleared),
  `turn` (each time the status leaves `working`), `labels`, `foreground`
  (process in the foreground changed), `finished` (`exit_code`, `reason`,
  `signal`).
- Every event has a `seq`, usable as a resume cursor.
- `hc ls --json --all --label …` lists live and finished terminals of all
  connected machines, plus each machine's state (`connected`, `unreachable`
  with a reason).
- The Herdr app added a `where` label (`"<space> / <tab>"`) on its own.

## A trap

The terminal was started from another terminal, so herdr-core made that
terminal its **parent**: `die_with_parent: true`, and herdr-core **typed
notes into the parent** when the child blocked and exited
(`<hc>server/t7c s3agent is blocked …</hc>`).

The engine itself runs in a kept herdr-core terminal. Without care, every run
would be its child: runs would end when the engine restarts, and notes would
be typed into the engine's stdin.

## Consequences for the spec

- Runs are started with **`--no-parent`** (checked: `parent: null`,
  `die_with_parent: false`). Add this to §7.6.
- Reconciliation and tracking (§7.8) can use `hc events` with
  `--label board.project=…` and resume by `seq`; `hc ls --all` gives the
  state after a restart.
- `turn` events are a cheap signal for "the agent finished a turn", useful for
  the stop-grace rule.
