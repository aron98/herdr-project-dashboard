# Recorded and constructed `hc` output

- `events-local.jsonl`, and the entries of `calls.json` not listed below:
  **recorded** from herdr-core 0.1.22 over `hc connect` on 2026-12-01, with a
  fake agent on the control node. Paths, names and ids are neutralised.
- **Constructed, not recorded** (no worker machine was available; they follow
  `hc schema` and spikes S3 and S6): `events-remote.constructed.jsonl` (the local
  recording with the terminal moved to `server/t7c`), and in `calls.json`
  `terminal.run.remote`, the machine name in `terminal.run.machine_unknown`,
  the `server/t7c` terminal and the machines in `terminal.list`, and all of
  `machine.list`.

Recording against real workers is milestone M5.9 (#52).
