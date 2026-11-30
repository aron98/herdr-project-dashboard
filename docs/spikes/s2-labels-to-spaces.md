# S2: Labels create spaces and tabs

**Question:** does a terminal started on another machine with
`herdr.space`/`herdr.tab` labels show up in the Herdr app in its own space
and tab? (Spec Q3, §7.6.)

**Setup:** from the laptop,
`hc run --on server --bg --no-parent --keep --label herdr.space=board-spike --label herdr.tab=SPIKE-2 -- <fake agent>`.
The fake agent reports status with OSC 7501
(`ESC ]7501;state=working:app=fake-agent ESC \`), then blocks on a question.

## Results

- ✓ A new space `server/board-spike` with tab `server/SPIKE-2` appeared under
  `server` in the sidebar within seconds.
- ✓ The agent showed under **Needs you** with status `blocked` and app
  `fake-agent`, and the app posted its own "s2agent needs you" toast.
- The space is named after the folder (the user's home folder name) and the tab after its
  number (`1`). `herdr-app do space.rename` and `tab.rename` work on these ids
  (`dash (board)`, `SPIKE-2 fake`).
- Answering: `hc send` refuses while the agent is blocked unless `--force`,
  and wraps the text as `<hc from="…">y</hc>` (herdr-core's notes).
- `space.close` removed the space; the terminal then finished and was removed
  with `hc rm`.

## Consequences for the spec

- §7.6 is confirmed: labels are enough to get a space per project and a tab
  per ticket, **in a Herdr app that is connected to that machine**.
- Names: the engine can't run `herdr-app` (it may be on another node). The
  board mod renames the spaces and tabs it finds (`space.rename`,
  `tab.rename`) to the project name and ticket key.
- Typing into an agent: `hc send` adds `<hc from=…>` tags. For answers that
  must arrive verbatim, use `hc keys`, or set `notes = false` in herdr-core's
  config on the control node (it also stops notes, see S3).
