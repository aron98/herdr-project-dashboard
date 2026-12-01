# Fixture: read API

A data folder (§5.1) for the read endpoints' integration tests
(`packages/engine/api/read.test.ts`), read at `2026-12-01T12:00:00Z`. Tests
copy it to a temporary folder before opening it.

- `dash` (prefix `DASH`, built-in workflow): an epic `DASH-1` with a story
  `DASH-2` (tasks `DASH-3`…`DASH-6`, `DASH-11`) and a leaf story `DASH-7`;
  tickets without a parent (`DASH-8`, `DASH-9`, `DASH-10`, `DASH-12`); a
  review, a draft, a schedule.
- `gateway` (prefix `GW`): its own three-state workflow.
- `runtime/runs.jsonl`: a working run (`DASH-6`, written twice) and a blocked
  one (`DASH-11`).
- `runtime/inbox.json`: a `state_removed` notice for `DASH-12`, and one for
  `DASH-99`, a ticket that was deleted.
