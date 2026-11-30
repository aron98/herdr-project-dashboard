# S5: Pulse drawer

**Question:** does a floating drawer with `peek`, plus a Dock badge, work for
the pulse? (Spec §3.1.)

**Setup:** a throwaway mod (`spike-pulse`) with three fake projects, in a
clone of the `main` layout (`spike-pulse`) with a floating block on the right
edge, `peek` set.

## Results

- ✓ The floating block renders as a drawer; `placement()` reports
  `edge: right, vertical: true`, so rows can be mirrored to keep the dot and
  `⚑ n` on the visible edge.
- On the **root** node, the drawer covered the tab bar's Files and Changes
  buttons. On the **`main`** node (the active tab's block) it sits below the
  tab bar.
- With `peek: 52` the `⚑` glyph was cut off; **`peek: 66`** shows `⚑ n` and the
  status dot.
- `setBadge("8")` set the Dock badge; `close()` clears it when the layout is
  switched away.
- Not verified: how the hover-out feels. The layout `spike-pulse` is left
  installed for a manual try (`ctrl-shift-l` cycles layouts).

## Consequences for the spec

- §3.1: the drawer floats on the tab area (`main`), right edge, `peek` about
  66 px; the peeking part shows `⚑ n` and a status dot per project.
- Installing the pulse means adding a floating block to the person's layout.
  Shipped layouts are read-only, so `board mods install` must work on a
  personal layout (clone `main` if the person uses it, after asking).
