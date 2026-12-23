# Fixture: Claude Code's screens at a usage limit

What Claude Code 2.1.355 draws, for the limit detection of §7.11
(`packages/core/accounts/limits.test.ts`, `packages/engine/dispatch/handoff.test.ts`).
The tests read every file here, so a new screen only needs to be added.

- `limit/`: a limit stands. The test takes the expected reason from the name:
  one that ends in `rate` is a 429, one with `weekly` a weekly limit, one with
  `opus` the Opus limit, any other the 5-hour limit.
- `none/`: no limit stands: the agent quotes, prints or writes the message, a
  prompt quotes it, the session went on after it, or there was none.

Captured on 2026-12-22 with `tmux capture-pane -p` from Claude Code running
against a local stub of the Messages API, which scripts the agent's replies
and then answers 429 with the `anthropic-ratelimit-unified-*` headers of a
5-hour, weekly or Opus limit, or without them for a plain 429. Each had its own
empty home and config folder, a made-up token, `TZ=Europe/Berlin`, and
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` for the task list. The working folder is
replaced by `~/work`, session ids by zeros and the stub's port is left out;
nothing else is changed, blank lines included. `tiny-with-history` and
`tiny-weekly` include the terminal's history.

When a new version of Claude Code draws a limit differently, add its screen
here first.
