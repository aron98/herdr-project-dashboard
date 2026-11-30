# S4: omac sandboxing

**Question:** can omac-herdr start an agent non-interactively with a working
directory, model and task, and can the sandboxed agent reach the engine?
(Spec Q2, §7.9.)

**Setup:** read `omac-herdr`'s launcher (`plugin/launch.py`) and ran
`omac-herdr start claude-code --workdir <repo> --dry-run`. No sandboxed agent
was started.

## Results

| Need | Result |
|---|---|
| Non-interactive start in a directory | ✓ `omac-herdr start <claude-code\|opencode> --workdir <dir> [--profile <p>]`. Detects herdr-core (`frontend: core`) and runs `omac start <harness> -- …` |
| Task | ✗ no public option. Tasks are passed only for omac-herdr's own helper agents (`--child`). **Workaround:** the profile's `task = "send"`, so the engine types the task in with `hc send` once the agent is idle |
| Model | ✗ not per launch; harness arguments come from omac-herdr's config and profile |
| Agent reaches the engine | Network access from the sandbox goes through omac's approval prompts. omac-herdr's own hooks reach their sidecar through omac's **facade** (`$OMAC_HERDR_BRIDGE_BASE`, header `X-Omac-Facade-Token`) |
| Labels | omac-herdr runs inside the terminal herdr-core started, so the engine's `--label board.*` stay on that terminal |

## Consequences for the spec

- `sandbox = "omac"` is feasible with three pieces of work:
  1. omac-herdr: an option to pass extra harness arguments (for `--model`).
  2. Task delivery `send` for omac profiles.
  3. A small **omac skill with a sidecar** (`board-bridge`) that forwards
     `board submit`, `board review submit`, `board ticket new` and
     `board draft submit` to the engine and holds the run token outside the
     sandbox. Same pattern as omac-herdr's herdr-bridge.
- Until then, §7.9's rule stays: omac profiles are rejected at validation.
