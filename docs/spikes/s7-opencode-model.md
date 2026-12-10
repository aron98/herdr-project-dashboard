# S7: Choosing OpenCode's model inside omac

**Question:** how can omac-herdr start OpenCode's **interactive** interface
with a chosen model, inside omac's sandbox, in a safe and supported way?
(Spec §7.9; issue #78; omac-herdr PR #8, whose review found that OpenCode's
top-level command has no `--model`.)

**Setup:** run on 2026-12-08 on macOS with OpenCode v2.3.2, omac 0.14.0 and
omac-herdr at `main` (before PR #8). Every experiment used its own `HOME`,
`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME`
under a temporary folder (`$TMP`). Each one ran on a private server
(`opencode serve --port 47811`) or on a background service on a pinned port.
The temp data folder held only the one provider entry copied from the person's
`auth.json`, and the temp folder was deleted at the end. The temp config
disabled OpenCode's free `opencode` provider and set
`"model": "<provider>/<model-a>"` as the default. Each run used one one-line
prompt ("Reply with the single word PONG."). The TUI ran in a pseudo-terminal
driven by a small script, either with `--prompt` or with the task typed in
after start (as the engine's `task = "send"` does). The model a message
actually used was read back with
`GET /api/session/<id>/message`, which records `"model": {"providerID", "id"}` on
every assistant message. Provider and model names are replaced by placeholders
here (`<provider>/<model-a>` is the configured default, `<model-b>` and up are
the chosen ones).

## How OpenCode v2 and omac fit together

From `opencode --help` (v2.3.2) and omac's source
(`internal/cli/opencode_v2_service.go`, `opencode_discovery.go`):

- `opencode [<directory>]` (the full TUI) takes `--standalone`, `--server`,
  `--auto`, `--continue`, `--session <id>` ("continue, or create if it does not
  exist") and `--prompt`. It has **no `--model`**. `opencode run` and
  `opencode mini` have `--model`.
- The TUI talks to a **background service** (`opencode serve --service`),
  started on demand by the first client. Its API is protected by HTTP Basic
  authentication (`opencode:<password>`). OpenCode 2.x generates the password
  and writes it, with the URL and pid, to `$XDG_STATE_HOME/opencode/service.json`:
  `curl http://127.0.0.1:47811/api/info` → `401 {"_tag":"UnauthorizedError"}`.
  `opencode api` needs `OPENCODE_PASSWORD`.
- Under `omac start opencode`, omac pins that service to a free loopback port
  for each launch (granted with `--open-port`). It sets `XDG_STATE_HOME` to a
  per-launch folder and `OPENCODE_CONFIG_DIR` to a per-launch folder whose
  entries are symlinks to the host's `~/.config/opencode/*`, plus a
  `service.json` with the port. So **the service runs inside the sandbox**. It
  only exists once the TUI has started it, and its password is in a file the
  sandboxed agent can read.
- omac copies the host's `~/.local/state/opencode/model.json` (recent models)
  into the session and back.
- For OpenCode ≥ 2.1 omac leaves project config discovery on, so the
  workdir's `opencode.json` and `.opencode/` are read.
- omac's sandbox environment is an allowlist per profile, and it strips
  `OPENCODE_CONFIG*` (omac-herdr SPEC §4.3).

## Results

| Mechanism | Works? | Usable from omac-herdr? |
|---|---|---|
| Baseline: TUI, new session | Uses the config's `model` | n/a |
| 1. Create the session through the API with a model, then start the TUI with `--session <id>` | ✓ | ✗ The service only exists inside the sandbox, after start |
| 2. Model-only `opencode.json` in the workdir | ✓ beats global config and `OPENCODE_CONFIG_DIR` | Possible, but writes into the worktree |
| 3a. `model.json` (recent models) | ✗ config `model` wins | n/a |
| 3b. `opencode mini --model` | ✓ | ✗ `mini` has no `--auto` |
| 3c. Environment variable | ✗ none exists | n/a |
| 3d. `opencode run --model --session <id>` with no message, to create the session | ✗ "You must provide a message" | n/a |
| 3e. Plugin: `ctx.model.transform` → `default.set` | Accepted, but config `model` wins | n/a |
| 3f. Plugin: `ctx.agent.transform` → `update("build", a => a.model = …)` | ✓, also **inside omac's sandbox** | ✓ (recommended) |

### Baseline

```sh
opencode --server http://127.0.0.1:47811 --session ses_spikeB1 --prompt "Reply with the single word PONG."
# assistant message: "model": {"id": "<model-a>", "providerID": "<provider>"}
```

The same happens when the task is typed in instead of passed with `--prompt`
(session `ses_spikeC2`).

### 1. Session created through the API

```sh
curl -u opencode:$PW -H 'content-type: application/json' -X POST http://127.0.0.1:47811/api/session \
  -d '{"id":"ses_spikeA1","model":{"providerID":"<provider>","id":"<model-b>"},"location":{"directory":"'$TMP/work'"}}'
# {"data":{"id":"ses_spikeA1",...,"model":{"id":"<model-b>","providerID":"<provider>","variant":"default"},...}}
OPENCODE_PASSWORD=$PW opencode --server http://127.0.0.1:47811 --session ses_spikeA1 --prompt "Reply with the single word PONG."
# assistant message: "model": {"id": "<model-b>", ...}; the TUI footer shows "Build · <model-b>"
```

The same worked with the task typed in (session `ses_spikeD1`, `<model-c>`).
Reopening a session in the full TUI keeps its stored model (`ses_spikeG1`
below). `POST /api/session` also takes the session's ID, agent and
**`permissions`**.

**Under omac this can't be used.** omac-herdr runs on the host and `exec`s
`omac start`. The service it would have to call is started later, inside the
sandbox, by the TUI itself, on a port and with a password omac chooses for
that launch. Starting the TUI with `--standalone` (a private server in the TUI
process) leaves nothing to call at all. Under the bare kernel sandbox,
`--standalone` failed outright (`Error: Transport: EPERM`): it needs a
loopback port that isn't granted.

### 2. Model-only `opencode.json` in the workdir

```sh
echo '{"$schema":"https://opencode.ai/config.json","model":"<provider>/<model-d>"}' > $TMP/work/opencode.json
opencode --server … reload        # a running server caches config; a fresh service reads it at start
opencode --server … debug config  # lists: global opencode.json (<model-a>), global dir, $TMP/work/opencode.json (<model-d>)
# new session ses_spikeE1, task typed in → "model": {"id": "<model-d>", ...}
```

With `OPENCODE_CONFIG_DIR` set (as omac does) the global config folder is
replaced by that folder, and the project file is still loaded after it, so
its `model` wins (`ses_spikeF1`).

**Permissions:** the same project file with
`"permission": {"bash": "allow", "edit": "allow"}` overrode
`"bash": "ask"` in `OPENCODE_CONFIG_DIR`. The agent ran `echo spike-ok` with no
permission request (`GET …/permission` → `{"data":[]}`). That is OpenCode's
existing behaviour, not something this mechanism adds: the workdir is always
agent-writable. Even without it, the agent can read the service password, and the API
offers `PATCH /api/experimental/config` (listed in `/openapi.json`, not
tried). Under omac,
OpenCode's permissions are not a security boundary; omac's sandbox is (and
omac-herdr starts OpenCode with `--auto` anyway). So a model-only file
doesn't loosen anything, as long as omac-herdr writes exactly
`{"model": …}` and never merges with an existing file.

It is still a poor fit:
- It writes into the worktree. The agent may commit it, and it collides with a
  repository's own `opencode.json` or `.opencode/`. Overwriting that file
  changes the project's config; skipping it leaves the model unset.
- Removing it when the agent stops is unreliable: the agent's resume runs
  later, and the agent can edit it in between.

### 3. Other mechanisms

**a. `model.json`.** With
`{"recent":[{"providerID":"<provider>","modelID":"<model-e>"}]}` in
`$XDG_STATE_HOME/opencode/model.json`, a new session still used `<model-a>`,
both with `--prompt` (`ses_spikeC1`) and with the task typed in
(`ses_spikeC2`). The config's `model` wins, so omac's copying of `model.json`
doesn't decide the model either.

**b. `opencode mini --model`.** `mini` is OpenCode's minimal interactive
interface:

```sh
opencode --server … mini --session ses_spikeG1 --model <provider>/<model-e>
# task typed in → "model": {"id": "<model-e>", ...}; footer "Build · <model-e> · <provider>"
opencode --server … mini --auto --model <provider>/<model-e>
# prints mini's usage text and exits: mini has no --auto
```

omac-herdr starts OpenCode with `--auto` (omac is the boundary), so `mini`
would stop at every permission request. It is also a different interface from
the one herdr's OpenCode detection and omac-herdr's tests know. Not
recommended.

**c. Environment variables.** The binary's strings list `OPENCODE_*`
variables (`strings … | grep -oE 'OPENCODE_[A-Z0-9_]+'`). None selects a
model. `OPENCODE_CLI_CONFIG_CONTENT` (not matched by omac's `OPENCODE_CONFIG*`
strip) is the TUI's `cli.json`. Its published schema
(`https://opencode.ai/v2/cli.json`) has only `theme`, `keybinds`, `plugins`,
`mini`, `session` and other display settings, and no model. Besides, a new
variable would have to pass omac's per-profile environment allowlist.

**d. `opencode run` to create the session.**
`opencode run --model <provider>/<model-e> --session ses_spikeH1 </dev/null`
→ `Error: You must provide a message`, and no session is created.

**e./f. A plugin.** OpenCode v2 plugins (`export default { id, setup(ctx) }`,
as omac-herdr's `hooks/opencode-herdr-bridge.js` already is) run inside the
service. Their `ctx` has `agent`, `model`, `session`, `event` and more. The
typed API is published as `@opencode/plugin` 2.3.2 (the same version as the
CLI). `dist/promise/agent.d.ts` declares
`AgentEditor.update(id, update: (agent) => void)` behind `agent.transform`,
and `ModelEditor.default.set(providerID, modelID)` sits behind
`model.transform`. The website's plugin-authoring page returned 404 when
checked, so the package's types are the reference.

- `ctx.session.switchModel` on `session.created`: the switch happened (a
  `model-switched` to `<model-b>`). But the TUI, which created the session,
  switched it back to its own choice (`<model-a>`) with the first prompt
  (`ses_spikeI1`). The TUI only adopts a session's model when it attaches to a
  session that already exists.
- `ctx.model.transform((t) => t.default.set("<provider>", "<model-b>"))`: accepted
  (`t.default.get()` → `{"providerID":…,"modelID":"<model-b>"}`), but
  `GET /api/model/default` and new sessions still used the config's `model`
  (`ses_spikeJ1`).
- `ctx.agent.transform((t) => t.update("build", (a) => { a.model = { providerID, id } }))`:
  **works.** A new session created by the TUI, with the task typed in, used
  `<model-b>` and no `model-switched` events (`ses_spikeK1`).

**Inside omac's sandbox.** `omac sandbox run` (omac's kernel sandbox, without
sidecars or approval prompts) mimicked `omac start`'s topology: a
`service.json` with a pinned port, the background service, and only that port
granted:

```sh
echo '{"port":47820}' > $XDG_CONFIG_HOME/opencode/service.json
SPIKE_MODEL=<provider>/<model-b> omac sandbox run --workdir-access write --allow $TMP --read <opencode install> \
  --open-port 47820 --allow-env SPIKE_MODEL --allow-env HOME --allow-env XDG_CONFIG_HOME --allow-env XDG_DATA_HOME \
  --allow-env XDG_STATE_HOME --allow-env XDG_CACHE_HOME --allow-domain <provider API host> --allow-domain models.dev \
  -- opencode --session ses_spikeL1
# "Starting background server..."; plugin log: build -> {"providerID":"<provider>","id":"<model-b>"}
# task typed in → footer "Build · <model-b>", reply "PONG"
# service.json: {"url":"http://127.0.0.1:47820","pid":…,"password":"…"}  (written inside the sandbox)
# GET /api/session/ses_spikeL1/message → "model":{"id":"<model-b>",...}
```

The service process was reparented to pid 1 (`opencode.exe serve --service`)
and kept running after the TUI exited; `opencode service stop` ended it. Here
the plugin read the model from an environment variable allowed with
`--allow-env`. Under `omac start` it would get it from omac-herdr's sidecar
instead (below). `omac start` itself (with sidecars and approvals) wasn't run,
because it can prompt the person.

## Recommendation for omac-herdr's `--harness-arg`

> **Superseded by D87.** omac-herdr 0.5.0 shipped dedicated `--model` and
> `--effort` options instead of `--harness-arg`. The OpenCode route below (the
> sidecar and the plugin's `setup()`) is what it uses; the effort sets the
> model's variant. See spec §7.9 and §12.1.

Keep `--harness-arg --model <provider/model>` as the interface for both
harnesses (spec §7.9's command line stays as it is), but **for OpenCode don't
put it on OpenCode's command line**:

1. The launcher validates the value as it does for Claude Code (the PR #8
   allowlist: `--model` once, value starting with an alphanumeric). It also
   requires the `provider/model` form, with an optional `#variant`. It stores
   the value in the host record (for resume) and in the launcher's
   environment as, for example, `OMAC_HERDR_MODEL`.
2. `skill/omac-herdr/omac.yaml` adds `OMAC_HERDR_MODEL` to `env_passthrough`,
   so only the host-side sidecar sees it. The sidecar validates it again and
   reports it, for example as `"model"` in `GET /status` (already
   `approval: none`), or a new `GET /launch` with `approval: none`.
3. `hooks/opencode-herdr-bridge.js`, in `setup(ctx)`, fetches that value from
   the sidecar through the facade **before** it returns. If a model is set, it
   calls
   `ctx.agent.transform((t) => { for (const a of t.list()) if (a.mode === "primary") t.update(a.id, (x) => { x.model = ref }) })`,
   so switching agents with Tab keeps the model. With no model, or when the
   sidecar can't be reached, it does nothing and OpenCode uses the person's
   default.
4. On resume (`omac continue opencode -s <id>`) the session already holds its
   model. The plugin applies the stored value again, so new sessions in that
   TUI match.

Why this one:
- It uses only supported, typed OpenCode API and channels omac-herdr already
  has (`env_passthrough`, the facade, its installed plugin). It needs no omac
  change and no new environment variable inside the sandbox.
- It writes nothing into the worktree or the person's config.
- Safety: the model reaches the sandbox only as a value. The plugin is
  agent-writable and therefore untrusted (threat S7 in
  [omac-herdr's SPEC](https://github.com/aron98/omac-herdr/blob/main/SPEC.md)), but the worst
  a tampered plugin can do is ignore or change the model, which the agent
  could do anyway by switching models in the TUI. The model was never a
  security property. Permissions are unchanged: the transform touches only
  `model`.

If omac-herdr prefers not to depend on the plugin, the fallback is a
model-only `opencode.json` written into the workdir (mechanism 2). It needs
the safeguards listed there and is clearly worse.

Until one of these lands, `HARNESS_ARG_ALLOWLIST["opencode"]` stays empty, as
PR #8 left it, and omac-herdr refuses `--harness-arg` for OpenCode. Spec §7.9
doesn't cover that case yet: its validation only rejects omac profiles when
omac-herdr is missing or too old. **Proposal for M12.3** (a spec change with a
decision row, not decided here): the engine's profile validation also rejects
a model for an omac OpenCode profile while the installed omac-herdr doesn't
support it, with a message naming the omac-herdr version that does.

## Open risks

- **Timing (untested).** Every test passed the model synchronously, in an
  environment variable; the sidecar path recommended above was not run. With the sidecar, `setup(ctx)` must finish the fetch before the
  TUI first loads agents. Verify that OpenCode awaits `setup`, and keep the
  fetch timeout short (1–2 s). Validation in M12.3.
- **Plugin API stability.** `@opencode/plugin` v2 is new and its website page
  was missing. The `agent.transform`/`update` signature could change between
  OpenCode versions. omac-herdr's `doctor` should check the OpenCode version,
  and the plugin should catch errors and fall back to the default model.
- **Agents that set their own `model`.** An agent defined with a `model` in the
  person's or the project's config is overridden by the transform. That is
  intended, but it surprises a project that pins a model per agent.
  Subagents (`mode: "subagent"`) keep theirs.
- **Agent-controlled config.** The agent can change its model, or loosen
  OpenCode's permissions, through the workdir's `opencode.json` or the
  service's API (it can read the password). This holds with or without this
  feature; omac's sandbox remains the boundary.
- **`omac start` itself** was not run (it may show approval prompts). The
  topology was reproduced with `omac sandbox run`, and the rest is reasoned
  from omac's source. M12.3 should check it end to end on a real
  `omac-herdr start opencode`.
- **omac's `model.json` copy** writes the session's recent models back to the
  host when the agent exits. A pinned model therefore shows up in the person's
  recent list, which is harmless.
