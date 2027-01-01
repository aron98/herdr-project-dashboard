# Prompts

Built-in prompt templates (§7.7, §12.3), one per run kind. A profile picks
one with `prompt = "builtin:<name>"`; a profile without `prompt` gets the one
for its run's kind. They are embedded in the engine
(`packages/engine/dispatch/prompts.ts`).

| Template | Run |
|---|---|
| [`implement.md`](implement.md) | An implementation or rework run |
| [`review.md`](review.md) | An agent review run (§8.2) |
| [`plan.md`](plan.md) | A planning run (§9.1) |
| [`chat.md`](chat.md) | A chat run (§9.3) |

## Placeholders

| Placeholder | Value |
|---|---|
| `{{ticket.key}}` | The ticket's key, `DASH-42`; empty for a planning or chat run |
| `{{ticket.title}}` | The ticket's title, on one line; empty for a planning or chat run |
| `{{ticket.file}}` | The run's task file in the worktree: `.board/ticket.md`, or `.board/request.md` (the person's prompt) for a planning run, or `.board/chat.md` (the chat's title and history) for a chat run |
| `{{project.name}}` | The project's name |
| `{{review.findings}}` | The latest review's findings and unmet criteria, as a section with its own heading; empty on a first run |
| `{{human.comment}}` | The person's comment from "Request changes", as a section with its own heading; empty otherwise |
| `{{handoff}}` | The hand-off note of a run that took over from one that stopped at a usage limit (§7.11): the account and model it used, and where its work is; as a section with its own heading; empty otherwise |
| `{{pr.fix}}` | The pull request's latest fix request (spec §8.5): the failing required checks with their output and logs, or the rebase onto `origin/<base_branch>` to make, as a section with its own heading; only while it is newer than the latest review and decision, empty otherwise |
| `{{permissions}}` | The run's permission sets (spec §7.12) with what each adds, what it can't do and, for an implementation run, how to ask for more, as a section with its own heading |
| `{{elevation}}` | For a run that continues one which ended to ask for more permission sets: which it was granted, and that the earlier run's work is in the worktree, as a section with its own heading; empty otherwise |
| `{{board.submit}}` | The exact submit command: `board submit <KEY> --summary "<one line>"`, `board review submit <KEY> --file "$TMPDIR/review.json"` or `board draft submit --file "$TMPDIR/draft.json"` (for a chat run too) |

Spaces inside the braces are allowed (`{{ ticket.key }}`). An unknown
placeholder is an error when the template is loaded. Values are put in once:
a ticket title that contains `{{…}}` stays text. Blank lines left by empty
values collapse to one.
