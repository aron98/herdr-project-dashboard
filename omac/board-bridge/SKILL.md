---
name: board-bridge
description: >-
  The board commands of the Herdr Project Dashboard inside an omac sandbox.
  Use it in an agent run the board engine started, whenever its task says to
  run board submit, board review submit, board draft submit,
  board ticket new --discovered-from, board ticket show,
  board permissions request or board chat reply: finish an implementation,
  submit a review or a draft, report a newly found problem as a ticket, read a
  ticket, ask for more permission sets, or answer in a project chat and read
  its project.
license: MIT
compatibility: >-
  omac with sidecar approvals; Bun to build the binary (install/install.sh).
  Needs no network access from the sandbox: calls go through omac's facade.
---

# board-bridge

You are an agent run of the Herdr Project Dashboard, working in an omac
sandbox. The sandbox can't reach the board engine, so its `board` commands
go through this skill: the sidecar outside the sandbox holds your run's
token and forwards your calls. You never see that token, and you don't need
one.

## Running `board`

Run `scripts/board` in this skill's folder, with the same arguments as the
`board` your task names. For example, with this skill in
`~/.claude/skills/board-bridge`:

```sh
~/.claude/skills/board-bridge/scripts/board submit DASH-42 --summary "Add the export button"
```

If `board` on your `PATH` fails to reach the engine, use this one instead.

| Command | What it does |
|---|---|
| `board submit <KEY> --summary "<one line>"` | Finish an implementation run: the ticket moves on to review |
| `board review submit <KEY> --file "$TMPDIR/review.json"` | Submit a review (the JSON your task shows) |
| `board draft submit --file "$TMPDIR/draft.json"` | Submit a planning run's draft, or a proposal of a project chat |
| `board ticket new [<project>] --discovered-from <KEY> --title <text> [--type <task\|bug\|…>] [--body <text> \| --body-file <path>] [--label <a,b>] [--priority <1-4>] [--risk <low\|medium\|high>] [--permission <set,…> --reason "<why>"]` | Report a problem you found that is outside your ticket; it goes to triage |
| `board ticket show <KEY>` | Read a ticket |
| `board permissions request <set>… --reason "<why>"` | In an implementation run: ask for permission sets for your ticket. Commit first: unless you have them already, it ends your run, and a new run continues once they are approved |

In a project chat, and only there, these work too:

| Command | What it does |
|---|---|
| `board chat reply "<text>"` or `--file <path>` | Answer the person in the chat |
| `board ticket list <project> [--status <s,…>] [--type <t,…>] [--query <words>]` | The project's tickets |
| `board ticket show <KEY> --runs --history` | A ticket with its runs and its state changes |
| `board inbox --project <project>` | What waits for the person |
| `board draft show <id>` | A draft of the project |
| `board workflow show <project>` | Its states and transitions |
| `board schedule list <project>`, `board schedule show <project> <id>` | Its recurring tickets |

Add `--json` to print the engine's answer as JSON. Only these commands work;
any other `board` command, and any other request to the sidecar, is refused
with `bridge_refused`.

## Calling the sidecar directly

The commands above are the way to go. If the binary is missing, the same
calls work with `curl`; the paths are the engine's API:

```sh
curl -sS -X POST -H "X-Omac-Facade-Token: $OMAC_FACADE_TOKEN" \
  -H "Content-Type: application/json" -d '{"summary":"Add the export button"}' \
  "$OMAC_BOARD_BRIDGE_BASE/v1/tickets/DASH-42/submit"
```

| Method and path | Body |
|---|---|
| `GET /status` | none: `{ ok, run, ready, problem }` |
| `GET /v1/tickets/<KEY>` | none |
| `POST /v1/tickets/<KEY>/submit` | `{ "summary": "…" }` |
| `POST /v1/tickets/<KEY>/reviews` | the review JSON |
| `POST /v1/projects/<project>/tickets` | ticket fields with `"discovered_from": "<KEY>"` |
| `POST /v1/tickets/<KEY>/permissions/request` | `{ "sets": ["…"], "reason": "…" }` |
| `POST /v1/drafts` | the draft JSON, `{ "tickets": [ … ] }`, in a chat with its `title` |

In a project chat also `POST /v1/chats/<chat>/replies` with `{ "text": "…" }`
(`$BOARD_CHAT` is the chat's id), and, without a body, `GET` of
`/v1/projects/<project>`, its `/board`, `/tickets`, `/workflow`, `/schedules`
and `/schedules/<id>`, `/v1/tickets/<KEY>/runs`, `/history` and
`/transitions`, `/v1/inbox?project=<project>` and `/v1/drafts/<id>`.

## When it fails

- `bridge_unavailable`: the sidecar couldn't get your run's token from the
  engine; the message says why. Tell the person in your terminal.
- `bridge_refused`: not one of the operations above.
- `run_token_refused`: your run may not do this, such as reading another
  project, or a chat's commands in another run.
- Any other error comes from the engine (for example `transition_rejected`
  when there are no commits to submit). Read its message and fix the cause.

## Setting it up (for the person)

```sh
cd omac/board-bridge && install/install.sh   # builds bin/board-bridge with Bun
# copy the folder to the harness's own skills folder, ~/.claude/skills/board-bridge
# or ~/.config/opencode/skills/board-bridge, then
omac register board-bridge
```

Not to `~/.agents/skills`: OpenCode 2.1 and newer loads no skills from there
in a run's sandbox, which opens this skill's folder but not `~/.agents`.

The board engine starts sandboxed runs with `omac-herdr start` and puts
`BOARD_URL`, `BOARD_RUN` and a one-time `BOARD_BRIDGE_CODE` in the run's
environment, never the run token (spec §7.9).
