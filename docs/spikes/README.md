# Spikes

Short experiments that answer open technical questions before the code depends
on them. S1–S6 were run for milestone M0 on 2026-11-30, with the Herdr app
on macOS, herdr-core 0.1.22 on the laptop, on a Linux server (`server`, Ubuntu 22.04) and in a
throwaway worker container on `server`. Later spikes give their own setup in
their note.

| Spike | Question | Answer | Note |
|---|---|---|---|
| S1 | Can mods talk to the engine over HTTP, long-poll, stream? | **Yes**, with limits: ~30 s client timeout, no streaming `fetch`, WebSocket without custom headers | [s1-mod-http.md](s1-mod-http.md) |
| S2 | Do `herdr.space`/`herdr.tab` labels on a remote terminal create a space and tab in the app? | **Yes** | [s2-labels-to-spaces.md](s2-labels-to-spaces.md) |
| S3 | What do `hc events` and `hc ls` give us? | Everything the engine needs, across machines. **Runs must start with `--no-parent`.** | [s3-events.md](s3-events.md) |
| S4 | Can omac-herdr start agents non-interactively, with task and model, and reach the engine? | **Partly**: start yes, task via `send`, model and engine access need work | [s4-omac.md](s4-omac.md) |
| S5 | Does a pulse drawer with `peek` and a Dock badge work? | **Yes**; place it on the `main` block, peek ≥ 66 px | [s5-pulse-drawer.md](s5-pulse-drawer.md) |
| S6 | Can a client reach a worker through the control node? | **Yes, two ways**: hc relays `read`, `send`, `get` and `attach` through the control node (not `ls`, `events`, `run`, or the Herdr app); the native path with SSH `ProxyJump` works fully, including the Herdr app. | [s6-relay-and-jump.md](s6-relay-and-jump.md) |
| S7 | How can omac-herdr start OpenCode's interactive interface with a chosen model inside omac? | **Through omac-herdr's OpenCode plugin**: the TUI has no `--model`, and `mini` has no `--auto`. A plugin's `agent.transform` setting the primary agents' model works, including inside omac's sandbox (tested with the model in an environment variable). The proposed path from omac-herdr's sidecar to the plugin is untested | [s7-opencode-model.md](s7-opencode-model.md) (2026-12-08, OpenCode v2.3.2, omac 0.14.0) |
