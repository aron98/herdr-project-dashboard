# Herdr Project Dashboard: Specification

| | |
|---|---|
| Status | Draft for review |
| Version | 0.4 |
| Date | 2026-11-30 |
| Companion documents | [Implementation plan](implementation-plan.md), [Decision log](decisions.md) |

Keywords **must**, **should** and **may** follow RFC 2119.

---

## 1. Purpose

Show the status of every project at a glance and manage its work items (epics,
stories, tasks, bugs and their dependencies) inside the
[Herdr desktop app](https://herdr.dev). Coding agents pick up work where the
workflow allows it, an adversarial agent reviews their output, and a human
reviews based on risk.

The guiding rule: **the person sees the state of a project instead of reading
about it.** Nothing in the default views requires reading a summary longer
than one line.

A ticket describes a piece of work. It is not an agent. Many tickets are never
touched by an agent.

### 1.1 Goals

- G1. One glance tells, for every project: progress, what waits on the person,
  what agents are doing, and what is blocked.
- G2. A kanban board with configurable columns (workflow states) and swimlanes
  per parent story.
- G3. A configurable workflow graph. Each transition says who may take it
  (human, agent, system) and under which conditions.
- G4. Agents are dispatched automatically and in dependency order, on the
  node the ticket asks for, optionally sandboxed (omac).
- G5. Agent review is always adversarial. Human review is based on risk.
- G6. Agents can create tickets: breakdowns that a human accepts, and
  discoveries that go to Triage.
- G7. Scheduled tickets: recurring, deferred and due.
- G8. Works across a graph of nodes (§4.3): one control node runs the engine,
  worker nodes run agents, and clients only need to reach the control node.
- G9. Agents can be reached natively from the Herdr app, and from the board
  through the engine (§7.10).
- G10. A web board offers the same views in a browser, including on a phone
  (§3.4).

### 1.2 Non-goals

- Syncing with trackers other than GitHub's issues (Jira, GitLab,
  Bitbucket, Forgejo). Tickets are local; a project on GitHub may be linked
  to its repository's issues (§14), and its tickets are then mirrored there
  (D116). A ticket's pull request is another matter: the board opens and
  follows it (§8.5), linked or not.
- Several people sharing one engine, permissions per person, or team
  features. **One engine serves one person.** Anyone who wants the dashboard
  runs their own engine on their own nodes.
- Being reachable from the public internet.
- Push notifications to phones when the web board isn't open.
- Time tracking, story points or sprint planning.

---

## 2. Glossary

| Term | Meaning |
|---|---|
| **Project** | A code repository plus its tickets, workflow and settings. Identified by a slug (`dash`) and a ticket key prefix (`DASH`). |
| **Ticket** | A work item: `epic`, `story`, `task` or `bug`. Key: `DASH-42`. |
| **Leaf ticket** | A ticket without children. Only leaf tickets count towards progress and only they are dispatched to agents. |
| **Workflow** | A directed graph of **states** (board columns) and **transitions**. |
| **Actor** | Who may take a transition: `human`, `agent` or `system` (the engine itself). |
| **Guard** | A condition that must hold for a transition, such as `deps_done`. |
| **Effect** | Something the engine does when a ticket enters a state, such as `dispatch` or `review`. |
| **Run** | One agent execution: an implementation or review run for one ticket, or a planning or chat run for a project. |
| **Chat** | A conversation of the person with an agent about one project's tickets, which reads the project and proposes tickets as drafts (§9.3). |
| **Agent profile** | Named configuration of how to start an agent: command, model, sandbox, prompt template. Who runs, not what the run may do. |
| **Permission set** | Named configuration of what a run may do: folders, network hosts, tools, secrets, push (§7.12). Every run gets `default` (implementation) or `readonly` (review, planning, chat). |
| **Elevation** | A set a ticket asks for that its project doesn't pre-approve; it needs the person's sign-off for each run (§7.12). |
| **Account** | A subscription or API account with a model provider, which runs use; the engine keeps a pool of them in a set order (§7.11). |
| **Tier** | How strong a model a ticket needs (`light`, `standard`, `strong`); mapped to a model for each provider (§7.11). |
| **Node** | A computer in the dashboard's topology, with one or more roles (§4.3). Named; `self` is the control node itself. |
| **Role** | What a node does: `control` (runs the engine), `worker` (runs agents), `client` (where the person looks). |
| **Node runtime** | The interface the engine uses to run commands and terminals on nodes. herdr-core (`hc`) is its implementation (§4.4). |
| **Engine** | The `board-engine` process: owns all state, serves the API, dispatches runs. |
| **Inbox item** | Something that waits on the person. |
| **Forge** | Where a project's repository is hosted and its pull requests live, such as GitHub (§8.6). |
| **Pull request** | Under `[integrate] mode = "pr"`, the one the engine keeps for a ticket's branch, which the ticket's life follows (§8.5). |
| **Fix request** | A failing required check or a conflict on a ticket's pull request, which sends it back for a rework run (§8.5). |
| **Linked project** | A project whose tickets are mirrored as issues of a GitHub repository (§14). |
| **Pulse** | The always-visible, at-a-glance status (edge drawer and Dock badge). |

---

## 3. User experience

### 3.1 Three levels of detail

```mermaid
flowchart LR
    P["Level 0: Pulse<br/>Dock badge + edge drawer<br/>(always visible)"] --> I["Level 1: Inbox<br/>everything that waits on you,<br/>across projects"]
    I --> B["Level 2: Board<br/>one project:<br/>columns × story swimlanes"]
    B --> T["Ticket dialog<br/>body, dependencies,<br/>review findings, runs"]
```

#### Level 0: Pulse

- The **Dock badge** shows the number of open inbox items (`setBadge`). It is
  cleared when there are none. While the engine can't be reached, refuses the
  token or isn't set up, it shows `?` instead of a count that may be stale;
  during a short reconnect it keeps the last count.
- The **pulse drawer** floats on the right edge of the tab area (a floating
  block with `peek` on the layout's `main` block, so it doesn't cover the tab
  bar; spike S5). About 66 px peek out: per project, the `⚑` count and a
  coloured dot. When hovered, it slides out and shows one row per project:

```
dash      ▓▓▓▓▓▓░░░░  58%   ⚑ 3   ● 2   ⛔ 1   ⏲ Mon 06:00
gateway   ▓▓▓▓▓▓▓▓▓░  91%   ⚑ 0   ● 0          ✓ idle
infra     ▓▓░░░░░░░░  20%   ⚑ 5   ● 1   ⛔ 3
```

| Column | Meaning |
|---|---|
| Progress bar and percentage | `done leaf tickets ÷ (all leaf tickets − cancelled)` |
| `⚑ n` | Open inbox items of this project |
| `● n` | Agent runs in progress |
| `⛔ n` | Tickets in an active state whose dependencies aren't done, or whose run is blocked |
| `⏲` | Next scheduled run (§10), if any |

The columns in detail (D38):
- A leaf ticket is one that no ticket names as its `parent`, whatever its
  type: an epic without children counts, a story with tasks doesn't. A
  cancelled child still makes its parent not a leaf. The percentage is
  rounded down, so 100% means every counted ticket is done; with no counted
  tickets there is none. A ticket in a state the workflow doesn't have counts
  as not done.
- `●` counts the project's unfinished runs (`starting`, `working`, `blocked`)
  of every kind: implementation, review and planning.
- `⛔` counts each ticket once. A dependency is done only in a `done` state, so
  a cancelled dependency still blocks, and so does a dependency on a key that
  names no ticket; the same rule holds everywhere, for `deps_done` and the
  dependency graph too. A ticket with a `blocked` run counts whatever its
  state, such as a review run that is blocked.
- `⏲` is the earliest next run of the project's enabled schedules.

- Above the rows, an **Inbox** row shows the total `⚑` count and a dot for
  the connection to the engine (grey when live, red when it can't be reached,
  with a short note why, naming the address it tried); clicking it opens the
  whole inbox. Its note also names the engine's update state and a client
  too old or too new for the engine (§4.6).
- With an account pool (§7.11), an **Accounts** row under the Inbox row
  shows each account marked after a usage limit and when it is available
  again (`⏸ company 15:00   ⏸ personal Fri 09:00`); without a marked
  account it isn't shown. Clicking it opens the settings view's Accounts
  page (the web board's Settings page, §3.4). A row's `●` runs don't change
  with the pool.
- Clicking a row opens that project's board as a tab (`board-view`). Clicking
  `⚑` opens the inbox (`board-inbox`) as a dialog, filtered to the project.
- The drawer's row colour is the project's most urgent state:
  blocked (`⛔` > 0) > needs you (`⚑` > 0) > working (`●` > 0) > idle, using
  the theme's `blocked`, `done`, `working` and `idle` colours.

#### Level 1: Inbox

A list of items, newest-relevant first (ranking in §11). Each item is one
line: glyph, ticket key, title, why it is here, and age.

| Kind | Glyph | When |
|---|---|---|
| `human_review` | `◐` | A ticket entered the human review state |
| `agent_blocked` | `⛔` | An agent run reports `blocked` (it is asking something) |
| `agent_stopped` | `✕` | A run ended without submitting, or failed |
| `state_removed` | `⇄` | A workflow change removed the ticket's state, so it moved to the first `todo` state or the one chosen in the workflow editor (§6.4; informational) |
| `integration_failed` | `⚠` | The ticket's branch didn't integrate cleanly, or its pull request couldn't be approved or set to merge, so it stays in `human_review` (§8.5) |
| `pr_closed` | `⊗` | The ticket's pull request was closed without merging, or deleted; an approved ticket goes back to human review (§8.5) |
| `pr_blocked` | `⧖` | The ticket's pull request can't merge: fix runs used up, or it waits for something the board can't do, such as an approval a rule asks for (§8.5) |
| `pr_failed` | `↯` | A step on the ticket's pull request failed (a push, opening it, posting a review) and is being tried again (§8.5), or waits for a node its forge is reached from (§8.6) |
| `pr_merged` | `⇲` | The ticket's pull request was merged, but the ticket can't follow it to `done`: it is cancelled, or it entered its state after the merge; or, under `merge`, a review's move merged its branch while the ticket was moved elsewhere. It stays where it is (informational, §8.5) |
| `review_exhausted` | `↻` | The review loop reached its round limit |
| `triage` | `＋` | An agent discovered a new ticket |
| `draft` | `✎` | A breakdown proposal is ready for acceptance |
| `due` | `⏰` | A due date is close and the ticket isn't done |
| `schedule_skipped` | `⏲` | A recurring run was skipped because the previous ticket is open |
| `auto_done` | `✓` | A ticket was closed without human review (informational; can be reopened) |
| `accounts_exhausted` | `⏸` | Runs, hand-offs or ready tickets wait because no account of the pool fits until the earliest reset (§7.11) |
| `elevation` | `⚿` | A ticket's next run, or a restart of its run, asks for permission sets its project doesn't pre-approve, and waits for the person's sign-off (§7.12) |
| `sync_conflict` | `⇋` | A field of the ticket was changed both on the board and on GitHub; it waits for the person's choice (§14.5) |
| `sync_refused` | `⊘` | A change from GitHub wasn't taken: made by someone not in `people`, or refused by the workflow or the ticket's rules; the issue got the board's value back (§14.5). Also: issues carrying one ticket's hidden line, which match nothing until the person fixes them (§14.3) |
| `sync_failed` | `⇣` | A project's issue sync fails (an unreachable or refusing GitHub, an invalid sync record) and is being tried again (§14.6) |
| `sync_unlinked` | `⊖` | The ticket's issue was deleted or transferred; the ticket stays, unlinked (§14.5; informational) |
| `update_available` | `⇡` | A newer release this engine doesn't install by itself (§4.6; informational) |
| `update_failed` | `↯` | A release was refused, checks kept failing, or an update was rolled back (§4.6) |
| `update_done` | `↥` | The engine runs a new version after an update (§4.6; informational) |

Actions per item:
- **Open**: opens the ticket dialog on the right tab; a `draft` item opens
  the draft view (below) in the same dialog. An update item has no ticket:
  it shows its details under the item instead (the versions, the reason,
  the command to run and, after a rollback across a migration, the branch),
  and the web board opens the Settings page, which shows the engine's
  update state. A `sync_failed` item has a project but no ticket: it opens
  the project's settings on its issue sync (§3.1 Settings view, §3.4). A
  `sync_conflict` item shows each waiting field with both values (the body
  as a diff) and **Keep board's** and **Take GitHub's** per field (§14.5).
  An item about a planning run (§9.1) has no ticket: it shows the run under
  the item (its prompt, state and node), and the web board's Open goes to
  Home's inbox filtered to the project. An item about a chat run (§9.3),
  such as its `agent_blocked`, opens the chat (the board mod's Chat, or the
  web board's Chat page on that chat, `?id=<id>`), which says the agent
  asks in its terminal and has Go to agent.
  An `accounts_exhausted` item has no ticket either: it shows
  under the item the earliest reset and what waits, each ticket's key and
  title and whether it waits to start or for a hand-off (§7.11), each
  opening its ticket, a waiting planning run with Cancel run, and a
  waiting chat (§9.3) with its title, opening the chat, and End chat; the web
  board's Open goes to the Settings page's Accounts section.
- **Go to agent**: opens the agent's terminal, natively or attached through
  the engine (§7.10), for `agent_blocked`.
- **Approve** and **Refuse**, for `elevation` (§7.12): the item lists each
  set that needs sign-off with its description and what it adds (hosts,
  folders, skills, secrets, push), who asked and their reason. Approve
  grants them to the ticket's next run only; Refuse removes them from the
  ticket, which then runs without them. Both ask first. Without a
  sandboxed profile the item says the set can't be granted and offers only
  Refuse. In the inbox mod they show under the selected item, with the keys
  `a` and `x`.
- **Accept**, for the `triage` item of a ticket that waits for the person
  to accept an outsider's text (§14.7; the item's `awaits_acceptance` says
  so). It doesn't ask first; a line beside it says that agents may read and
  run the ticket from then on. In the inbox mod it and a `sync_conflict`
  item's buttons show under the selected item, Accept with the key `a`.
  The selection stays on its item when others come or go; when the selected
  item itself went, the first `a` only names the ticket it would accept.
- **Restart**, **Take over** and **Cancel run** act on the item's run
  (§7.8): all three for an implementation run's `agent_stopped`, Take over
  and Cancel run for its `agent_blocked`, and only Cancel run for the item
  of any other run, a review run or a planning run (the engine restarts and
  takes over only implementation runs; the item's `run_kind` says which it
  is). A chat run's item offers none of the three: a chat is ended from the
  chat (End chat, §9.3). Restart and Take over need the ticket in an `active` state, so an
  implementation run's item whose ticket is in another state, such as
  `review`, offers only Cancel run too (the item's `state_category` says
  which). While the ticket waits for the person to accept an outsider's text
  (§14.7) no run of it can start, so Restart isn't offered. Take over and
  Cancel run ask first (Enter and Esc keep the run). The engine's refusal is
  shown with its reason (`not_restartable`, `cannot_take_over`,
  `at_capacity`, `not_latest`, `accounts_exhausted`, …); after an action, a line says what it did,
  since the item goes once its cause is resolved. In the inbox mod they
  show under the selected item, with the keys `r`, `t` and `c`.
- **Dismiss**: only for informational kinds (`auto_done`, `schedule_skipped`,
  `state_removed`) and the update kinds (`update_available`,
  `update_failed`, `update_done`), whose cause may never be resolved on
  its own (§4.6). The other kinds disappear when their cause is resolved.

The inbox is shown as a sidebar block (personal layout) or as a popup opened
from the palette or a key.

#### Level 2: Board

```
              │ To do      │ Refined    │ In progress │ Agent review │ Human review │ Done
──────────────┼────────────┼────────────┼─────────────┼──────────────┼──────────────┼──────
DASH-7  Pulse │ ◌ DASH-44  │ ◌ DASH-43  │ ● DASH-42   │              │ ◐ DASH-41    │ ✓ 40
  ▓▓▓░ 3/7    │            │ ⛔ DASH-45 │             │              │              │
──────────────┼────────────┼────────────┼─────────────┼──────────────┼──────────────┼──────
DASH-8  Inbox │ ...
──────────────┼────────────┼────────────┼─────────────┼──────────────┼──────────────┼──────
No parent     │ ...
```

- **Columns** are the workflow's states in their configured order. States
  marked `hidden_on_board` (such as `cancelled`) are left out, and `triage` is
  collapsed by default (the default workflow sets both, §6.4).
- **Swimlanes** are the parents of leaf tickets (stories, or epics for tickets
  directly under an epic). A lane header shows the parent's key, title and a
  small progress bar (its leaf tickets, counted as in the pulse). Lanes are
  in key order; leaf tickets without a parent go to the **No parent** lane,
  last. Lanes can be collapsed; collapsed lanes show counts per column.
- **Inside a cell**, cards are ordered by dispatch order (§7.2), so the top
  card in *Refined* is the next one an agent picks up.
- **Card**: glyph, key, title (one line, truncated), and badges for
  `node:<name>`, `risk`, `⏲ notBefore` and `⏰ due`, a warning badge while
  the ticket's node can't take it (§7.3), a warning badge without
  acceptance criteria (§5.2), and, under `pr` (§8.5), a pull request badge:
  its number, `draft`, `ready`, `merged` or `closed`, and, while it is
  open, its checks (`✓` passing, `✕` failing, `…` pending), with
  `conflict` or `blocked` when it can't merge. A draft, or one that waits
  for the board or for the person's decision, isn't `blocked` (§8.5).
  Where a narrow column in the app has no room for all of it, `conflict` or
  `blocked` stays and the rest gives way: the state first, then the checks,
  then the number; the hover line has it all.
  Clicking the badge opens the pull request in the browser; dropping a card
  on it doesn't. In a project
  linked to GitHub's issues (§14), an issue badge, `#<number>`, marked
  while a field waits on a conflict, opens the issue; on a column of the mod
  too narrow for both badges the pull request's stays, and the hover line
  names the issue. Blocked cards are
  dimmed.

| Glyph | Card state |
|---|---|
| `◌` | Ready: an agent may pick it up |
| `●` | An agent run is working (animated natively with `.frames`) |
| `⛔` | Blocked: dependencies not done, or the run is blocked |
| `◐` | Waiting for human review |
| `⧗` | Merging: approved, waiting for its pull request to merge (§8.5) |
| `⏲` | Deferred: `notBefore` is in the future |
| `✓` | Done |
| `⊘` | Cancelled (shown only when a workflow puts its cancelled state on the board) |

The board mod shows a card state it doesn't know, from an engine newer than
it, as a neutral `•`.

A card shows the first that applies (D45): done (a `done` state) or
cancelled (a `cancelled` state the workflow doesn't hide); blocked (a
`blocked` run, or in a `todo` or `active` state with dependencies that
aren't done); working (a run in progress); deferred (a `todo` state with
`notBefore` in the future); merging (a `review` state with the `integrate`
effect); waiting for review (another `review` state); ready.

Interactions:
- **Drag a card** to another column to request that transition. The engine
  validates it (actor and guards). Invalid drop targets are shown dimmed while
  dragging. If the engine rejects the move, the card springs back and a toast
  says why.
- **Click** opens the ticket dialog. **Double-click on a card with a run in
  progress** (`●`, or the `⛔` of a blocked run) goes to the agent (§7.10);
  a click on such a card waits a moment for a second click before it opens
  the dialog (D66).
- **Hovering a card** highlights its dependencies and dependents.
- Toolbar: project switcher, filter (text, label, type), "New ticket",
  "New from prompt" (§9.1), "Chat" (§9.3, below), "Schedules", "Workflow" (opens the editor) and
  "Settings" (the project's settings, below). Opened without a project, the
  board lists the projects to pick from, with **New project** (below).
- **New ticket** opens the ticket dialog on an empty ticket (Details and
  Dependencies, in the first `todo` state that doesn't `notify`, §13.3);
  **Create** (or ⌘S) sends it, the engine's problems show under the fields
  as on Save, and the dialog then shows the new ticket. **New from prompt**
  asks for the prompt in a dialog and starts a planning run (§9.1); the
  draft arrives in the inbox.

#### Ticket dialog

While the ticket's run waits for a node, a line under the title says why,
as the card's warning badge does: the node is unreachable or not ready, or
no node that can take the ticket has a capability it needs (§7.3). The web
board's Ticket page shows the same line (§3.4).

Tabs:
1. **Details**: title, type, status, parent, labels, priority, risk, agent
   policy, `notBefore`, `due`, and the markdown body (rendered with
   `TextView.markdown`, editable). The status is shown, not edited: it
   changes only through a transition (drag the card on the board).
   Under `pr` (§8.5), a **Pull request** line shows its link, draft or
   ready, auto-merge, each required check with its state and link, and its
   merge state (mergeable, behind, conflict, draft, what it waits for,
   blocked and why, merged or closed), with when the engine last polled
   it, that the single checks aren't known right now if so, and a step
   that is failing (`pr_failed`). In a linked project (§14), an **Issue** line
   shows the issue's link, when it was last synced, waiting conflicts with
   Keep board's and Take GitHub's, the relationships with issues outside
   the repository, the relationships and values left on GitHub (§14.3,
   §14.5), and, for a discovered ticket in triage, that it becomes an
   issue once accepted; a label the sync keeps local is marked.
2. **Dependencies**: a small graph of what this ticket depends on and what
   depends on it, with their states, and its children; `depends_on` is
   edited here. Clicking a ticket in the graph shows it in the dialog.
3. **Review**: the review rounds. The latest round is shown first: verdict,
   risk, findings grouped by severity, the acceptance-criteria checklist, then
   a button that opens the diff (a terminal tab with `git diff` of the
   commits the round read, in the ticket's worktree on its node: Herdr's
   Changes panel shows only uncommitted changes, and agents commit their
   work). **Approve**, **Request changes** (with a comment) and **Cancel**
   are here while the ticket is in a review state (otherwise the tab says
   where it is; in `merging`, only Request changes and Cancel, §8.4), with
   the person's earlier decisions and their comments, and the fix requests
   from the pull request (§8.5). Under `pr` each round links to its review
   on the pull request, once it is posted there.
   Cancel asks first: in the default workflow `cancelled` has no way out,
   and its `cleanup` effect removes the ticket's worktrees.
4. **Runs**: the agent runs for this ticket (profile, node, state, start
   and end time; with an account pool, its account, model and tier, the
   run it was handed off from or to, "waiting for an account until
   <time>" on a stopped run whose hand-off waits, §7.11, and why a
   hand-off was refused, §7.12) with a button to
   focus or peek the terminal. The ticket's
   latest implementation run (§7.8) offers Restart, Take over and Cancel run
   while the ticket is in an `active` state, and only Cancel run otherwise,
   as the inbox does, unless it is `submitted` or `cancelled`, or still
   starting (no terminal yet): one that failed or stopped before it got a
   terminal offers them too. A review run whose hand-off waits for an
   account (§7.11) offers Cancel run as well, whatever the ticket's state,
   since no inbox item stands for it. Take over and Cancel run ask first, and the
   engine's refusals are shown with their reason. Until the project's
   workflow has loaded, which says whether the ticket's state is `active`,
   the actions wait with a line saying so; if it can't be loaded, the line
   says why and only Cancel run is offered. While the ticket waits to be
   accepted (§14.7), Restart isn't offered and a line says so.
5. **History**: status changes, with who made them and when
   (`GET /v1/tickets/:key/history`). A time git can only bound (commits are
   batched, §5.6) reads as `≤ time`: the change was made at or before it.
   The state a ticket was created in is known only when its first committed
   version is unchanged since it was created; otherwise (it may have moved
   before that commit) the first line reads `in <state> when first saved`,
   at or before that version's time.

Edits on Details and Dependencies are kept until **Save** (or ⌘S), which
sends the changed fields with `PATCH /v1/tickets/:key`; **Revert** drops
them. The engine validates the change (§5.2), and its problems are shown
under the fields they concern (a problem with one entry of a list, such as a
dependency, names the entry); a field's problems clear as soon as it is
edited again. A tab holding an edited field, or one with a problem, is
marked `•`; text that stands for the same value (`a,b` for `a, b`) is no
edit. Esc inside a field leaves the field; Esc with unsaved edits
asks, inside the dialog, whether to discard them and close. Fields nobody is
editing follow changes made elsewhere while the dialog is open.

#### Draft view

The ticket mod shows a draft (§9.1) instead of a ticket when opened with
`props: {draft}`. The proposed tickets are a tree, parents above their
children, each line with a checkbox, its type, title and what it depends on
(a ticket of the draft by its title, an existing ticket by its key).
Clicking a line opens its title, dependencies (refs of the draft or keys,
separated by spaces or commas) and markdown body for editing under it. A
parent's checkbox doesn't change its children's; **Check all** and
**Uncheck all** set every box, and **Revert** goes back to the stored
draft. **Accept** (or ⌘Enter)
creates the checked tickets, sending the edited tree when anything was
changed; the engine's problems are shown on the tickets they concern.
**Discard** asks inside the view first. Esc with edits not yet accepted asks
before closing, as in the ticket dialog. A draft accepted or discarded
elsewhere reads as gone, with only Close, even after the view had loaded it.

#### Workflow editor

A graph editor for the project's workflow, opened from the board's toolbar as
a tab (`props: {project}`).

- **Canvas:** states are boxes, transitions are arrows labelled with their
  actors (`H`, `A`, `S` for human, agent, system) and a guard count. Boxes are
  coloured by category. The board's column order is shown as numbers on the
  boxes.
- **Layout:** the first time, states are placed automatically in columns by
  category (`todo`, `active`, `review`, `done`, `cancelled`), in board order.
  Moved boxes keep their position, stored in the workflow file's `[layout]`
  section; the layout has no effect on behaviour. A state without a position
  takes the first free place in its category's column.
- **Editing:**
  - Add a state with the toolbar or a double-click on empty canvas; rename it
    in place. Its id is derived from the name (lower case, other characters
    as `_`, a `_2` suffix when taken: "QA review" is `qa_review`) and can't
    change once tickets use it, including tickets moved there from a deleted
    state, or once another file refers to it (a schedule's `spawn_into`,
    §5.5). Deleting a state a schedule refers to is allowed, and the editor
    warns that the schedule's runs will fail until it is changed. A new state is a `todo` state and goes after the last state of its
    category in board order.
  - Draw a transition by dragging from one box's edge to another. Dragging to
    the same box isn't allowed.
  - Select a state or transition to edit it in the side panel: name,
    category, board order, `hidden_on_board`, `collapsed`, `on_enter` effects
    (state); actors, guards (transition).
  - Delete with the Delete key or the side panel. A state that tickets are in
    can only be deleted after choosing where those tickets go; the save sends
    that choice (`moves`, §13.3).
- **Validation:** runs on every change with the rules of §6.4. Problems are
  listed under the canvas and marked on the boxes and arrows they concern.
  Saving is disabled while there are problems.
- **Saving** writes `projects/<slug>/workflow.toml` through the API
  (`PUT /v1/projects/:slug/workflow`), which validates again. While there are
  unsaved changes, the editor still follows the project's tickets and
  schedules: a state that gets tickets meanwhile asks where they go before
  it is deleted and keeps its id, and tickets that got into a state the
  edits take away need a place before saving. Tickets that get there
  between the last load and the save make the engine refuse it
  (`unplaced_tickets`, §13.3); the editor then reads the tickets again and
  asks where they go. Profiles follow the engine's list too. When the workflow changes
  elsewhere meanwhile, the editor says so; saving overwrites that change and
  Revert loads it. Unsaved changes
  are kept while the tab is open and discarded on close after a confirmation
  in the tab itself: the editor's Close button asks; the app's own tab
  controls can't be stopped by a mod and close without asking.
- **Default and overrides:** a project without its own workflow shows the
  effective workflow read-only, with a button **Customise for this project**
  that copies it into the project's file. It sends no `moves`, so a ticket in
  a state the workflow lacks (a hand edit) goes to its first `todo` state
  instead of the save being refused.
- Every save is a normal commit in the data folder, so earlier versions can be
  restored from its git history.

#### Chat

Opened from the board's toolbar as a tab of the board mod (`board-view`
with `props: {project, view: "chat"}`, or `{chat}` for one chat): the
project's chat (§9.3). The open chat, if there is one, else the newest; a
list beside it (above it, when narrow) holds the project's chats, newest
first, with their titles and whether one is open, and **New chat**.
- The messages, oldest at the top: the person's, the agent's (markdown,
  drawn as on the ticket dialog, without raw HTML) and the engine's notes,
  smaller; a draft's note has **Open draft** (the draft view), and a note
  about a blocked or silent agent has **Go to agent** (§7.10). A `queued`
  message is marked as waiting. A line under the messages says what the
  chat does: starting, working, waiting for you, asking in its terminal
  (Go to agent), waiting for an account until a time, ended (and why) or
  failed (and its `error`).
- The input below: **Send** (or ⌘Enter) sends the message. In an ended
  chat the input is replaced by **Reopen**.
- **Rename**, **End chat** and **Delete** in the chat's menu; End chat and
  Delete ask first. When the project already has an open chat, New chat
  offers to go to it or end it; a refusal (`at_capacity`,
  `accounts_exhausted`, a node that can't take it) is shown with its
  reason.
- It follows the change feed (`kind: "chat"`, §13.1) and reads only the
  messages it doesn't have. A read that fails is tried again every 15
  seconds.
- A long chat shows its latest 300 messages, with **Show earlier** above
  them, which goes back through the others, and **Show later** below them
  on the way back: never more at once, since the app interrupts a draw that
  takes too long.
- It stays on the chat it shows, also when that chat ends or another opens,
  and keeps what is typed and not sent per chat, while the tab is open.
  Opened from the palette ("Board: chat"), without a project, it asks for
  one first.
- **Go to agent** works when the app shows the run's terminal; otherwise it
  says so and names `board nodes connect` and the web board, since a chat
  run has no ticket for `board attach` (§7.10).

#### Schedules

Opened from the board's toolbar as a tab of the board mod (`board-view`
with `props: {project, view: "schedules"}`): the project's schedules (§5.5, §10), one line each with its
title, `cron` and time zone, the next run (`⏲`) and whether it is enabled.
A line's switch enables or disables it. **New schedule** and a click on a
line open the schedule editor under the list: the template's fields as on
the ticket dialog's Details tab, the template's body, and the schedule's
own (`cron`, `timezone`, `spawn_into` from the workflow's states, `enabled`,
`skip_if_open`), with the next run times the engine computes. **Save**
sends it; the engine's problems (`invalid_schedule`) show under the fields.
**Delete** asks first, and says the tickets it created stay. Unsaved edits
behave as in the ticket dialog, and are asked about before another schedule
or a new one opens.

Every write names the version it is based on (§13.3). A change made
elsewhere to a field nobody is editing is followed; one to an edited field
is shown with both values, and Save waits for **Keep mine** or **Take
theirs**. Opened from the palette ("Board: schedules"), without a project,
the view asks for the project first.

#### Settings view

A settings mod (`board-settings`), opened from the palette ("Board:
settings") as a tab, and from the board's toolbar (on the project's page).
Its pages, in a side list:

- **Engine:** status and problems (`/v1/health`), the restart notice
  (§12.5), and the global settings of §12.1 other than the nodes and
  profiles.
- **Nodes:** each node with its roles, reachability, readiness and running
  agents (`GET /v1/nodes`), **Check now** (`POST /v1/nodes/check`),
  **Add node**, and per node its settings and **Remove**.
- **Agent profiles:** the global profiles; add, edit, remove.
- **Accounts** (§7.11): the pool in `[pool] order`, each account's
  provider, kind, harness, family and running runs, its mark (until when,
  why, which run) with **Clear**, and the settings of the accounts, `[pool]`
  and `[tiers.*]`, edited as the other global settings (§12.5). Without a
  pool it says so and offers **Add account**.
- **Projects:** each project's settings (§12.2), its profiles (effective,
  with where each comes from, **Override for this project** and **Remove
  override**), its **Issue sync** (§14: the linked repository, direction
  and other `[sync]` settings, the status, progress, last poll and last
  error, the waiting conflicts, **Link** with a dry run first, **Sync
  now** and **Unlink**), and **New project**. Link is offered only after a
  dry run of exactly what the form says; it asks what the engine wants
  confirmed, and Unlink asks first. A confirmation sends the very link that
  was asked about, and a question goes once the form, or the linked
  repository, is another one. Unlinked, here or elsewhere, the page drops
  its unsaved edits of the `[sync]` settings: saving them would link the
  project again. A sync's start, progress and end aren't
  in the change feed, so both views ask for the status again every 3 s
  while it links or syncs and every 30 s otherwise, also when a request
  failed or the project isn't linked. A `sync_failed` item
  opens the page at the section: `/projects/<slug>/settings#sync` on the
  web, `props: {project, section: "sync"}` in the mod.

Every page follows §12.5: fields validated by the engine as they are
edited (`dry_run`), the settings that stay in files shown read-only with
where to change them, a diff of the changes before **Save**, confirmation
for elevated settings, the conflict view, and the notice of what a change
needs. Unsaved edits are kept while the tab is open and asked about on
close, as in the workflow editor.

**New project** asks for the settings `board project add` takes (slug,
name, key prefix, repository, base branch, default node, `max_agents`) and
a clone path per node, and sends them (`POST /v1/projects`); the engine's
problems show under the fields. The new project's board opens.

### 3.2 Notifications

- The engine's events are shown as Herdr toasts with an action. For example,
  "DASH-41 is ready for your review", clicking opens the ticket on the Review
  tab. A toast opens the ticket as a tab named after its key, not as a dialog,
  and shows that tab instead when one is already open in the space; an item
  without a ticket opens the inbox the same way, as a tab named `Inbox`
  (D54, D57).
- The pulse drawer posts the toasts, so they come without an open inbox view;
  an open inbox view posts them too, and each goes out once.
- Notifications are sent for new inbox items of kinds `human_review`,
  `agent_blocked`, `agent_stopped`, `review_exhausted`, `due`, `pr_closed`,
  `pr_blocked`, `sync_conflict` (§14.5), `update_failed` (§4.6),
  `accounts_exhausted` (§7.11) and `elevation` (§7.12).
  `accounts_exhausted` is one item for the pool, so it toasts when it
  appears, not again for each further run or ticket that waits while it is
  open. The other kinds are only counted.
- Herdr's own sounds for blocked and done agents keep working unchanged.

### 3.3 Palette entries and keys

The mods register palette entries ("Board: open project…", "Board: inbox",
"Board: new ticket", "Board: new from prompt", "Board: new project",
"Board: schedules", "Board: chat", "Board: settings"). Default keys are suggested in
a `keys.json` that ships with the mods. The installer merges it and asks
before taking a key the person already uses. The suggested keys use `cmd-`;
on systems other than macOS the installer binds them with `ctrl-`.

The pulse drawer needs a floating block in the person's layout. Herdr's own
layouts are read-only, so the installer adds it to a personal layout. If the
person uses the shipped `main` layout, it offers to clone it first
(`layout.clone`) and asks before switching.

The installer is `board mods install` (D57). It copies the `board-*` mod
folders into the app's `mods/` folder (`HERDR_APP_HOME` picks another app
home), then merges the keys, adds the drawer and runs `herdr-app check` on
each mod. It copies rather than symlinks, because the app reloads a mod in
place when its files change but not through a symlink: after an update the
person runs `board mods install` again, and it rewrites only the files that
changed. Running it again changes nothing that is up to date and puts the
drawer back if it was taken out of the layout install used.
`--layout <name>` naming another layout moves the drawer: install first
checks that the new layout can take it (it exists and reads; for one of
Herdr's, the person agrees to the clone), then takes it out of the old
layout as uninstall would (asking about a clone it made or a switch), then
adds it to the new one. When the new layout can't take it, the old one
keeps it. It never
overwrites a mod folder it didn't install, and asks before replacing a
symlinked one. A no is remembered: install doesn't ask that question again
(a used key, cloning or switching layouts, a symlinked mod) unless run with
`--ask-again`. `--yes` answers yes to every question, those answered no
before included; without a terminal and `--yes`, each answer is no and isn't
remembered, and the noes remembered before stay. `board mods uninstall` takes out exactly what install added:
the copied files and those the app wrote beside them, the keys it bound (a
taken key gets its old action back; one the person rebound since stays), and
the drawer; a layout it cloned is deleted after asking, switching back first
if it is shown, and when it switched to a clone the person had already, it
asks to switch back to the layout shown before. A file whose only change was
install's gets its original text back. Install records what it did, and the
noes, in `~/.config/herdr-board/mods-install.json`, per app home.

### 3.4 Web board

The web board offers the same information in a browser, for when the Herdr app
isn't at hand, mainly on a phone. The engine serves it at `/` (§13.3), over
the same private network as the API (§13.1).

**Pages:**

| Page | Content | Matches |
|---|---|---|
| **Home** | The pulse rows (§3.1), with the Accounts row, above the inbox (§3.1, level 1), with its actions (Open, Go to agent, Dismiss, and Restart, Take over and Cancel run on a run's item), and **New project** | Pulse drawer + inbox mod |
| **Board** | One project's board: columns, swimlanes, cards, glyphs, filter, with New ticket, New from prompt and Chat | Board mod |
| **New ticket** | An empty ticket's Details and Dependencies, with Create | Ticket dialog on a new ticket |
| **Ticket** | The ticket dialog's tabs: Details (editable), Dependencies, Review (with Approve, Request changes, Cancel), Runs (with Restart, Take over, Cancel run), History | Ticket mod |
| **Schedules** | The project's schedules, with enable and disable, New schedule, and the schedule editor (Save, Delete) | Schedules view |
| **Project settings** | The project's settings and profiles (§12.5), and its issue sync (§14) with Link, Sync now and Unlink | Settings view, Projects |
| **New project** | The settings `board project add` takes and the clones, with Create | Settings view, New project |
| **Draft** | A breakdown proposal as a checkbox tree, with Accept and Discard (§9.1) | Draft view |
| **Chat** | The project's chats and one chat's messages, with Send, New chat, Reopen, Rename, End chat and Delete (§9.3) | Board mod: Chat |
| **Agent** | The agent's terminal through the attach WebSocket (§7.10), full screen, with a key bar on phones (Esc, Tab, Ctrl, arrows, Enter) | "Go to agent" |
| **Workflow** | The project's workflow graph, read-only | Workflow editor |
| **Settings** | Engine status (`/v1/health`) and the global settings, nodes (reachability, readiness, Check now, their settings, add and remove), the agent profiles, the accounts (the pool in order, marks with Clear, accounts, `[pool]` and `[tiers.*]`; §7.11) (§12.5); sign out | Settings view |

The workflow is edited only in the Herdr app. Its canvas needs a pointer and a
large screen; the web shows the same graph to look at.

**Behaviour:**
- **Breadcrumb:** every page shows a breadcrumb under the bar, so moving
  between pages doesn't need the browser's Back button:
  - Home › Project (the board, or Home's inbox filtered to the project)
  - Home › Project › Workflow
  - Home › Project › Ticket, and Home › Project › Ticket › tab on a tab
    past Details (Details is the ticket's own address, so it has no part)
  - Home › Project › Ticket › Agent, on the Agent page, whose ticket part
    opens the ticket's Runs tab; for a run without a ticket, Home › Project
    › Agent (a planning run, §9.1) or Home › Project › Chat › chat › Agent
    (a chat run, §9.3, whose chat part opens that chat)
  - Home › Project › Chat, and Home › Project › Chat › chat (the chat's
    title) while one chat is shown
  - Home › Project › Draft
  - Home › Project › New ticket
  - Home › Project › Schedules, and Home › Project › Schedules › schedule
    while one is open in the editor
  - Home › Project › Settings
  - Home › New project
  - Home › Settings

  The addresses of the new pages are `/projects/<slug>/schedules` (with
  `?id=<id>` for a schedule open in the editor, `?id=~new` for a new one,
  which no schedule's id can be),
  `/projects/<slug>/settings`, `/projects/<slug>/tickets/new`,
  `/projects/<slug>/chat` (the open chat, else the newest, as the board
  mod's Chat shows; with `?id=<id>` for one chat, which gives it the chat
  part) and `/new-project`.

  Every part leads to its page through the addresses above; the last is
  the page itself, not a link, and gives the tab its title, last part
  first (`Review · DASH-12 · dash · Herdr Board`; Home is `Herdr Board`). A
  part the address doesn't say, such as a ticket's project, shows once the
  page has loaded it, and stays while the page reloads. The project part
  also opens a quick switcher: a filter (Enter opens the first project
  matching what the filter says, Esc closes it) and every project, each
  opening the same page of that project (its board, workflow, settings,
  Schedules page, Chat or filtered inbox), or its board from a ticket, draft or
  agent. It replaces the board's project menu. On phones the breadcrumb shows its last two parts,
  with the rest in an overflow menu (…) of plain links, and the page
  doesn't scroll sideways. So on a ticket's tab and on the Agent page,
  where the project part is in the overflow, a phone has no switcher on
  the page: the project's link in the overflow leads to its board, whose
  project part has the switcher (D92).
- **Chat** works as the board mod's Chat (§3.1), from the board's toolbar:
  the list beside the chat, above it on phones, and the same questions,
  waits and refusals. The input stays in reach while the messages scroll;
  ⌘Enter or Ctrl+Enter sends. What is typed for a chat stays when the person
  looks at another one of the project, and leaving the project's chats with
  it unsent asks first; text whose Send is out is unsent again only when that
  Send fails. While another chat is open, New chat and Reopen ask:
  go to that one, or end it first, which then goes on with the new or
  reopened chat; when that is refused, the message also says that the open
  chat was ended. A question is about the chat it names: when that chat ends,
  is reopened or deleted, or another one is shown, the question is taken
  back. An answer that comes once the person is at another chat or project
  neither shows there nor takes them away from it.
- **Live:** every page follows the change feed (`/v1/events/ws`) and updates
  in place. When the connection drops, a thin bar says so and the page
  reconnects with backoff. The backoff (here and on the Agent page's
  terminal) starts over only after a connection stayed up for 10 s, so an
  engine that accepts and drops at once isn't retried every second. A page
  connects first and loads its data after the first connection's first
  message (its hello), once, so no change made in between is missed; when
  that connection fails, or sends no hello within 3 s (a handshake that
  hangs), the page loads without it, and a hello that comes later reloads
  it. The first message of
  every later connection reloads the page too. One part doesn't
  follow the feed: the Settings page's Nodes section loads on open and on
  **Check now**, which checks every node (`POST /v1/nodes/check`) and reads
  the list again, since each `GET /v1/nodes` asks herdr-core afresh for
  reachability (§13.3) and the feed carries no reachability changes.
- **Moving cards:** by dragging on large screens. On phones, the card's menu
  offers **Move to…** with only the allowed target states
  (`GET /v1/tickets/:key/transitions`).
- **Phone layout** (narrower than 640 px): Home is the start page. The board
  shows one column at a time, with the columns as tabs and swipes between
  them; swimlanes become collapsible sections.
- **Notifications:** while a page is open, new inbox items of the kinds in
  §3.2 show as an in-page toast and update the tab title (`(3) Board`). When
  served over HTTPS and the person allows it, the browser's notifications are
  used too. Nothing is sent while no page is open.
- **Settings and schedules:** the Settings, Project settings, New project
  and Schedules pages behave as the settings view and the schedules view do
  (§3.1, §12.5): the engine's validation per field, a diff before saving,
  confirmation of elevated settings, the conflict view and the notice of
  what a change needs. On phones a page's sections are collapsible, and the
  diff and confirmations are full-screen sheets.
- **Unsaved edits:** the Ticket, New ticket, Draft, Settings, Project
  settings, New project and Schedules pages keep edits until Save, Create or
  Accept, as the dialog and the draft view do; so does the board's New from
  prompt sheet with a typed prompt, until it is sent. Leaving the page with
  edits (a link within the board, Back or Forward) asks on the page first, as Esc
  does in the dialog (§3.1); another tab of the same ticket keeps them. A
  comment typed for a review decision counts as an edit while the ticket can
  take a decision. Signing out asks too. While the page asks about Back or
  Forward, the browser's history stays as it was: Stay adds no entry and
  keeps the forward ones. Reloading or leaving the board asks through the
  browser's own prompt. Edits that can no longer be sent don't hold the
  page: once the draft is accepted or discarded elsewhere, the ticket is
  gone, or the ticket has left its review state (for a comment), every way
  off the page works at once. A failed load keeps the page and its edits,
  with the problem shown, and still asks.
- **Review decisions:** the Ticket page's Review tab offers Approve, Request
  changes and Cancel only while the ticket is in a review state (D78), and
  otherwise says where the ticket is; if the project's workflow can't be
  loaded, it says that instead. Cancel asks first (Keep ticket or Cancel
  ticket; Enter and Esc keep it), since a cancelled ticket may have no way
  back and its worktree is cleaned up. After Request changes the page says the dispatcher starts a rework
  run when it can, or, for a ticket set to `agent: never`, that none starts.
  In `merging`, it offers Request changes and Cancel only (§8.4).
- **Pull request:** under `pr` (§8.5), the Ticket page shows the pull
  request as the dialog's Details do (§3.1): its link, draft or ready,
  auto-merge, the required checks and the merge state, live from the
  change feed; the board's cards carry its badge. In a linked project the
  Ticket page shows the issue as the dialog's Issue line does (§3.1), and
  the cards carry the issue badge.
- **Markdown:** ticket bodies, review comments and finding details are
  drawn as markdown without raw HTML. Only the first 100 000 characters of
  a text are read as markdown, and quotes, lists and inline spans nest at
  most 16 deep; the rest is shown as written, line breaks kept. Reading
  takes time in proportion to a text's length, whatever its shape, so a
  hostile body can't stall or crash the page. A code span closes at the next
  run of as many backticks as opened it. A text that fails to draw is shown as
  written in place of the markdown, and the rest of the page stays.
- **Page errors:** a page that fails to draw says "This page couldn't be
  shown. Other pages still work." with a **Reload** button, in place of the
  page; the connection bar and toasts stay, and moving to another page
  draws that page normally.
- **Review diff:** a browser can't open a terminal on the ticket's node, so
  the Ticket page's Review tab shows the command that shows a round's diff
  (`git diff <base> <head>`, to run in the ticket's worktree) in place of
  the dialog's button.
- **Look:** follows the system's light or dark setting, with the same glyphs
  and status colours as the mods.
- **Installable:** a web app manifest lets the person add it to a phone's home
  screen. There is no offline mode; without a connection the page says so.

**Sign-in:** the first visit asks for the human token (§13.2). The engine then
sets a session cookie (§13.2) so the token isn't stored in the browser.

**Implementation constraints:** TypeScript with Preact, built with Bun into
static files that are embedded in the engine binary; the terminal view uses
xterm.js and its fit addon, in a chunk only the agent page loads. No other
runtime dependencies, no external requests (fonts and scripts are bundled),
and a page weight under 300 kB compressed without the terminal view. The
terminal view keeps to the strict Content-Security-Policy (§15): xterm.js's
styles are applied through a constructed stylesheet, not inline `<style>`
elements.

---

## 4. Architecture

### 4.1 Components

```mermaid
flowchart TB
    subgraph App["Herdr app (window)"]
        pulse["pulse mod<br/>drawer + badge"]
        inbox["inbox mod"]
        board["board mod"]
        ticket["ticket mod<br/>(dialog)"]
        wf["workflow mod<br/>(editor)"]
    end
    web["web board<br/>(browser, phone)"]
    cli["board CLI<br/>(person and agents)"]

    subgraph Control["Control node"]
        engine["board-engine<br/>HTTP API · workflow · scheduler · dispatcher"]
        data[("data folder<br/>git repo of tickets")]
        runtime["node runtime<br/>(herdr-core)"]
    end

    subgraph Workers["Worker nodes"]
        a1["agent run<br/>(worktree, optionally in an omac sandbox)"]
        a2["review run"]
    end

    pulse & inbox & board & ticket & wf -- "fetch (HTTP)" --> engine
    web -- HTTP --> engine
    cli -- HTTP --> engine
    engine --- data
    engine --> runtime
    runtime -- "hc over ssh" --> a1 & a2
    a1 & a2 -- "board CLI (run-scoped token)" --> engine
```

| Component | Language | Responsibility |
|---|---|---|
| `board-engine` | TypeScript | The single owner of all state. API, workflow rules, scheduler, dispatcher, review loop, git auto-commit, reconciliation with the node runtime. |
| `board` CLI | TypeScript (`packages/cli`; compiled into the same binary as the engine) | A thin HTTP client for the person and for agents. Also `board attach` (§7.10). |
| Mods: `pulse`, `inbox`, `board`, `ticket`, `workflow` | gpui-kit JavaScript | Views only. They don't write state; they call the API. |
| Web board | TypeScript (Preact), served by the engine | The same views in a browser (§3.4); a second client of the same API. |
| `board-bridge` | omac skill with a sidecar | Lets agents in an omac sandbox reach the engine (§7.9). |

### 4.2 Why the engine is separate from the mods

- Mods run only while the window is open, and they can write files only under
  `~/.config/herdr-app`.
- herdr-core keeps the engine running when the window closes (`hc run --keep`).
- The engine can run on an always-on node, so dispatch and reviews continue
  while the laptop sleeps.

### 4.3 Nodes and topology

The dashboard sees the world as a **graph of nodes**. Each node has one or
more roles, and the edges are the connections that actually exist.

| Role | Count | Runs | Needs to reach |
|---|---|---|---|
| `control` | Exactly one | The engine, its data folder, a herdr-core | Every worker (node runtime, over SSH) |
| `worker` | Any number | Agent runs, in worktrees of project clones | The control node's API (for `board submit`) |
| `client` | Any number | The Herdr app with the mods, or a browser | The control node's API; optionally workers over SSH (§7.10) |

```mermaid
flowchart LR
    subgraph Clients
        L["laptop<br/>client"]
        P["phone<br/>client"]
    end
    E["homelab<br/>control + worker"]
    W1["gpu-box<br/>worker"]
    W2["build-vm<br/>worker"]
    L -- "HTTP API (private)" --> E
    P -- "HTTP API (private)" --> E
    E -- "node runtime (ssh)" --> W1 & W2
    L -. "ssh via ProxyJump homelab<br/>(optional, §7.10)" .-> W1 & W2
```

A node may hold several roles. Typical topologies:

| Topology | Nodes | When |
|---|---|---|
| **Single node** (default) | The laptop is control, worker and client. The engine listens on `127.0.0.1`. | Getting started |
| **Control and workers** | The laptop is control and client; other machines are workers. | Agents on stronger machines |
| **Remote control** | An always-on machine (such as `homelab`) is control (and possibly also a worker); the laptop and phone are clients only. | Agents keep working while the laptop sleeps |

Nodes are declared in the global config (§12.1):

```toml
[nodes.self]                     # the control node
roles = ["control", "worker"]

[nodes.gpu-box]
roles = ["worker"]
runtime = "gpu-box"              # the name in `hc machine ls` on the control node
max_agents = 4
capabilities = ["gpu"]

[nodes.laptop]                   # the person's laptop, also a worker
roles = ["worker", "client"]
capabilities = ["company-vpn", "bitbucket:company", "omac", "mail", "slack"]
```

- **Capabilities:** a node declares what it offers runs, as names the
  person chooses (`company-vpn`, `bitbucket:company`, `omac`, `mail`,
  `slack`, …; no spaces or commas). Projects, tickets and agent profiles
  require them, and the dispatcher places a run only on a worker that has
  every capability it requires (§7.3). Some projects' repositories are
  reachable only from some nodes (a company Bitbucket behind a VPN, reached
  only from the laptop), and some tools exist only on some (an omac
  sandbox with mail or Slack access). The engine doesn't check that a node
  really has what it declares. A capability says where a run can go, not
  what the agent may do there: tools such as mail or Slack usually also
  need an elevated permission set (M16), which is a separate setting of
  the run.
- The control node's herdr-core must know every worker (`hc machine add`).
  That gives it **every terminal** of the user it logs in as on the worker,
  not only the agent runs: it can list them, read their screens and type
  into them, the person's own shells and agents included. On a personal
  computer that is also a worker, run the agents under a dedicated user
  (its own herdr-core, added with `hc machine add <user>@<host>`), so the
  control node reaches only that user's terminals; that user then needs
  its own login of each coding agent, its own git identity and access to
  the repositories.
- The engine checks every worker's reachability (at start-up and every
  30 s; concurrent checks share one; each `GET /v1/nodes` asks herdr-core
  afresh too, §13.3) and shows
  unreachable ones in `/v1/health`,
  in the pulse and on affected cards. The control node is reachable when its
  herdr-core answers; a worker when the control node's herdr-core knows its
  machine and is connected to it (`hc machine ls`). When the control node's
  herdr-core doesn't answer, no node is reachable. Until the first check,
  reachability is unknown, and `/v1/health` says so. The checks start
  once the engine listens.
- **Ready workers:** each check also asks every reachable node with the
  `worker` role, through the node runtime (`exec`, so with the environment
  herdr-core runs agents with there), whether its runs could work: `board`
  must be on the `PATH` and run (`board --version`), since every agent
  submits with it; and git must have `user.name` and `user.email`, unless
  the node's `git_author` (§12.1) gives its runs an identity (§7.6). A
  node that lacks one is **not ready**: no run starts there (§7.3), and it
  is listed with the problems and how to fix them in `GET /v1/nodes`
  (§13.3) and, with unreachable ones, in `/v1/health`. A check that can't
  run counts as not ready, and so does one whose answer names neither the
  `board` version nor a problem. A `board` of another version than the
  engine's is a warning only, unless it speaks a contract outside the
  engine's range (§4.6): then the node is not ready. On a worker where
  `board-bridge` is installed (§7.9), the check also runs
  `board-bridge --version`; a bridge whose contract is outside the range
  makes the node not ready for `omac` runs only, listed with the fix
  (rebuild the skill from a checkout that matches the engine). A ready node is
  checked again after 5 minutes, one not ready at every check, and one that
  was unreachable once it is back (D89). The control node's fix is to
  install `board` on it (a release's binary, or `bun run build:binaries`); a
  worker's is `board nodes setup`.
- `board nodes setup --on <worker>` puts `board` on a worker over SSH
  (`~/.local/bin/board`), built for its platform from the checkout as
  `board engine install` builds the engine (§4.5), or `--bin`; it tries it
  there before it replaces an installed one, and reports whether a
  non-interactive shell there finds it on its `PATH` and whether git there
  has an identity, with how to fix either. It changes neither. Releases
  carry `board` binaries next to the engine's. A compiled `board` (a
  release's) can't compile: for a worker of its own platform it copies
  itself, and for another it asks for `--bin`.
- Workers need to reach the control node's API. In the remote-control
  topology, that is the same private network the clients use.
- **What a worker needs**, in sum: herdr-core, known to the control node's;
  `board` and git with an identity (above), on the non-interactive `PATH`;
  the coding agent of each profile, logged in and trusting the folders under
  `worktree_root`, so it starts without asking; a clock in sync, for agents
  that sign requests (AWS-signed connections fail with a skewed clock); and
  the control node's API (`BOARD_URL`, §7.6). The engine checks the first
  two (they hold runs back) and warns about the agents and the clock (§4.7);
  the README lists them all.

### 4.4 Node runtime

The engine never calls `hc` directly outside one adapter. It uses this
interface:

| Operation | Purpose | herdr-core implementation |
|---|---|---|
| `exec(node, argv, cwd, env)` | Run a command and get its output | `machine.exec` (`hc exec --on <node>`) |
| `start(node, argv, cwd, labels, env)` | Start a kept terminal, without a parent | `terminal.run` (`hc run --on <node> --bg --keep --no-parent --label …`) |
| `list(node, labels)` | List terminals, finished ones too | `terminal.list` (`hc ls --all --label …`) |
| `machines()` | The control node's machines and their state, for reachability | `machine.list` (`hc machine ls`) |
| `events(labels)` | Status and lifecycle changes of terminals | `events.subscribe` (`hc events --label …`) |
| `send(terminal, text)` | Type a message into a terminal | `terminal.send` (`hc send`) |
| `keys(terminal, keys)` | Press keys; text arrives verbatim (§7.6) | `terminal.keys` (`hc keys`) |
| `read(terminal, lines)` | Screen and history as text | `terminal.read` (`hc read`) |
| `attach(terminal)` | A raw, bidirectional terminal stream | `hc attach` in a pseudo-terminal |
| `kill(terminal)` | End a terminal | `terminal.kill` (`hc kill`) |
| `remove(terminal)` | Remove a finished terminal (`cleanup`, §6.3) | `terminal.rm` (`hc rm`) |

The adapter speaks herdr-core's JSON-RPC API through `hc connect` (one
connection per call, one kept open per event subscription), not the
commands in brackets, which do the same: the API gives full terminal
records (`hc ls --json` leaves out labels), sets a run's environment
without putting it in its argv (`hc run` has no `--env`), and returns errors
with a stable `kind` (`not_found`, `machine_unknown`, `blocked`, …). Terminal
streams need the API's framed mode, so `attach` runs `hc attach` in a
pseudo-terminal instead.

Nodes are named as in the config; the adapter maps them to herdr-core: the
control node is herdr-core's own (no `--on`), a worker is `--on` its
`runtime` (default: its name). Addresses are herdr-core's: `t7` on the
control node, `gpu-box/t7` on a worker.

herdr-core is the only planned implementation. The interface exists so the
rest of the engine is written against nodes and terminals, not against `hc`
command lines, and so tests can use a fake runtime.

### 4.5 Running the engine

**On the person's own computer** (single node, or control and workers):
`board engine start` starts the engine as a kept herdr-core terminal
(`hc run --keep --bg --no-parent --name board-engine -- board-engine`)
through the node runtime, labelled `board.engine`, and waits until it
answers; a second start while it runs does nothing. A live `board-engine`
terminal in which no engine holds the data folder's lock (§5.6), such as
the shell herdr-core puts in place of a crashed engine, is ended and
replaced; one younger than the start timeout is first given until then to
take the lock, so an engine that is still starting is left running. It refuses to start while `client.toml`, as `install` or `move`
wrote it (below), points at an engine on another machine: to run the engine
locally again, remove its `url` (or point it here) first. Before it starts the
terminal, it checks the global config's `bind`, `allow_public_bind`,
`tls_cert` and `tls_key` as the engine would (§13.1) and refuses what the
engine would refuse; if the terminal ends first, its output is the error.
The Herdr app shows it like any terminal; `board engine status` reports on
it (the terminal, and the engine's health at the client's address). On a
machine whose `client.toml`, as `install` or `move` wrote it, points at an
engine on a node, it says the engine runs there and this machine is its
client, rather than suggesting `board engine start`; likewise on any machine
with no engine terminal of its own where an engine answers at the client's
address (a `client.toml` pointing through an SSH tunnel at a control machine
that isn't one of its nodes, say), it says this machine is a client of the
engine at that address. It shows only the address: `/v1/health` doesn't say
which host the engine runs on. When no engine terminal shows here because
an engine on this machine runs outside herdr-core, or because listing the
terminals failed, an engine holding this machine's data folder lock (§5.6)
is reported as this machine's own; failing that, a failed listing is shown
with its error, and the machine is called probably a client. A machine
without herdr-core at all is plainly a client.

At start-up the engine moves tickets out of states their workflow no longer
has (§6.4), prunes `runtime/inbox.json` (§11), and starts checking the nodes
(§4.3).

**On an always-on node** (remote control):
1. `board engine install --on <node>` works over SSH with a key (`<node>` is
   a host, `user@host` or a `Host` from `~/.ssh/config`). It copies the
   compiled engine binary to the node (`~/.local/bin/board-engine`; `--bin`
   names it, else it is compiled from the checkout for the node's platform),
   tries it there (`--version`) before it replaces an installed one, checks
   that herdr-core is installed and that the node keeps programs running
   after logout (lingering on Linux), and creates the global config there if
   missing, with the address the engine listens on (`--bind`, required then;
   with a config there, a `--bind` equal to its `bind` is taken, so the same
   command can run again, and another is refused), and the update channel
   (`--update`, else asked; §4.6). When `hc` is in
   `~/.local/bin` but not on the `PATH` of a non-interactive SSH shell there
   (Ubuntu adds that folder for login shells only), it says so, with the
   line to put at the top of `~/.bashrc`; `install` and the start script add
   the folder themselves. It says where agent runs go (`default_node`) and,
   when that is the node itself, how to keep them off it: `roles =
   ["control"]` for the node, a worker, and `default_node` set to it. The
   engine refuses to start with a default node that isn't a worker, and
   its error names a worker to set `default_node` to.
2. It starts the engine there as a kept herdr-core terminal, as above. The
   terminal survives SSH disconnects and is restarted as a shell after a crash
   or reboot, so `install` also writes a start script
   (`~/.local/bin/board-engine-start`: it ends the engine terminal an earlier
   start left and starts the engine as `board engine start` does, since the
   node has no `board`) and a startup entry that runs it at boot (a systemd
   user unit on Linux, enabled; a launchd agent on macOS, which runs at
   login). If the same version answers already, and the start
   script there was this one, nothing is restarted. The same script finishes
   a self-update (`--update`, §4.6). The
   script waits until the engine says it listens (up to 30 s) and prints
   that line; if the engine ends first, as on a config error, it prints the
   engine's output and exits with 1. An engine still starting after 30 s
   (a large data folder) is left to run, with a note and exit 0, so the
   systemd unit isn't marked failed while the engine keeps running; its
   terminal shows how far it got (`hc read board-engine --lines 30`). It is
   how to restart the engine on the
   node, for example after changing its config: run it there as the
   engine's user (`ssh <node> .local/bin/board-engine-start`, or `sudo -iu
   <user> .local/bin/board-engine-start`; `systemctl --user` fails under
   `sudo -iu`, which sets no `XDG_RUNTIME_DIR`). When the engine doesn't
   answer at the client's address in time, `install` asks it on the node
   itself over SSH (with `curl` or `wget` there); if it answers there, the
   error says the way from this machine (a tunnel or the network) is the
   problem, not the engine: an SSH tunnel must forward to exactly the
   address its key's `permitopen` names (`127.0.0.1`, not `localhost`).
   When the engine's `bind` names one address and the client's address is
   another IP address that isn't loopback, the error says instead that the
   engine listens only on its bind address, and to change `bind` or
   `--url`.
3. It copies the human token to the person's computer
   (`~/.config/herdr-board/<node>.token`), printing it the first time, and
   writes the client config there (`~/.config/herdr-board/client.toml`,
   §12.4) with the node's private address: `--url`, else the node config's
   `public_url`, else its `bind` address (a loopback or unspecified one is
   refused).
4. Moving from single node to remote control: `board engine move --to <node>`
   (with `install`'s `--bin`, `--bind`, `--url` and `--update`) installs the engine on
   the node as `install` does, stops the local engine, copies the data
   folder to the node, starts the engine there, and updates the client
   config. The history is pushed as a git bundle the node clones; the
   uncommitted `runtime/` (run records, inbox, state entries, schedules,
   attach sessions; not the lock) is copied with it, and so is the global
   `workflow.toml`, byte for byte, when the node has none. The global
   `config.toml`'s settings go too (agent profiles, `[review]`, limits,
   `stop_grace`, `due_warning`, `[inbox.weights]`, `[nodes.*]` …): only
   `data_dir`, `bind`, `public_url`, `web_url`, `allow_public_bind`, `tls_cert`,
   `tls_key` and `[update]` (§4.6) are the node's own. A node config with
   nothing else (as `install` writes it) is rewritten with the local
   settings and the node's own, the old file kept as
   `config.toml.before-move`; one with the same settings is kept, and the
   node's config is written only once the local engine has stopped.
   `[nodes.*]` workers are named as herdr-core on the node knows them, so
   check them after the move. Settings that name absolute paths
   (`worktree_root`, an agent's `argv` or `prompt` …) are carried as they
   are, and `move` names them in a warning: they are the
   local machine's paths, which the node may not have. The engine stops when its
   terminal is hung up (SIGHUP, as on SIGINT and SIGTERM) and commits what
   is pending; `move` then opens the data folder once, which commits what
   changed while nothing watched and shows that no engine holds it any more.
   It refuses, before stopping anything, while runs are in progress (their
   agents run under the local herdr-core), when the node's data folder holds
   projects with another history, when the node's `workflow.toml` differs,
   or when the node's `config.toml` has other settings (it names them). A
   node folder without projects (an engine `install` started)
   is moved aside, never deleted. The copy is assembled next to the target
   and moved into place, and running `move` again once the node holds the
   history copies nothing. If a step after the local engine stopped fails,
   the error says so and how to go on: run `move` again to finish, or
   `board engine start` to run the engine locally again (the client config
   still points there). The local data folder is kept as it was. While
   the mods can't reach the engine, the pulse names the address they tried
   (§3.1).

**What the control node holds:** the data folder (§5) is on the control
node: every project's tickets with their bodies and comments, reviews, run
records with their summaries, drafts, schedules and the git history of
them all, and the tokens. Workers hold only the clones, worktrees and the
agents' terminals; clients hold a copy of the human token. For a company's
projects, put the control node where that company's data may be kept.

**Upgrades:** `board engine install --on <node>` with a newer binary replaces
it and restarts the engine; only the engine's own terminal is ended. Runs are
not affected: they are separate terminals, and the engine reconciles them at
start-up (§7.8). Running `install` again with nothing changed changes
nothing. An engine can also keep itself up to date (§4.6).

### 4.6 Updating

An engine that `board engine install` set up keeps itself up to date: it
finds a newer release, checks that this project built it, switches to it
without ending any agent run, and goes back to the version it had if the new
one doesn't come up healthy. Clients notice when they are too old or too new
for the engine (version contract, below), and the data folder is migrated
when a release needs it.

**Which engines update themselves.** Only an engine started by the start
script `install` writes (§4.5), from the binary `install` put there
(`~/.local/bin/board-engine`), with a release version (one built from a `v*`
tag, §6 of the plan). The start script names the version of the update rules
it follows (it starts the engine with `BOARD_ENGINE_UPDATE_RULES=<n>` in its
environment; a script without it predates them); an engine whose script is older (written before this section)
doesn't update itself, and its `update_available` item says to run
`board engine install --on <node>` once (it restarts the engine when it
replaced the start script). Until then such an engine checks and verifies the
signed `SHA256SUMS`, but doesn't download by itself, and its item and the
`cannot_switch` message say how to update by hand (download the platform's
`board-engine`, check it as in
[release signing](release-signing.md#checking-a-release-by-hand), and run
`board engine install --on <node> --bin <file>`, which also writes the start
script). An engine started with
`board engine start` on the person's own computer, or a build that isn't a
release (`bun run build:binaries` from a checkout), checks too but never
switches; it raises `update_available` and nothing else. The same holds for
every engine that can't switch (`update.can_switch` `false` in
`/v1/health`), an installed one with an older start script included: where
this section says a failure raises `update_failed`, such an engine raises
no item and no toast, and neither the pulse note nor Settings calls an
update failed for an old mark. `GET /v1/engine/update` and its log give the
reason. A newer release without an engine for its platform is an
`update_available` there, saying so.

**Channels.** `[update] channel` in the node's `config.toml` (§12.1):

| Channel | Checks | Installs |
|---|---|---|
| `stable` | Yes | The newest release that isn't a draft or a pre-release, by itself |
| `off` | Yes | Never by itself; it raises `update_available` once per version, and `board engine update` installs on request |

A version with a pre-release part (`v0.14.0-rc.1`) is never offered or
installed, on either channel or on request, even when the source serves it
as its latest release: the version in the signature decides, not what the
server calls it. The check says `pre_release` and raises no item for it.

A config without `[update]` (every config written before this section) is
`off`, so an engine that was installed earlier never starts to update by
itself. `board engine install` asks which channel a new node gets
(`--update stable|off` answers it; without a terminal and without the
option, the node gets `off` and install says so) and keeps the channel of a
node config that has one: the same `--update` is taken, another is refused,
naming the setting to change. A node config without a channel isn't asked
about and stays `off`; `--update stable` adds the channel to it. The engine
first checks one minute after it starts
to listen (not at once, so an engine that keeps restarting doesn't check in
a loop) and then every `[update] interval` (default `6h`, at least `1h`); a
changed interval counts at once, from the last scheduled check (§12.5). A
check that fails (network, a server error, or an error on the engine's own
disk, such as a full one) is retried at the next check, without an item; `GET /v1/engine/update` and
the engine's log give the reason, and three failed checks in a row raise
`update_failed` with it, on an engine that can switch. There is one such
item per outage, also across restarts: it goes when a check succeeds again
(a release verifies), and one the person dismissed stays away until then. A
source that has no latest `SHA256SUMS` (no release is published yet) says
`check_failed` with that reason too, but is never one of the three, on any
engine: the source answered, so it ends an outage. A check still running
after **30 minutes**, its download included, is given up as a failed one; an engine that stops gives
up its check at once, so stopping never waits for a release server. While a
switch is under way (below) nothing is checked: a scheduled check is left
out, and one asked for answers the last result.

**Where releases come from.** The project's GitHub releases. A check
downloads `SHA256SUMS` and `SHA256SUMS.minisig` of the latest release
(`https://github.com/aron98/herdr-project-dashboard/releases/latest/download/<asset>`,
which needs no API and no GitHub token) and verifies them (below); the
version and the release date are the ones the signature's trusted comment
names, so the check trusts nothing the server says about the release beyond
the signed files. When they don't verify, it downloads both once more before
it refuses the release: one published between the two requests pairs one
release's file with the other's signature.
Only when that version is newer than the engine's (SemVer) and not marked
failed (below) does the engine download its platform's binary from that
release (`…/releases/download/v<version>/<asset>`). The engine downloads with
plain HTTPS from the control node, honouring `HTTPS_PROXY`, and follows
redirects only to HTTPS (one to plain HTTP is a failed check); it never sends
the human token, a run token or any other credential. `[update] source`
names another server with the same paths (a mirror; tests use a fake one);
the pinned key is checked whatever the source.

Each release carries these assets (built by the release workflow, plan §6):

| Asset | What |
|---|---|
| `board-engine-linux-x64`, `board-engine-linux-arm64`, `board-engine-darwin-arm64` | The engine, per platform |
| `board-linux-x64`, `board-linux-arm64`, `board-darwin-arm64` | The `board` CLI, per platform |
| `board-mods.tar.gz` | The mods' folders, for `board mods install` (version contract, below) |
| `SHA256SUMS` | The SHA-256 of each asset above, one `<hex>  <name>` line each (`sha256sum`'s format); later releases may list more assets |
| `SHA256SUMS.minisig` | A minisign signature of `SHA256SUMS` with the trusted comment `herdr-board v<version> <date>` (the release's UTC time, `2026-12-01T07:00:00Z`) |
| `SHA256SUMS.<key id>.minisig` | During a key rotation only: the same signature by the old key (Trust, below) |

A platform without an engine asset (another operating system or
architecture) raises `update_failed` once per version, naming the
platform (`update_available` on an engine that can't switch, above).

**Trust.** Releases are signed with [minisign](https://jedisct1.github.io/minisign/)
(Ed25519). The project's public key is committed to the repository and
compiled into the engine and `board` binaries; nothing a release, a server
or the config says can add or replace a key. Every one of these must hold,
or the release is refused:

1. `SHA256SUMS.minisig` is a valid minisign signature of `SHA256SUMS`, by a
   pinned key (its key id names one), the trusted comment included (the
   global signature).
2. The trusted comment is exactly `herdr-board v<version> <date>`, so a
   signed file can't be passed off as another release's, and `SHA256SUMS`
   is well-formed: every line is 64 lowercase hex digits, two spaces and a
   name of letters, digits, `.`, `_` and `-`, and no name appears twice.
   The names this engine uses must be there: its platform's
   `board-engine-<platform>` for a switch, `board-mods.tar.gz` for
   `board mods install`, and `board-<platform>` for the workers' command
   (Workers' `board` first, below) when it names one. Names it doesn't use
   are ignored, so a release that adds an asset (a platform, an SBOM)
   doesn't strand an engine already in the field; a release that renames or
   drops one the engine uses is refused by it, and its release notes say to
   update by hand (plan §6).
3. The downloaded binary's SHA-256 is the one `SHA256SUMS` gives for its
   name, and its size is under 256 MB: the download itself stops at that
   size (and `SHA256SUMS` and its signature at 64 KB), so a hostile mirror
   or a man in the middle can't fill the disk before the checks run.
4. The binary, run from its temporary file, prints that version
   (`--version`), as `install` tries it (§4.5), with the contract range it
   serves and its data format (`board-engine --version` prints
   `<version> contract <min_contract>-<contract> data-format <n>`). A line
   without one of these parts is refused; words after them are a later
   engine's additions.

A verified binary that waits is verified again at each check, against the
`SHA256SUMS` just fetched, so one downloaded before a restart isn't
downloaded again; downloads of versions the engine has reached, or that a
newer release supersedes, are deleted.

A download that breaks off is a failed check, retried at the next one; a
complete one that fails a step, or one cut off at the limit, is refused. A
refused release raises `update_failed` with the step that failed, the
download is deleted and the running binary is never touched. A release
refused before its version is known (steps 1 and 2, or a captive portal's
page in place of `SHA256SUMS`) raises it once per source and step, whatever
the server sends each time; once dismissed, it is raised again only after a
release from a check has verified in between, or for a newer engine. A refused
version is marked failed (below) and the engine doesn't download it again;
it never retries with a weaker check: no HTTP, no checksum without a
signature, no other key. A signature by an unknown key is refused, not
skipped. The engine accepts only versions newer than its own, so an older
release, even one properly signed, is never installed by itself.

**A frozen source.** A mirror or a man in the middle can't forge a release,
but it could keep serving an old, properly signed one, so the engine would
never see a newer one. The engine notices two signs of that and raises
`update_failed` with the reason `stale_release`, once per signed version it
is shown: the newest release verifies but is older than the running version
(and the running version is itself a release from this channel: not a
pre-release or a checkout build, which are expected to be ahead), or its
signed date is more than **90 days** before the engine's clock. The item
names the release, its date and the source, and says that if newer
releases exist, the source or the network is serving an old one. It is
informational: the engine keeps checking as before, and a newer release
clears it. A project quiet for 90 days raises it too; dismissing it keeps it
away until another release is seen (D110).

Keys are rotated without stranding an engine. A signature by any pinned key
is accepted: the engine reads `SHA256SUMS.minisig` and, when its key isn't
one it pins, `SHA256SUMS.<key id>.minisig` for each key it does pin (the key
id in hex). A release first pins the new key next to the old one; later
releases are signed with the new key as `SHA256SUMS.minisig` and, while the
old key is still trusted, with the old one as `SHA256SUMS.<old key
id>.minisig`, so engines from before the rotation can still verify them.
A release that retires a key stops signing with it and stops pinning it. An
engine that pins none of a release's keys (one that missed the whole
transition, or after a leaked key was retired) refuses it and says to update
by hand with `install`. Pinning can't revoke a key in engines already in
the field: a leaked key stays trusted by every engine that still pins it,
until that engine updates past the release that retires it or is updated by
hand, so a forged release signed with it is accepted there in the meantime.
The maintainer creates the key pair and keeps the
private key only as a secret of the release workflow and in an offline
backup (plan §6).

**Workers' `board` first.** A switch never strands the clients that agent
runs call: self-update replaces only `board-engine`, never a `board` or a
`board-bridge`. Agents reach the engine through two clients, each of which
speaks a contract (version contract, below):

- the `board` on the worker, for runs without a sandbox; the node check
  reads its contract from `board --version` (§4.3);
- the `board-bridge` sidecar, for runs in an `omac` sandbox (§7.9). The
  node check reads the contract of the bridge installed on the worker from
  `board-bridge --version`, and the engine records the contract each run's
  sidecar sent when it exchanged its code (`POST /v1/runs/:id/bridge`) on
  the run, since a sidecar that is running keeps its binary when the
  person rebuilds the skill.

The new binary's contract range (Trust, step 4) must hold the `board`
contract of every worker that is ready or has a run that hasn't ended, the
control node included when it is a worker; the bridge contract of every
such worker that has one installed; and the bridge contract recorded on
every `omac` run that hasn't ended. While one falls outside it, the engine
doesn't switch, neither by itself nor on request: the verified binary waits
(`update.state` `blocked`), `update_available` names the release and each
worker whose `board` or `board-bridge` must be updated first, with the
command (`board nodes setup --on <worker> --bin <the release's board>`, or
rebuilding the skill from a checkout of the release, §7.9) or the `omac`
runs it waits for, `board engine update --check` and
`GET /v1/engine/update` say `contract_blocked` with the same list, and the
pulse note says the update waits for workers. While no node check has
answered since the engine's start, nothing is known of the clients, so the
switch waits for that too, the same way. The engine looks again after
every node check and after every run ends, and switches once every one is
in range; the person needs to do nothing else (an `omac` run started from
an old bridge holds the switch only until it ends). A worker that is
unreachable and has no run doesn't hold the switch back: when it comes back
after it, it is not ready (§4.3) until its clients are updated, and no run
ends. The CLI and the mods on the person's own computer aren't checked:
they run no agent, and after the switch they say they are too old and how
to update (table below; D109).

**Switching.** With a verified binary ready and the workers' `board` in
range:

1. The binary sits in a temporary file in the binary's own folder
   (`~/.local/bin/.board-engine-<version>.download`, mode `0755`), so the
   switch is a rename on one file system.
2. The engine waits for a quiet moment: no run `starting`, no write request
   or integration in progress, and no `omac` run whose bridge has yet to
   exchange its code (§7.9). It then stops starting anything new, refuses changing requests with a 503
   `updating`, commits what is pending (as on SIGHUP, §4.5), and records the
   switch in `~/.local/state/herdr-board/update.json` (from, to, when, and
   the data folder's last commit; when git can't name it, though the folder
   has commits, the switch is refused).
3. It keeps the running binary as `~/.local/bin/board-engine.previous`
   (replacing an older one) and renames the new binary into place.
4. It starts the start script with `--update` in a kept herdr-core terminal
   of its own (labelled `board.update`), so the script outlives the engine's
   terminal. The script ends the engine terminal, which commits and exits as
   on SIGHUP, and starts the new engine as it always does.

If a step fails, or the script hasn't ended the engine within 60 s, the
engine undoes the switch and runs on: it puts its binary back, forgets the
switch in `update.json`, takes changes again and starts its work again, in
that order, and only then says so: the switch's result is `refused` with the
reason, `update_failed` is raised, the version isn't marked failed, and the
next check tries again. There is one such item per version: while the reason
stays the same it isn't raised again, dismissed or not, and another reason
raises a new one in its place. No step of the undo that fails keeps the engine
from taking changes. Work that doesn't start again (the dispatcher, the
scheduler…) is tried until it does, and `/v1/health` names it meanwhile
(`problems.stopped_parts`, §13.3). When the binary can't be put back, the
switch stays recorded and the reason says so: the engine tries again at the
next switch, and its next start goes back (below).

Agent runs are separate terminals: they keep running while the engine
restarts, and the new engine reconciles them (§7.8), as after any restart.
Clients lose the change feed and attached terminals for the restart and
reconnect; the feed answers their old cursor with `reset: true` (§13.1).
The clients agents use, `board` and `board-bridge` (its sidecar for the
code exchange, its in-sandbox `board` for everything else), retry a
request answered with a 503 `updating`, and one that can't connect after
such an answer, for up to 10 minutes counted from the first such answer
(longer than the probation's limit of 3 minutes plus 60 s, a previous
engine's start after a rollback, and the switch itself) before they fail as
before, so a submit made during a switch or a probation (below) goes
through once the engine takes it; the CLI does the same for the person. A
change is only sent again when the engine can't have taken it: it answered
`updating`, or the connection was refused or its host not found. When the
connection breaks or times out after that, the command fails and says that the
change may have been done (the sidecar tells the in-sandbox `board` with a 502
`engine_no_answer`); what only reads is asked again. The mods and the web
board don't repeat a change by themselves: they show the refusal, which says
the engine is updating, and load again when it answers again; the pulse
note says so too. On
macOS the downloaded file has no quarantine attribute (it doesn't come from
a browser); if the system refuses to run it anyway, step 4 of Trust fails
and nothing is switched.

**Health check and rollback.** The new engine is **healthy** once, within
**3 minutes** of its start: it holds the data folder's lock with any
migrations done (below); it answers its own `GET /v1/health` at its bind
address, with the human token and over TLS when configured; the control
node's herdr-core answers; and it then keeps running for 60 s more. A
`degraded` status (an unreachable worker, an invalid ticket file) still
counts as healthy: it says nothing about the new binary. Until it is healthy
(the **probation**), a new engine that migrated the data folder at this
start changes nothing in it: changing requests are a 503 `updating`, no run
or schedule starts, and it reconciles runs (§7.8) only once it is healthy;
it serves reads. The probation's last step, right before the engine records
that it is healthy, is the housekeeping of every start: tickets move out of
removed states (§6.4), the inbox is pruned (§11) and the copy of
`config.toml` is brought up to date (§12.5). A new version that can't do
that on the migrated data isn't healthy: it tries again until its time is up
and is then rolled back. The previous engine does the same housekeeping at
its own start, so a rollback across a migration (below) has nothing to carry
back. Once it is recorded as healthy nothing goes back any more, so the
engine takes changes at once and then starts its work, runs reconciled
first; a part that doesn't start is tried until it does, and `/v1/health`
names it (`problems.stopped_parts`). An engine that can't record it within
10 s after the two times above stops trying, since the script goes back. A switch without a migration needs no
such wait: both engines read the same format, so the previous one picks up
the runs (their records and token hashes in `runtime/runs.jsonl`) and the
committed ticket changes that the new one made. The engine records
that it is healthy in `update.json`; the start script waits for that record
and for the engine's terminal to be still running at its end. The script
doesn't probe the engine itself, so a new binary that writes the record
wrongly isn't rolled back by it; the signature, the release workflow's
smoke tests and the `--version` try (Trust) are what stand against such a
binary (D106).

When it doesn't come in time, or the engine exits first, the script ends
the new engine's terminal and moves `board-engine.previous` back into place.
That previous binary, not the shell script and not the new one, then
(`board-engine --switch-back`) restores the data folder if a migration ran
(below) and records the version as **failed** in `update.json` with the
reason (the new engine's last output lines); the script starts it. If the
data folder can't be restored, no engine starts, the script says why, and
its next start tries again. A reboot or a crash of the script
during the probation counts as a failure: at its next start, the script
finds the unfinished switch in `update.json` and switches back. A new engine
that isn't healthy and still runs 6 minutes after its start has lost its
script: it runs the start script itself, in a terminal of its own
(`board-update-back`), which does the same, and again every minute until it
is ended. A version that never ran isn't marked failed: after a power cut
between the record of the switch and the start of the new engine, when
herdr-core couldn't start it, or after an undo that couldn't put the binary
back, going back ends the switch as `refused`, with that reason, and the
next check tries again. The script says whether it started the new engine;
at a later start the new engine's own mark in `update.json`, made as it
starts, or a migrated data folder says so. A script that goes on after the
engine undid the switch finds nothing to go back from, and marks nothing
failed. The start `board engine install` makes doesn't: the binary it just put
there stays. A failed version is never tried again by itself; the engine waits
for a newer release. `board engine update` installs it on request, which
clears the mark once that version runs, and so does `install` with that
version. A version whose binary was only refused (never run) loses its mark as
soon as the binary verifies.

**Version contract.** `GET /v1/health` reports the engine's `version` and
its **contract**: `contract`, an integer raised with every change of the API
that breaks a client, and `min_contract`, the oldest contract the engine
still serves. Changes that only add (a field, an endpoint) keep the
contract. Every client knows the contract it speaks, the one of the source
it was built from, and sends it with every request (`Board-Contract: <n>`
header; a WebSocket's first message carries `"contract"`): the CLI, the
mods, the `board` on workers and the `board-bridge` sidecar. The sidecar
sends its own contract on everything it sends the engine, the code exchange
included; it doesn't pass on anything from the sandbox (it forwards only
the body, §7.9), and the in-sandbox `board` is the same binary, so it
speaks the same contract. A client that sends none speaks contract 1 (every
client built before this section). `board --version` and
`board-bridge --version` print `<version> contract <n>`.

The contract is 2, and the engine still serves 1. Contract 2 lets an inbox
item have no project, which the engine's update items and the pool's
`accounts_exhausted` item need (§11); a client of contract 1 breaks on one,
so the engine leaves both out of the inbox and the pulse it answers such a
client with.

The engine checks the contract after the credential and before anything
else: after the token (§13.2), so a request without a valid one gets its
401 and learns nothing about the engine's version or contract; for the
bridge exchange, after the code is checked and before it is spent; for a
WebSocket, with the token in its first message. A mismatched client, an
agent's `board` or a sidecar with a run token included, never changes
anything: a contract outside `min_contract`…`contract` is a 409
`contract_mismatch` whose details are `{ client_contract, contract,
min_contract, version }` (a WebSocket closes with 4426 and the same text).
A `Board-Contract` that isn't a whole number of 1 or more is a 400
`invalid_request` naming the header, and a first message whose
`"contract"` isn't a whole number closes the WebSocket with 1008, so a
garbled header is never read as contract 1. Web sign-in
(`POST /v1/session`) is checked once its token is.
`GET /v1/health` and the `/v1/engine/update` endpoints are exempt, so any
client can still report and update. The bridge's routes are not exempt:
they are the ones that change tickets, where a client that means something
else by a request would do harm, so the switch waits for the bridge instead
(above).

| Client's contract | CLI | Mods | Web board |
|---|---|---|---|
| Within `min_contract`…`contract` | Works; `board engine status` shows both versions | Work | Served by the engine, so always matching |
| Below `min_contract` (client too old) | Every command but `board engine status`, `board engine update` and `--version` is refused (`contract_mismatch`); it says its version, the engine's, and how to update it (a release's `board`, or a build from the checkout) | Stop calling the engine; the pulse's Inbox row says the mods are too old and to run `board mods install` | n/a |
| Above `contract` (engine too old) | Refused the same way; it says the engine is older and to run `board engine update` | The pulse says the engine is older than the mods, and says the same | n/a |

A client of a matching contract that uses something a newer engine added
gets that endpoint's 404 and says the engine is older than it (by
version). `board mods install` installs the mods of the engine's version
from that release's `board-mods.tar.gz`, verified as above, when the
checkout's mods (or `--from`) don't match the engine's contract; it takes
the release from `[update] source` in this machine's `config.toml` when
set. When that release's mods can't be had (no such release, a refused
signature or checksum, mods of yet another contract), it installs nothing,
says which side is older and why, and says to update the engine
(`board engine update`, when the engine is the older side) or to run
`board mods install` from a checkout of the engine's version. A web page
left open across an update reloads itself when its WebSocket reconnects to
an engine of another version than the one that served it (named in the
page's HTML, `<meta name="board-version">`), or when the engine refuses its
contract. It reloads at most once every 30 seconds, and after three reloads
in a row that the engine still refuses it stops and says so (D132). A worker whose `board` speaks a contract
outside the engine's range is not ready (§4.3), since its runs couldn't
submit; one whose installed `board-bridge` does is not ready for `omac`
runs (§7.9), which then start on no node where that is so; another version
within the range stays a warning. A sidecar whose exchange is refused with
`contract_mismatch` answers the run's agent with a 503 `bridge_unavailable`
that says the bridge is too old or too new and how to rebuild it.

**Data folder migrations.** The data folder records its **data format**, an
integer, in `data-format` at its root (§5.1), committed with the rest. A
data folder without the file is format 1 (every data folder made before
this section), unless it has no commit yet: an engine commits what it
finds (§5.6), so such a folder is new (or filled by hand) and gets the
newest format written. A data folder without the file whose history has
it is refused instead: the file was deleted from a folder already
migrated, and the engine says to put it back rather than run every
migration again on migrated data. Each engine knows the newest format it understands; at
start-up, before it serves requests:

- A data folder of an older format is migrated step by step, one format at
  a time. What changed while the engine was stopped is first committed as
  usual, with its authors (§5.6: hand edits as `manual`). Each step then
  runs only after a git commit of the data folder (the commit message names
  the step; it marks the point, and is empty when nothing else changed),
  rewrites what it needs, writes the new
  `data-format` and is committed itself, its message listing the files and
  tickets it changed as `system`. A step that changes a file under
  `runtime/`, which git doesn't keep, first copies it to
  `<name>.before-format-<n>`. A step that fails puts the data folder back at
  the last commit (tracked files restored, files the step created removed,
  ignored ones included, and the directories it made);
  the engine then doesn't start and prints the step and the reason. The
  migrations finished before it stay.
- A data folder of a newer format than the engine understands is refused:
  the engine doesn't start, and says the data folder's format, the newest
  it understands, and the two ways on: a newer engine, or the data folder
  restored to the commit before the migration (it names it). There is no
  silent downgrade.
- When an update that migrated is rolled back, the switch-back restores the
  data folder to the commit made before the first step, after keeping its
  migrated state on a branch `update-rollback/v<version>` (for looking into
  the failure), and puts back the `runtime/` files the steps copied, so the
  previous engine finds a format it understands. Nothing made through the
  engine after the migration is lost: the new engine changes nothing in the
  data folder during its probation but the housekeeping at its end (above), so
  runs and ticket changes made while it ran are the ones made before the
  switch, kept by the restored commit and the restored `runtime/` files (the
  runs' records and token hashes in `runtime/runs.jsonl` included). Requests
  refused with `updating` during the probation reach the previous engine when
  their clients retry. A file edited by hand during the probation keeps its
  edit when the new engine committed it as `manual` (§5.6), the migration
  left that file as it was and the previous engine can read it; the edits are
  one commit on top of the restored one. Any other file changed since (one
  the migration rewrote, so it is in the new format, one written by hand that
  the previous engine can't read, such as a file made in the new format, or
  one the new engine ended before committing) goes back,
  and its change is only on the branch. The rollback item, and with it `board
  engine status`, names the branch, the files carried back and the files that
  weren't. An edit made while a migration step runs can't be told from the
  step's own changes: it is on the branch, but isn't named.
- `board engine move` and `install` refuse a node engine that doesn't
  understand the data folder's format.

**Inbox and pulse.** Update items have no ticket or project, so they show
in the unfiltered inbox only (§11):

| Kind | When | Open while |
|---|---|---|
| `update_available` | A newer verified release that this engine doesn't install by itself (channel `off`, an engine that can't switch: one `install` didn't set up, an old start script), or one that waits for workers' `board` or `board-bridge` (above); once per version | Until dismissed, or an engine of that version or newer runs |
| `update_failed` | Only on an engine that can switch: a refused release, three failed checks in a row (once per outage), a rollback (with its reason and, after a migration, the branch), or a frozen source (`stale_release`, above; once per signed version) | Until dismissed or a later update succeeds (an engine of the refused version or newer runs; for one without a version, or `stale_release`, a newer engine than the one that raised it); a `stale_release` one also until a newer release verifies, and one for failed checks until a check succeeds again |
| `update_done` | The engine runs a new version after a switch | Until dismissed, for at most 24 h |

`update_failed` also posts a toast (§3.2). The pulse drawer's Inbox row
names the update state in its note: a switch under way, an update available, one waiting for
workers' `board` or `board-bridge`, the version an update failed for, or
for 24 h the version just installed; and, from the version contract, mods
or engine too old.

**Manual commands.** `board engine update --check` asks the engine to check
now (`POST /v1/engine/update/check`) and prints what it would do: the
running version, the newest release, whether it verifies, and whether it
would install it (and why not: the channel, a failed mark, an engine that
can't switch, workers whose `board` or `board-bridge` must be updated
first). `board engine update` asks the engine to install the newest release
now, whatever the channel and a failed mark (never past workers' clients out
of range), and waits until the new engine is healthy or rolled back,
printing which. Both go through the API (`/v1/engine/update`, §13.3), so
they work from any client; `GET /v1/engine/update` only reads the last
check's result and changes nothing. Against an engine built before
these endpoints, both say how to update it by hand: get a newer
`board-engine` (from a release or a checkout), then `board engine install
--on <node> --bin <file>` on a node, or stop the engine and `board engine
start --bin <file>` on this computer. `board engine status` shows the
version, the previous version kept, the channel and the last update's
result.

### 4.7 Guided setup

Three commands do what the topologies of §4.3 and §4.5 need, so a person
doesn't do it by hand: `board setup` once on their computer, `board nodes
add` once per worker, and `board doctor` whenever something doesn't work.
**Every change** they make to the person's computer or another machine
(a file, a key, a `known_hosts` entry, the config, a service) **is shown
first and made only when the person agrees** (`--yes` agrees to all; with
`--json`, what is shown goes to standard error). One the person declines is
printed as what to do by hand, and the command goes on. One that fails
(`hc machine add`, installing `board`, a write over SSH) is printed with why
and what to do by hand, and is left to do the same way: the command goes on
with every step that doesn't need it, lists the steps that do as left to do,
and exits with 1 at the end. Nothing changes
`authorized_keys` or sshd's config without asking, and nothing changes
sshd's config at all. Running a command again with nothing changed changes
nothing and asks nothing.

**Progress:** `board setup`, `board nodes add`, `board engine install`,
`board nodes setup` and `board nodes connect` (its logins to the control
node) name each step that can take long (a compile, a copy, a login, a
script on another machine, starting the engine) and its machine on
standard error before it starts ("Copying board-engine to server…",
"Logging in from gpu-box to the control node as homelab…"), so standard
output stays the answer (`--json`). In a terminal the line has a spinner
and the time so far, and stays, with the time it took, when the step took
a second or more, or marked "failed" when it failed (a program that
exited with an error: a failed login or copy, a timeout); a step that
only asks something ("Looking for the tunnel's key on gpu-box") isn't
failed by a "no". Without a terminal it is a plain line. A compile keeps
`bun build`'s own output off the terminal, and shows it only when the
compile fails. Ctrl+C takes the spinner's line away before the command
ends. A step that takes longer than it usually does says so once, and
what it waits for (the machine to answer over SSH, through its
`ProxyCommand`, the engine to answer).

**`board setup`** asks where the engine runs (`here`, or the SSH host of an
always-on machine) and how workers and this computer reach it: the same
**network** (a private address; one outside Tailscale needs `tls_cert` and
`tls_key`, §13.1, which the person writes into the config first), **Tailscale**
(the engine listens on the machine's Tailscale address, from `tailscale ip
-4` there), or **tunnels** (the engine listens on `127.0.0.1`; every other
machine keeps an SSH tunnel to it). `--engine`, `--reach` and `--bind` answer
without asking. With tunnels it also asks whether to open the web board to
the tailnet with `tailscale serve` (`--tailscale-serve`, below).
- Here: it creates the global config with `bind` (a config with another
  `bind` is refused, naming both), runs `board init` and `board engine
  start`, and writes `client.toml` with the engine's URL when it isn't the
  default (its first line says `board setup` wrote it).
- On another machine: with tunnels, it first makes a tunnel key on this
  computer (`~/.ssh/board-tunnel-engine`), adds its restricted line
  (below, with `-L` to the engine's address only) to the machine's
  `authorized_keys`, logs in once to accept the machine's host key, and
  writes and starts a tunnel service here (below). That login checks the
  route: only when it works is the service written; when it fails, the
  command says why, the service isn't written and the tunnel is left to do
  (running `board setup` again once ssh here reaches the machine with the
  tunnel's key). Without the line there (declined, or its write failed) the
  key can't log in, so the login and the service aren't offered and are
  left to do. A step of these that fails (the login, the write of
  `authorized_keys` there, starting the service) fails the command as
  above. Then it runs `board
  engine install --on <host> --bind <bind>` (§4.5), with `--url
  http://127.0.0.1:<port>` for a tunnel; not when one of the tunnel's
  steps was declined or failed (the install is left to do, since its `client.toml`
  would name a tunnel that isn't there), and not when `client.toml` names that
  machine (at that URL) already and the engine there answers with this
  computer's token (`board engine update` updates it). The install asks for a
  new machine's update channel (§4.6); with `--yes` it isn't asked, and is
  `off`. An install that
  fails is left to do, and the command exits with 1.
- **`--tailscale-serve`** puts [`tailscale serve`](https://tailscale.com/kb/1312/serve)
  in front of an engine on `127.0.0.1`, here or on another machine, so any
  device on the tailnet opens the web board at
  `https://<machine>.<tailnet>.ts.net`; the engine's `bind` and the workers'
  tunnels stay as they are (`--reach` is `tunnel` when it isn't given; an
  engine on another address, or one that serves HTTPS itself, is refused). It
  can be added to an engine that is set up already: its address comes from its
  own config, whatever its port on `127.0.0.1` (`localhost` is refused, naming
  `127.0.0.1:<port>`: an engine there may listen on `::1` only, as it does on
  macOS; a different `--bind` is refused, as are a `--reach` other than `tunnel`, and `--bin` for an engine
  that runs), and when this computer reaches it (`client.toml` names that
  machine, or the engine there has this computer's token), its install, this
  computer's tunnel, the key's line in `authorized_keys` and `client.toml`
  stay as they are. Before anything is asked or changed it refuses, and exits
  with 1: an engine whose config has another address or HTTPS, one that
  answers but is too old (below), one here that runs but doesn't answer at the
  address in its config (`bind` changed since it started) or couldn't start
  again for `web_url` (settings it would refuse, or a `client.toml` that
  `install` or `move` pointed at another machine), one on another machine that this
  computer is set up for but that doesn't answer, or that has to restart for
  `web_url` but has no `~/.local/bin/board-engine-start` (§4.5; the message
  gives the command to run on that machine instead), a machine whose answer
  can't be read (what its login shell prints is ignored), and an engine that answers
  but isn't the one on the machine named: with `--engine here` (the default),
  this computer's port can be its tunnel to the engine's machine. An engine
  is this computer's only when one here holds the data folder's lock (§5.6).
  On any machine, its `Board-Engine-Id` (§13.2) must be the one in
  `runtime/engine.lock` of the data folder there, which is random at each
  start, and it must have read the `config.toml` that is there (`version` in
  `GET /v1/settings`). The same engine must answer at the exact address
  `tailscale serve` is given, asked on its own machine (on another one over
  SSH with `curl`, which must be installed there). `here` is also refused, tunnel up or
  not, when no engine runs here and `client.toml` names the machine it was
  installed on; the message gives the command with `--engine <that machine>`. An
  engine here that isn't running is started first. On the engine's machine it asks Tailscale for its
  state and its name, and what it serves; then, each shown and made only with
  a yes, it runs `tailscale serve --bg --https=443 http://127.0.0.1:<port>`,
  adds `web_url` (§13.2) with that name to the engine's config, and restarts
  the engine if it runs without it. It says where the web board is only once
  the engine's settings have that `web_url` in use, and otherwise fails. The
  port and the config are read again after each question: a port in use by
  then is left alone, a setting changed meanwhile is kept, and the config is
  replaced in one step, keeping its permissions and a symbolic link to it.
  Running it again changes nothing. A `web_url` with that name and another port, set by hand, is kept, and its
  port is the one served. It stops, changing nothing, saying why and what to
  do, and exits with 1 (the rest of the setup goes on) when Tailscale is
  missing, doesn't answer or isn't signed in; when HTTPS certificates are off
  for the tailnet; when the port serves something else already, or anything
  through Tailscale Funnel (the existing serve settings are kept); when
  `web_url` names another machine; or when the engine is too old. `web_url` is
  written only once the running engine's settings schema (`GET
  /v1/settings/schema`) lists it: an engine from before it, whose schema lacks
  it or which has none (404), would refuse its config and not start again.
  Only a failed connection counts as an engine that isn't running. A
  `tailscale serve` that fails, or ends without serving, sets no `web_url`;
  when it serves and `web_url` then can't be set, the message says both. An
  engine here that runs outside herdr-core can't be restarted by setup: the
  restart is left to do, and the command exits with 1. It
  never uses Tailscale Funnel, which would put the board on the public
  internet. To turn it off: `tailscale serve --https=443 off` on the
  engine's machine, remove `web_url` from its config and restart the engine.

**`board nodes add <name> (--ssh <target> | --tunnel)`** adds a worker. The
worker is the machine `--ssh` names (as SSH reaches it from here and from the
control node), or this computer. The control node is the machine
`client.toml` names (as `install` wrote it), or `--control`, or this
computer when the engine runs here.
1. **The worker:** it checks, and fixes with the person's yes, `~/.local/bin`
   on the `PATH` of a non-interactive SSH shell (the line of §4.5 at the top
   of `~/.bashrc`, or `~/.zshenv` for zsh), herdr-core (a different version
   from the control node's is a warning; none stops it), `board` (as `board
   nodes setup`, §4.3; on this computer, a compiled `board` copies itself;
   a `board` there already is kept only when it runs, `--version`, in a
   non-interactive shell as agents run it, and one that doesn't, such as a
   wrapper whose `bun` isn't on that `PATH`, is replaced with the person's
   yes; after the install it runs the check again, and a `board` that
   still doesn't run, one earlier on that `PATH`, say, is a warning and
   left to do), git's identity (it asks for `Name <email>`; an email alone is taken
   and its name asked for, and any other answer is said to be neither and
   asked again, three times), and what `board nodes check` finds there
   (below, each finding a warning, as `board doctor` says it), adding the
   agent's trust of `worktree_root`.
2. **With `--tunnel`** (a worker behind NAT or a VPN, which the control node
   can't reach): a key on the worker (`~/.ssh/board-tunnel-engine`); its
   restricted line in the control node's `authorized_keys`; the control
   node's own key (`~/.ssh/id_ed25519.pub`, made with the person's yes if it
   has none) in the worker's `authorized_keys`, as `from="127.0.0.1,::1"
   <key>`, so it is accepted only through the tunnel; and a tunnel service on
   the worker, after a first login that accepts the control node's host key,
   `-L 127.0.0.1:<api port>:<engine address>` (the engine's API for its
   agents, at the address its `bind` names, `127.0.0.1` for `0.0.0.0`) and
   `-R 127.0.0.1:<port>:127.0.0.1:22` (its SSH server for the control
   node's herdr-core). The service connects to the control node as the
   *worker* reaches it, which may not be the name it has on this computer
   (an alias from this computer's `~/.ssh/config`): `--tunnel-host` (with
   `--tunnel-proxy`, a `ProxyCommand` such as AWS SSM's), else the host the
   worker's tunnel service names already, else, on this computer, the
   control node's host; for a worker over `--ssh` it asks for a host (that
   one by default) and a `ProxyCommand`. The first login from the worker
   checks the route: only when it works is the service written; when it
   doesn't, the command says why and asks for another, and with none the
   tunnel is left to do; `--yes` asks for no route and points at
   `--tunnel-host` and `--tunnel-proxy` instead. A rerun logs in once more
   along the route of the service it wrote, without asking: when that
   fails it says so, points at those options and is left to do, and the
   service is kept. The service is offered only once the key's line
   is on the control node. An engine with TLS is refused (its certificate
   doesn't name `127.0.0.1`), as is an IPv6 `bind`. `<port>` is `--port`,
   else the one the worker's tunnel key or machine has already, else one
   from the worker's name (20000 to 29999), or the next one up when another
   worker's tunnel key (its `permitlisten`) or machine (`hc machine ls`)
   uses it; a `--port` in use is refused. The worker's SSH server may
   listen on `127.0.0.1` only. The control node then logs in once through
   the tunnel, accepting the worker's host key (asked for unless its
   `known_hosts` has `[127.0.0.1]:<port>`); when an earlier step was
   declined or failed the tunnel isn't up, so that login isn't tried but
   left to do. When one of these steps is
   declined or fails (a login from the worker or from the control node
   included, which fails the command: the worker isn't usable), the
   tunnel isn't complete: step 3 is skipped and left to do
   (running `nodes add` again once the tunnel is made), since herdr-core
   and the engine would get a worker they can't reach. Last, however far
   the tunnel got, it checks that
   sshd on the control node drops a dead session (`ClientAliveInterval`,
   from `sshd -T` when it may, else the first value in the readable
   `/etc/ssh/sshd_config.d/*.conf` and `/etc/ssh/sshd_config`): with none,
   Ubuntu's default, sshd keeps a tunnel's session after its network went,
   and with it the worker's port, so the tunnel's reconnects fail ("remote
   port forwarding failed") until it is killed. That is a warning, with
   the lines to add (`ClientAliveInterval 15`, `ClientAliveCountMax 4` in
   `/etc/ssh/sshd_config.d/10-board-tunnels.conf`) left to do; a config it
   can't read (on an Ubuntu cloud image it is root's alone) is a warning
   too, with how to check it and the same lines left to do.
3. **The control node:** `hc machine add --name <name> <target>` (`<target>`
   is `--ssh`, or `<user>@127.0.0.1:<port>` through a tunnel); a machine of
   that name with another target (its `--ssh` one, before a tunnel; a
   missing user is the control node's, a missing port 22, and hc's own
   spelling `ssh://<user>@<host>:<port>` is the same target) is shown with
   both and replaced with the person's yes (its terminals keep running):
   the new target is added as `<name>-board-new`, the old machine removed
   (`hc machine rm`) and the new one renamed (`hc machine rename`), so a
   target that can't be added leaves the old machine as it was; a step that
   fails says what state herdr-core is left in and how to finish. hc adds
   a herdr-core once: when it refuses the new target as the one it knows
   under `<name>` already (`already_added`), the old machine is removed
   first and the new target added, and the old one added back if that
   fails. One reached through `--via` is kept. When herdr-core couldn't add
   or replace the machine, the config and the restart are left to do with
   it. Then the worker's
   section appended to its config: `[nodes.<name>]` with `roles =
   ["worker"]`, `runtime = "<name>"` and, through a tunnel, `engine_url =
   "http://127.0.0.1:<api port>"`. A config that declares no control node
   gets `[nodes.self]` with its default roles too (`["control", "worker"]`),
   since a config with nodes must name it (§12.1); it asks first whether
   the control node takes agent runs too (`worker`, the default, also
   without an answer or with `--yes`, which says how to make it the engine
   only by hand) or runs the engine only (`control`:
   `roles = ["control"]`, and the top-level `default_node` set to this
   worker), since a server meant for the engine alone isn't ready to be a
   worker (it has no `board`). The result is checked as
   the engine would check it before it is written. A `[nodes.<name>]` that
   is there already is kept when it says what this run would write;
   otherwise the command shows it and what it would become (`"worker"`
   added to its `roles`, `runtime` and `engine_url` set; without a tunnel,
   an `engine_url` on loopback, a tunnel's, removed and any other kept; its
   other keys kept) and changes it with the
   person's yes. Then it restarts the engine with its start script (§4.5);
   an engine here is restarted by hand.

**Tunnel services** run `ssh -N` with the tunnel's key only, `BatchMode`,
`ExitOnForwardFailure`, a 20 s `ConnectTimeout` and keep-alives every 15 s
(a dead connection ends within about 45 s), every forward with an explicit
`127.0.0.1`. `ConnectTimeout` ends a try that gets no answer until the
server's banner; after the banner, ssh ends any read that waits longer than
the keep-alives allow (15 s × 3) from the start of the connection, so a
proxy that stalls during key exchange or the login ends a try within 45 s
too. A try therefore never hangs for good, whatever the proxy does: the
service relies on these two bounds of ssh's and on the service manager, not
on the proxy's own timeouts. The logins guided setup tries along a route
(below) end after 60 s at the latest. On Linux they are systemd user units
(`~/.config/systemd/user/board-tunnel-<id>.service`, restarted 10 s after
they end, without limit; a worker needs lingering to keep one up while nobody
is logged in); on macOS launchd agents (`dev.herdr.board-tunnel.<id>`, kept
alive, at login, started again 10 s after they end, `ThrottleInterval`). The
service manager restarts the tunnel at that fixed interval, never backing off,
so no `autossh` is needed, and a tunnel comes back by itself within about a
minute after sleep, a network change or a proxy that failed for a while. A
`ProxyCommand` in `~/.ssh/config` (such as AWS SSM's) works: the service's
`PATH` has `~/.local/bin`, `/usr/local/bin` and, on macOS,
`/opt/homebrew/bin`. A computer that is both a client and a worker has one
tunnel: the worker's, which forwards the engine too.

A tunnel service the board didn't write (a launchd agent or systemd user unit
in the home folder that runs `ssh` or `autossh` with forwards, such as one
made by hand before guided setup) that forwards one of the ports the board's
tunnel needs would keep it from listening; `autossh` also waits longer and
longer between tries, so one can stay down long after the network is back.
Its command line is read as its service manager reads it: a systemd user
unit's (in `~/.config/systemd/user` or `~/.local/share/systemd/user`) first
`ExecStart=` in `[Service]`, continued over lines that end in `\`, with its
quotes and the variables of its `Environment=` lines; a launchd agent's
`ProgramArguments` (with `Program` as the program, when it names one; a
binary plist is turned into XML first); and a command it runs through
`sh -c`. Its forwards are `-L`, `-R` and `-D`, alone or in a cluster of
flags (`-fNL`), and `-o LocalForward`, `RemoteForward` or `DynamicForward`;
one to a Unix socket listens on its port, one that listens on a socket has
none. Not seen, so such a service isn't found: forwards it takes from
`~/.ssh/config` or a file given with `-F` (under the `Host` it names),
variables from `EnvironmentFile=`, an `ExecStart=` from a drop-in,
template units (`name@.service`), and services outside the home folder
(`/etc/systemd/system`, `/Library/LaunchDaemons`), which only root can stop.
The board's tunnel then keeps failing to listen, which `board doctor`
reports.
`board setup` and `board nodes add` show such a service, its state and the
ports, and with the person's yes replace it (with several, each is asked
first, and none is stopped unless every one is accepted): they stop it
(`launchctl bootout`, or `systemctl --user disable --now`), move its file to
`~/.config/herdr-board/replaced/` (from where it can be put back), and then
write or restart theirs. They do so only once the board's route is known to
work, so the worker is never left without either; this holds on every run,
also when the board's service is written already and kept: a login with the
tunnel's key along the route its service uses (its host and `ProxyCommand`)
comes first, and when it fails (ssh's own failure, or no answer within its
time), the hand-made service is kept and not offered, and the board's isn't
written or changed (left to do). Declined, the board's service isn't written
(or, already written, can't listen while the other runs, which they say) and
the tunnel isn't complete (left to do, as above). Other services, and ones on
other ports, are left alone. When the services can't be listed (the scan
fails), the board's service isn't written or restarted next to one it
couldn't see: they say why, and it is left to do; `board doctor` warns. A worker's tunnel that an older
`board nodes add` wrote on a computer that is a client too, and that
`board setup` keeps, is rewritten with today's ssh options (the same tunnel)
with the person's yes, once its route works; declined, it is left to do.

**Restricted keys:** a tunnel key's line in `authorized_keys` is
`restrict,port-forwarding,permitopen="<engine address>",permitlisten="127.0.0.1:<port>",command="/bin/false"`:
it forwards only to the engine and listens only on its own port, with
no shell, command, terminal, agent or X11 forwarding. sshd has no
`permitlisten="none"`, so a client's key, which needn't listen, may listen
only on `127.0.0.1:1`, which sshd can't bind for a user. A key already in the
file with other options (another port, say) has its line replaced. On a
computer that is both a client and a worker, `board setup` and `board nodes
add` share the key: `nodes add` writes the worker's line, which reaches the
engine too, and `setup` keeps the key's line only when it is exactly the
restricted line for the engine with that line's `permitlisten`s and
comment; any other line (one that doesn't reach the engine, a looser or
hand-edited one) is replaced by that, keeping its `permitlisten`s and its
comment (without characters a comment there may not have), so neither
undoes the other.

**`board nodes check`** looks, on the machine it runs on, at what agent runs
need besides `board` and git: each agent command on the `PATH` (the global
config's profiles' `argv[0]`, `claude` for a built-in profile it doesn't
replace, none for an omac profile, §7.9); and for Claude Code its login (a
credentials file, an account in `~/.claude.json`, an API key or Bedrock or
Vertex in the environment or its settings) and whether it trusts
`worktree_root` or a folder above it (`~/.claude.json`); `--trust` adds that
trust. The engine's readiness check (§4.3) runs it on each worker, when
`board` there has it, and reports what it finds as **warnings**: a heuristic
holds no run back. The same check reads the worker's clock; one more than
60 s off the control node's is a warning too.

**`board doctor`** checks from this computer and prints one line per finding
(`✓`, `!` a warning, `✗` a problem), exiting with 1 when there is a problem:
`client.toml` naming `localhost` (a tunnel key permits `127.0.0.1`), each
tunnel service here (up; just started, a warning; not running; or failing:
ended with an error and waiting to be restarted, or given up on; with its
restarts and last exit, the command that shows why, and the one that
restarts it), each tunnel service made by hand that forwards one of the
board's own ports (below), the token, whether
the engine answers (if not: where it runs, and that the tunnel or the
engine is the thing to look at), its version against this `board`'s, this
computer's clock against the engine's (its `Date` header), the web board's
outside address when the engine has one (`web_url`, §13.2; below), and every node,
which the engine checks now for it (`POST /v1/nodes/check`, readiness
included, not the last periodic check's): unreachable (herdr-core's reason),
not ready (each problem), each warning (the workers' agents, their clocks,
and on each worker a `sandbox = "omac"` profile can run on, what omac runs
need there, §7.9), or ready, and the board's GitHub App, which the engine
checks now too (`POST /v1/forges/check`, §8.6): its key, and its
installation and permissions on each project's GitHub repository. A last
line counts the nodes with problems, the App's problems (when the engine
checks it) and the warnings of both; with `--json` it prints the findings
and the engine's answer about the nodes. A node that is unreachable or not
ready is a problem. It changes nothing.

For `web_url` it sends a sign-in without a token to that address and to the
engine, and compares the engine ids in the answers (`Board-Engine-Id`,
§13.2), so nothing that answers there is sent the token. An address that
doesn't answer is a problem when the engine runs on this computer (it holds
the data folder's lock here), and a
warning otherwise, since this computer may not be on the tailnet. One that
leads to something else, to another engine or to none (502), or from which
the engine refuses sign-ins (it hasn't restarted with `web_url` yet, or the
proxy changes `Host`) is a problem. Each names the command that sets it up
again, and first the `bind` to set when the engine's isn't on `127.0.0.1`
(`localhost` isn't either), or the restart it needs to read a changed one.

A tunnel service's process runs while ssh still connects (up to its 20 s
`ConnectTimeout`, longer behind a proxy), and one that keeps failing runs for
most of each try, so doctor calls a running tunnel up only once its process
(`ps`'s elapsed time, from `MainPID` or launchd's `pid`) has run for a
minute; before that it is a warning that it just started and may still be
connecting, to check again in a minute. The board's ports, for a tunnel
service made by hand, are those of the board's tunnel services here, and the
engine's port when `client.toml`'s URL is on this computer; a hand-made
tunnel on other ports isn't reported. When one of the board's tunnel
services forwards the same ports, the hand-made one is never to be started:
while it runs, a warning that one of the two can't listen, with the command
that removes it (stops it and moves its file to
`~/.config/herdr-board/replaced/`, as `board setup` does); while it doesn't
run (stopped, not loaded, or failing because the board's holds the port), a
warning that it is a leftover file, with the same command. When none does
(the engine's port only), it may be this computer's way to the engine: a
warning while it runs, with the command that restarts it if it is stuck and
that `board setup` or `board nodes add` replace it, since an `autossh` one
can stay down after sleep; a problem when it keeps failing, with the command
that restarts it; and when it is stopped or not loaded, a warning with the
command that starts it should the engine not answer, and otherwise the one
that removes it.

---

## 5. Data model and storage

### 5.1 Data folder

The engine owns one data folder, `~/.local/share/herdr-board/` by default
(configurable, §12). **Tickets are never stored in the code repositories.**

```
~/.local/share/herdr-board/
├── .git/                         auto-committed history (§5.6)
├── .gitignore                    ignores runtime/ and temporary files
├── config/
│   └── config.toml               a copy of the global config, for history only (§12.5)
├── data-format                   the data format's version, an integer (§4.6)
├── projects/
│   └── dash/
│       ├── project.toml          project settings (§12.2)
│       ├── workflow.toml         optional per-project workflow (§6.4)
│       ├── key-counter           highest ticket number assigned (§5.2)
│       ├── tickets/
│       │   ├── DASH-7.md
│       │   └── DASH-42.md
│       ├── reviews/
│       │   └── DASH-42/
│       │       ├── round-1.json
│       │       ├── round-2.json
│       │       ├── decision-1.json   the person's decision (§8.4)
│       │       └── fix-1.json        a fix request from the forge (§8.5)
│       ├── schedules/
│       │   └── weekly-deps.md
│       └── drafts/
│           └── 2026-11-29-pulse.json
└── runtime/                      not committed
    ├── runs.jsonl                run records (§7)
    ├── inbox.json                inbox notices and dismissals (§11)
    ├── entered.json              when the engine moved tickets into their states (§11)
    ├── schedules.json            the latest cron time handled per schedule (§10)
    ├── prs.json                  each ticket's pull request as last seen (§8.5)
    ├── attach.jsonl              attach sessions: who, which run, when, how long (§7.10)
    ├── accounts.json             accounts marked unavailable after a usage limit, and until when (§7.11)
    ├── grants.json               elevations the person approved, until the run they are for starts (§7.12)
    ├── sync/
    │   └── dash.json             a linked project's issue sync: each ticket's base and the poll cursor (§14.5)
    ├── chats/
    │   └── dash/                 a project's chats: <id>.json and its messages, <id>.jsonl (§9.3)
    └── engine.lock
```

`runtime/inbox.json`, `runtime/entered.json`, `runtime/schedules.json` and
`runtime/prs.json`, `runtime/accounts.json`, `runtime/grants.json`,
`runtime/sync/` and `runtime/chats/` (§9.3) are the engine's own; one that
is invalid is reported and never written over (§5.6).

Global configuration lives separately, in `~/.config/herdr-board/`:
`config.toml` (§12.1) and an optional `workflow.toml` that replaces the
built-in workflow for every project (§6.4). The engine commits a copy of
`config.toml` to the data folder's history (§12.5).

### 5.2 Ticket file

A ticket is a markdown file. The YAML front matter holds the fields, and the
body holds the description and acceptance criteria.

```markdown
---
key: DASH-42
type: story            # epic | story | task | bug
title: Pulse drawer shows per-project progress
status: refined        # a state id from the project's workflow
parent: DASH-7
depends_on: [DASH-40, DASH-41]
labels: [node:gpu-box, area:mods]
priority: 2            # 1 (highest) … 4 (lowest); default 3
risk: low              # low | med | high; set by a human or by review
agent: auto            # auto | never; default: the workflow decides
not_before: 2026-12-05 # optional
due: 2026-12-20        # optional
schedule: weekly-deps  # set when a schedule created it
discovered_from: DASH-39  # set when an agent discovered it
permissions:           # optional: permission sets its runs ask for (§7.12)
  - { set: registries, by: human }
  - { set: mail, by: "agent:R-118", reason: "Mail the release notes" }
external: { adapter: github, repo: aron98/herdr-project-dashboard, number: 123, url: "https://github.com/aron98/herdr-project-dashboard/issues/123" }  # set by the issue sync (§14)
from_outside: waiting  # set by the issue sync: someone not in `[sync] people` wrote the issue; the person accepts it (§14.7)
created: 2026-11-29T16:40:00Z
updated: 2026-11-29T17:02:11Z
---

## Description

The pulse drawer shows one row per project…

## Acceptance criteria

- [ ] One row per project with progress, ⚑, ●, ⛔
- [ ] Rows update within 2 s of a change
```

Rules:
- `key`, `type`, `title`, `status`, `created` and `updated` are required.
- `key` is `<PREFIX>-<n>`. The engine assigns `n` from a counter per project
  and never reuses it. The counter is the file `key-counter` in the project's
  folder, holding the highest `n` assigned so far; at start-up the engine also
  counts every key still in use (ticket files and review folders), so a lost
  or edited counter never hands out an existing key. Key prefixes are unique
  across projects: a project whose prefix another project (earlier by slug)
  already uses is not loaded, and the problem goes to the engine's status.
- `parent` must refer to a ticket of a higher type: task or bug → story or
  epic; story → epic. Epics have no parent.
- `depends_on` must not create a cycle. The engine rejects a change that would.
- Labels are free text. The prefix `node:` is reserved (§7.3), and in a
  project linked to GitHub's issues so are `type:`, `priority:`, `risk:`
  and `status:` (§14.3).
- `permissions` lists the sets the ticket's runs ask for, each once, with
  who asked (`human`, `schedule:<id>` or `agent:<run>`) and an optional
  `reason`. A bare name (`permissions: [registries]`, as a hand edit may
  write it) is asked by `human`. A name the config doesn't define makes the
  ticket's runs wait with the reason "unknown permission set", and the
  engine's status names the ticket while it is in a state that isn't
  `done` or `cancelled`. A run token never grants a set and
  never removes a request. It may set the field on a ticket it discovers
  (§9.2), and add requests to its own ticket only through
  `POST /v1/tickets/:key/permissions/request` (§7.12); it can't otherwise
  change an existing ticket's field.
- `external` is set and removed by the issue sync (§14); the API doesn't
  change it. A hand edit is taken (it links the ticket to another issue of
  the linked repository) when it names an issue no other ticket names.
- `from_outside` is on a ticket the issue sync makes of an issue whose body
  an account outside `[sync] people` wrote or edited, and records whether
  the person has accepted it (§14.7): `waiting`, then `accepted`. A ticket
  imported before this was recorded is `unknown` (§14.7), which waits as
  `waiting` does until the sync has read its issue. No field of a `POST` or
  `PATCH` changes it; the ticket's state says nothing of it, and it stays
  when the workflow changes, the project is unlinked or the issue is gone.
  A hand edit of it is the person's word and is taken.
- The section `## Acceptance criteria` is what the reviewer checks against
  (§8). A ticket without it is accepted, but its card shows a warning badge
  and the review runs without a checklist.
- Unknown front-matter fields are kept unchanged.
- Front matter is YAML 1.2 (core schema), so dates stay text. The engine
  writes the fields in the order above, unknown fields after them, and lists
  of single-line values as `[a, b]`; a new file has LF line endings and no
  byte-order mark. When it changes a file that already exists, it edits that
  file's front matter in place, keeping comments (also on changed fields),
  field order, line endings and a byte-order mark; a field it adds goes in
  its place in the order above. The body is always kept byte for byte. A
  field named `__proto__`, or two keys that read the same (`1` and `"1"`),
  is rejected, since one of them couldn't be kept.
- The checklist is the `- [ ]` and `- [x]` items under
  `## Acceptance criteria` (any case, either heading style), up to the next
  heading of level 1 or 2, including `---` or `===` underlined headings.

### 5.3 Model (TypeScript)

```mermaid
classDiagram
    class Project {
        slug
        key_prefix
        repo
        default_node
        workflow
    }
    class Ticket {
        key
        type
        title
        status
        parent
        depends_on[]
        labels[]
        priority
        risk
        agent
        not_before
        due
        body
    }
    class Run {
        id
        kind
        ticket
        profile
        node
        terminal
        worktree
        branch
        state
        started_at
        ended_at
    }
    class Review {
        ticket
        round
        verdict
        risk
        findings[]
        criteria[]
    }
    class Schedule {
        id
        cron
        timezone
        spawn_into
        template
    }
    class InboxItem {
        kind
        ticket
        since
        rank
    }
    Project "1" --> "*" Ticket
    Project "1" --> "*" Schedule
    Ticket "1" --> "*" Run
    Ticket "1" --> "*" Review
    Ticket "0..1" --> "*" Ticket : parent
    Ticket "*" --> "*" Ticket : depends_on
    Schedule "1" --> "*" Ticket : spawns
```

The types and their zod schemas live in `packages/core/model/`. They use the
same field names as the files and the API (snake_case where a file has it), so
nothing maps names between the data folder, the API and the mods. Schemas
validate but don't fill in defaults: defaults are layered (built-in < global <
project, §12.2) where the values are used.

`Project.workflow` is the project's effective workflow (§6.4).
`Run.kind`: `implement | review | plan | chat`; a planning run records its
`prompt` (§9.1), a chat run its `chat` and, once ended, why (`ended`:
`person`, `idle` or `deleted`, §9.3) and, until a task that is typed in has
reached its agent, `task_due` (§9.3); runs also record their `project` and,
once submitted, the one-line `summary` from `board submit`, the submitted
commit (`head`) and when it came (`submitted_at`). A run that failed before its agent got the task records why
(`error`), which its `agent_stopped` item shows (D56). A run whose worktree
and terminal the `cleanup` effect removed records when (`cleaned_at`, §6.3),
and one whose terminal alone went as its ticket closed records when that was
(`terminal_cleaned_at`). With an account pool (§7.11), a run records its
`account`, `model`, `effort` and `tier`; one that hit a usage limit records
the `limit` (account, reason, reset time), and a hand-off links the two runs
with `handed_off_to` and `handed_off_from`; one whose hand-off was refused
records why (`handoff_refused`, §7.12). A run records the `clone` its
worktree is of, and, until they are removed, what the engine put on its node
for it: its omac `sandbox_profile` and its `scratch` folder (§7.12).
Every run records its `permissions` (§7.12): the granted `sets` (`default`
or `readonly` first), which were `pre_approved`, the `elevation` the
person approved (its sets, `approved_at`, how: the `elevation` item or a
restart, and who had asked), and `enforced` (`false` without a sandbox,
§7.12).
A run that ended to ask for more records `elevation_requested` (the sets
and the reason).
`Run.state`: `starting | working | blocked | submitted | failed | stopped | cancelled`.

`InboxItem`s are not stored. The engine derives them from tickets, runs,
reviews and drafts whenever something changes (§11). It stores only
dismissals and **notices**: records of events the files can't show
afterwards, such as a merge that failed (§11).

### 5.4 Review file

`reviews/<KEY>/round-<n>.json`, as produced by the reviewer (§8.2) and
completed by the engine:

```json
{
  "ticket": "DASH-42",
  "round": 2,
  "run": "r_01JDX…",
  "profile": "reviewer",
  "base": "main@3f2c1a0",
  "head": "board/DASH-42@9e8d7b6",
  "verdict": "reject",
  "risk": "med",
  "criteria": [
    { "text": "One row per project with progress, ⚑, ●, ⛔", "met": true },
    { "text": "Rows update within 2 s of a change", "met": false,
      "evidence": "The refresh only runs on a 10 s timer." }
  ],
  "findings": [
    { "severity": "major", "file": "mods/pulse/main.js", "line": 88,
      "title": "Polling instead of the event feed",
      "detail": "…" }
  ],
  "submitted": "2026-11-29T17:40:00Z"
}
```

Each decision the person takes in human review (§8.4) is stored next to the
rounds as `reviews/<KEY>/decision-<n>.json`, numbered from 1 per ticket,
committed as `human`:

```json
{
  "ticket": "DASH-42",
  "number": 1,
  "decision": "changes",
  "comment": "Use the event feed, not a timer.",
  "round": 2,
  "from": "human_review",
  "to": "in_progress",
  "at": "2026-11-29T18:05:00Z"
}
```

`decision` is `approve`, `changes` or `cancel`; `comment` is left out
without one; `round` is the ticket's latest review round when the person
decided (`null` without one); `from` and `to` are the move it made.

Each fix request the engine takes from the ticket's pull request (§8.5) is
stored as `reviews/<KEY>/fix-<n>.json`, numbered from 1 per ticket,
committed as `system`:

```json
{
  "ticket": "DASH-42",
  "number": 1,
  "reason": "checks",
  "pr": "https://github.com/aron98/herdr-project-dashboard/pull/123",
  "head": "board/DASH-42@9e8d7b6",
  "base": "main@3f2c1a0",
  "checks": [
    { "name": "test", "conclusion": "failure", "url": "https://github.com/…",
      "output": "2 tests failed", "log": "…the last 200 lines…" }
  ],
  "at": "2026-11-29T19:10:00Z"
}
```

`reason` is `checks` (failing required checks, listed in `checks`) or
`conflict` (the pull request can't merge; `checks` is empty, and the run is
asked to rebase onto `base`). `log` is left out when the forge gives none
(§8.5).

### 5.5 Schedule file

`schedules/<id>.md`: front matter for the schedule, and the ticket template as
the rest (same fields and body as a ticket, without `key` or `status`).

```markdown
---
id: weekly-deps
cron: "0 6 * * 1"
timezone: Europe/Berlin
spawn_into: refined
enabled: true
skip_if_open: true      # default true
template:
  type: task
  title: "Update dependencies ({{date}})"
  labels: [node:gpu-box]
  risk: low
---
## Description
Update all direct dependencies to their latest minor versions…

## Acceptance criteria
- [ ] Lockfile updated, tests pass
```

### 5.6 Git history and consistency

- The engine is the **only writer** of the data folder. It takes
  `runtime/engine.lock` at start-up and refuses to start if another engine
  holds it. The lock is an operating-system file lock (`flock`), so it ends
  with the process however it ends: a crashed engine leaves no stale lock.
  The file says who took it last (process, machine, time) and that engine's
  random id, the `Board-Engine-Id` it answers with (§13.2).
- Writes are atomic (write to a temporary file in the same folder, flush it,
  then rename). The engine removes temporary files an interrupted write left
  behind when it starts.
- At start-up the engine loads every project. A file it can't use (settings,
  workflow, ticket or schedule) is kept as it is and reported in its status; a
  project without valid settings or a valid workflow isn't loaded. A problem
  in the global `workflow.toml` is reported once, against that file, and each
  project it keeps from loading says so.
- Changes are committed automatically, batched: at most one commit per 30 s
  (configurable). The commit message lists the tickets that changed and who
  changed them (`human`, `agent:<run>`, `system`, or `github:<login>` for a
  change the issue sync brought from GitHub, §14.5), for example
  `Update DASH-7, DASH-42` followed by lines such as `DASH-42: agent:r-12,
  manual`; a change to another file (settings, workflow) is listed by its
  path. A review or key-counter change counts as its ticket's. The engine
  commits as `herdr-board`, ignoring the person's git configuration (hooks,
  signing). A failed commit is reported in the engine's status and retried
  with the next batch; pending changes are also committed when the engine
  stops.
- The person **may** edit files by hand while the engine runs. The engine
  watches the folder, reloads changed files, validates them, and commits them
  with the author `manual`. Anything git finds changed that the engine didn't
  write counts as `manual` too, including edits made while the engine was
  stopped. An invalid file is kept as it is and committed as it is; its ticket
  keeps its last valid version, shown with an error badge, and the problem
  goes to the engine's status. The engine refuses to write a ticket whose file
  is invalid until the person fixes it; reloading the project (after a
  settings or workflow edit) keeps that last valid version too. Invalid
  settings or workflow edits likewise keep the project as it was loaded. A
  project folder deleted by hand is unloaded and reported as a problem in the
  engine's status until it comes back. Review rounds and drafts edited by
  hand are reloaded the same way. A ticket whose state was changed by hand has
  no known entry time (§11) until that change is committed.
- The engine's writes and its handling of hand edits run one at a time, in
  order, so a reload never undoes a write and a write never acts on a file it
  hasn't seen. An engine write to a ticket whose file was edited by hand but
  not yet handled handles that edit first: an invalid edit refuses the write;
  a valid one is overwritten by the write (both appear as authors in the
  commit), since the write was based on the ticket as the engine knew it. A
  ticket whose file was deleted by hand while the engine runs is not brought
  back: a write to it is refused, whether the deletion was already handled or
  is still pending, until the person makes the file again.
- When a folder appears inside a project (for example a first `tickets/` or
  `schedules/`), the files already in it are read at once.
- Editors' swap and backup files (`.*.sw?`, `*~`, `.#*`, `#*#`) are neither
  reloaded nor committed. A failure while handling hand edits goes to the
  engine's status until handling succeeds again. If watching the folder
  fails (for example, the system's limit on watches is reached), that goes
  to the engine's status as a problem of its own, which stays until the
  engine has started watching again (it retries every few seconds); edits
  made meanwhile are found by git at the next commit and reloaded.
- `runtime/` and the temporary files of atomic writes are not committed.
  An invalid `runtime/inbox.json` or `runtime/entered.json` (one edited by
  hand, say) goes to the engine's status and is never written over: the
  engine reads it as empty and, until the person fixes or removes it and
  the engine restarts, refuses changes to the inbox and keeps the state
  entries it records in memory only (§11).

---

## 6. Workflow

### 6.1 States

```toml
[[states]]
id = "refined"
name = "Refined"
category = "todo"          # todo | active | review | done | cancelled
hidden_on_board = false
collapsed = false
```

The `category` gives states a meaning the engine relies on:

| Category | Meaning | Used for |
|---|---|---|
| `todo` | Not started | Progress (not done) |
| `active` | Being worked on | `⛔` count for unmet dependencies (§3.1, D38) |
| `review` | Waiting for a review | Inbox |
| `done` | Finished | Progress (done); `deps_done` |
| `cancelled` | Dropped | Left out of progress |

### 6.2 Transitions

```toml
[[transitions]]
from = "refined"
to = "in_progress"
actor = ["agent", "human"]  # any of: human, agent, system
guards = ["deps_done", "not_before_passed", "capacity"]
```

- `from = "*"` means any state other than `to`. A ticket never transitions
  to the state it is already in.
- A transition is allowed only if the requester's actor type is listed and
  every guard holds.
- The person's moves come from mods, the CLI or the web board with the human
  token (§13.2). Agents act with run-scoped tokens and can only take
  transitions whose actor includes `agent`, and only for their own ticket.
- `system` transitions are taken by the engine itself, such as after a review
  verdict.

### 6.3 Guards and effects

Guards:

| Guard | Holds when |
|---|---|
| `deps_done` | Every ticket in `depends_on` is in a `done` state; a key that names no ticket counts as not done (D37) |
| `not_before_passed` | `not_before` is empty or in the past |
| `capacity` | The project and node limits allow another run (§7.4) |
| `has_submission` | The current run submitted a branch with at least one commit beyond the base |
| `review_passed` | The latest review's verdict is `pass` |
| `review_failed` | The latest review's verdict is `reject` and rounds are left |
| `review_exhausted` | The latest verdict is `reject` and no rounds are left |
| `low_risk` | The latest review's risk is `low` and the ticket's own `risk` isn't higher |
| `not_low_risk` | Negation of `low_risk` |
| `auto_done_allowed` | The project's review policy closes the ticket without a human (§8.4): always under `never`, under `risk` when `low_risk` holds, never under `always` |
| `not_auto_done_allowed` | Negation of `auto_done_allowed` |
| `agent_allowed` | The ticket's `agent` isn't `never` |
| `integrated` | The ticket's integration (§8.5) has finished since it entered its state: under `pr`, its pull request is merged; under `merge` and `none`, and for a ticket with nothing to integrate, always (their integration is done before the ticket enters a state with `integrate`) |
| `pr_merged` | Under `pr`, the ticket's pull request was merged after the ticket entered its current state; never under `merge` and `none`, and never for a ticket in a `cancelled` state, which has no way out (§3.1, §8.5) |
| `pr_closed` | Under `pr`, the ticket's pull request was closed without merging after the ticket entered its current state |
| `pr_fix_needed` | The ticket's latest fix request (§8.5) came after it entered its current state |
| `pr_fix_exhausted` | The ticket's pull request has failing required checks or a conflict at its head, and `max_fix_runs` fix requests were made since the person's latest decision (§8.5) |

Effects, attached to states:

```toml
[[states]]
id = "in_progress"
on_enter = [{ effect = "dispatch", profile = "implementer" }]
```

| Effect | What the engine does |
|---|---|
| `dispatch` | Starts an implementation run with the given profile (§7) |
| `review` | Starts a review run with the given profile (§8) |
| `notify` | Always raises an inbox item; a toast is shown only for the kinds listed in §3.2 |
| `integrate` | Integrates the ticket branch (§8.5), before the ticket enters the state: under `pr`, marks the pull request ready, posts the person's approval, if any, and turns on auto-merge; under `merge`, squash-merges the branch into the base branch. In a project in `pr` mode, a `done` state with `integrate` is a validation problem, since the ticket would be done before its pull request merged |
| `cleanup` | As soon as the ticket enters the state, removes the terminals of its finished runs, and with them their tabs in the Herdr app (§7.8): a run still under way keeps its terminal. Each such run records `terminal_cleaned_at`. With `[cleanup] terminals = "with_worktrees"` (§12.2; the default is `"at_close"`) the terminals wait for the worktrees instead. Once the ticket has been in the state for `keep_worktrees` (§12.2, default 7 days), removes the worktrees of its runs, and their finished terminals if still there, when none of its runs is still under way; branches stay. Each run is cleaned once and records `cleaned_at`. A run whose cleaning fails is tried again a minute later, then after a wait that doubles with each failure, up to six hours (D83) |

### 6.4 Default workflow and overrides

```mermaid
stateDiagram-v2
    [*] --> triage : agent discovers
    [*] --> todo : human creates
    triage --> todo : human accepts
    todo --> refined : human (approval)
    refined --> in_progress : agent or human<br/>deps_done, not_before_passed, capacity
    in_progress --> agent_review : agent submits<br/>has_submission
    agent_review --> in_progress : system<br/>review_failed
    agent_review --> human_review : system<br/>review_passed + not_auto_done_allowed,<br/>or review_exhausted
    agent_review --> merging : system<br/>review_passed + auto_done_allowed
    human_review --> merging : human approves
    human_review --> in_progress : human requests changes
    merging --> done : system<br/>integrated
    merging --> in_progress : system pr_fix_needed,<br/>or human requests changes
    merging --> human_review : system<br/>pr_closed, or pr_fix_exhausted
    done --> in_progress : human reopens
    triage --> cancelled : human
    todo --> cancelled : human
    refined --> cancelled : human
    human_review --> cancelled : human
    merging --> cancelled : human
    done --> [*]
    cancelled --> [*]
```

| State | Category | `on_enter` |
|---|---|---|
| `triage` | todo | `notify` (collapsed on the board) |
| `todo` | todo | |
| `refined` | todo | (the dispatcher watches this state, §7.1) |
| `in_progress` | active | `dispatch: implementer` (only when entered by an agent or the dispatcher) |
| `agent_review` | review | `review: reviewer` |
| `human_review` | review | `notify` |
| `merging` | review | `integrate` |
| `done` | done | `cleanup` |
| `cancelled` | cancelled | `cleanup` (hidden on the board) |

One more transition isn't drawn: `* → done`, actor `system`, guard
`pr_merged`, so a pull request merged by hand closes its ticket from any
state but `cancelled`: a cancelled ticket stays cancelled and gets a
`pr_merged` inbox item instead (§8.5).

**`merging`** is where an approved ticket waits for its pull request to
merge (§8.5): `done` means merged. Under `merge` and `none` the ticket
passes through it at once. Its transitions follow the pull request: merged
(`integrated`), closed without merging (`pr_closed`), failing required
checks or a conflict (`pr_fix_needed`, or `pr_fix_exhausted` once
`max_fix_runs` are used up). The person can still request changes or cancel
there. The engine takes the first `system` transition from the ticket's
state whose guards hold, in file order, after a review is stored (§8.2),
after the ticket enters a state, and after a poll of its pull request saw a
change (§8.5).

**Editor layout:** a workflow file may have a `[layout]` section with the
positions of its states in the workflow editor (§3.1), one table per state:

```toml
[layout.refined]
x = 240
y = 80
```

It has no effect on behaviour and is ignored by validation (a position for a
state that doesn't exist is allowed).

**Overrides:** the default workflow is built in.
`~/.config/herdr-board/workflow.toml` can replace it for every project, and
`projects/<slug>/workflow.toml` can replace it per project; both files have
the same format. Each level replaces sections of the level below it
(built-in < global < project). The rule
is **replace whole sections, not merge**: a project file that defines
`[[states]]` replaces all states, and one that only defines `[[transitions]]`
keeps the default states. This keeps the effective workflow easy to predict.
`board workflow show <project>` prints the effective workflow.

**Validation**, at start-up and on every change, rejecting invalid workflows:
- Every state referenced by a transition exists.
- There is at least one `todo` state.
- At least one `done` state can be reached from every `todo` state. A
  `from = "*"` transition only `system` takes (the default `* → done` on a
  pull request merged by hand, above) doesn't count as a way there.
- Every effect's profile exists.
- In a project in `pr` mode (§8.5), no `done` state has the `integrate`
  effect.
- No transition has the same state as `from` and `to`.
- No two transitions with the same `from`, `to`, actor and guards. Guards
  only combine with "and", so an "or" takes two transitions with different
  guards, like `agent_review → human_review` above.

**Existing tickets after a workflow change:** if a ticket's state no longer
exists, it moves to the first `todo` state (or, on a `PUT` from the
workflow editor, where the person chose when deleting the state, §3.1) and
an inbox item `state_removed` explains why. This happens on a workflow `PUT` (§13.3),
after a hand edit of a project's `workflow.toml` (§5.6), and at the engine's
start-up for changes made while it was stopped (a global `workflow.toml`
is read only then). While `runtime/inbox.json` is invalid, the hand-edit
and start-up moves wait, since their notices can't be written; once the
engine sees the file fixed by hand (or removed), it makes them.

---

## 7. Agent dispatch

### 7.1 Eligibility

A ticket is **ready** for an implementation run when all of these hold:
1. It is a leaf ticket.
2. Its state has a transition to an `active` state that allows the `agent`
   actor, and that transition's guards hold, except `capacity`.
3. `agent` isn't `never`.
4. It has no unfinished run.
5. Every permission set it asks for is pre-approved by its project, or
   the person approved it for the ticket's next run (§7.12). The engine
   checks this again as the run moves the ticket: a set asked for since the
   run was planned that isn't pre-approved cancels the start, and the
   ticket waits for it, so no run starts without a set its ticket asks for.
6. It doesn't wait for the person to accept an outsider's text
   (`from_outside`, §14.7), whatever its state is and the workflow lets
   agents do there. This holds for every run of a ticket: a review, a
   rework run, a restart (a 409 `not_restartable`) and a hand-off wait too.

The dispatcher runs whenever something relevant changes (a ticket, a run, a
schedule) and at least every 30 seconds.

### 7.2 Order

Among ready tickets of a project, the dispatcher picks in this order:
1. `priority` (1 first);
2. **unblock count**, highest first: the number of tickets that, directly or
   through other tickets, depend on this one and aren't done;
3. `due` (earliest first, empty last);
4. `created` (oldest first).

A ticket never comes before a ticket it depends on, directly or through
other tickets, even if the rules above would put it first. A `depends_on`
key that names no ticket counts as not done: the ticket is blocked, for
`deps_done`, the pulse's ⛔ and readiness alike (D37).

The board uses the same order inside a cell.

### 7.3 Choosing the node

A run **requires** capabilities (§4.3), and the requirements add up:

- the project's `[placement] requires` (§12.2), which holds for every run
  of the project, reviews and planning included;
- the ticket's labels `needs:<capability>`, for every run of the ticket;
- the `requires` of the run's agent profile (§12.1);
- the `requires` of `default`, which every implementation run is granted,
  and of each permission set the ticket asks for (§7.12), for its
  implementation runs, approved or not.

A ticket's implementation, review and rework runs share its worktree, and
so its node: that node must have what all of them require. A ticket's
runs therefore require the project's and the ticket's capabilities and
those of every profile the project's workflow runs (`implementer`, and the
profile of each `dispatch` and `review` effect, §6.3). A planning run
(§9.1) requires the project's and the `planner` profile's.

The node:

1. A `node:<name>` label on the ticket pins it. With several, the first one
   is used. A pinned node that lacks a required capability is refused.
2. Otherwise the project's `default_node` (§12.2), else the engine's global
   `default_node`, which by default is `self` (the control node; it must
   have the `worker` role), when that node has every required capability.
   Without requirements, it always has.
3. Otherwise the first worker, in the order of the global config, that has
   every required capability, is reachable and ready (§4.3), and has room
   (§7.4); when every such worker is full, the ticket waits.

Review and rework runs go to the node of the ticket's latest
implementation run, where its worktree is (a ticket the person moved into
review without one is placed as above). They start there only when it has
every capability the ticket's runs require, which it lacks only when a
requirement was added after the implementation run started.

If the chosen node is unreachable or not in the config, the
ticket stays ready, its card shows a warning, and an inbox item
`agent_stopped` with reason "node unreachable" is raised once per spell:
the engine drops it when the node can take the ticket again, and raises a
new one if it becomes unreachable later. A reachable node that isn't ready
(§4.3) does the same with the reason "node not ready", and a chosen node
without the `worker` role with "node isn't a worker". When no node that
has the required capabilities can take the ticket, it waits the same way
with a reason that starts with `needs` and names what is missing:

| Case | Reason |
|---|---|
| No worker has a capability | `needs company-vpn: no node has it` |
| Each exists, but no worker has them all | `needs gpu and mail: no node has them all` |
| The workers that have them can't take runs | `needs mail: laptop has it but is unreachable` (or `isn't ready`) |
| A `node:<name>` label pins a node that lacks one | `needs company-vpn: homelab (its node: label) lacks it` |
| The worktree's node lacks one (review, rework) | `needs mail: gpu-box, where its worktree is, lacks it` |

A notice whose reason no longer holds is dropped, and the right one
raised. Before the first node check after a start, the ticket only waits
(D52); so does a ticket whose capable workers can't take runs while one of
them hasn't been checked yet, since it may still take the run. Review, rework and planning runs start only on reachable, ready
nodes too; a planning run that can't be placed is refused with the reason
(§9.1).

### 7.4 Capacity

| Limit | Default | Where |
|---|---|---|
| Implementation runs per project | **3** | `max_agents` in the global config; per project in `project.toml` |
| Review runs per project | 2 | `max_reviewers` |
| Runs per node (all projects) | none | `[nodes.<name>] max_agents` |

A planning run (§9.1) and a chat run (§9.3) count against `max_agents`. Runs count while they
are unfinished (`starting`, `working`, `blocked`; a resting chat run is
`working`, §7.8), except those of a
removed project (§7.8), which no longer count anywhere. When the project's limit
is reached, nothing of the project starts. When only the chosen node is
full, that ticket waits and the next ready ticket, on another node, may
start (D52). The person's restart of a run (§7.8) starts a run too, and is
held to the same limits; the run it replaces doesn't count, as it ends.

### 7.5 Preparing the code

Before starting a run, the engine prepares the checkout on the target node
through the node runtime (`hc exec --on <node>`):

1. Make sure the project's clone exists at the configured path
   (`[nodes.<name>] clone = "~/src/dash"` in `project.toml`; without one,
   `~/.herdr-board/repos/<project>`, D52). If missing, clone it from `repo`.
2. Fetch, then create a worktree for the ticket:
   `<worktree_root>/<project>/<KEY>` on branch `board/<KEY>`, from the
   project's `base_branch` **on the remote**, `origin/<base_branch>`
   (without one, the remote's default branch, `origin/HEAD`), never from the
   clone's local branch, which may be behind or carry commits of its own.
   A fetch that fails (an unreachable remote) fails the preparation, and so
   the run, with an `error` naming the remote, instead of branching from a
   stale base. A rework run (after a rejected review, a request for
   changes or a fix request, §8.3–§8.5) reuses the ticket's existing
   worktree and branch, fast-forwarded to `origin/board/<KEY>` (its pull
   request's head) when that is ahead; a remote branch that has diverged
   from it is left as it is. The head taken in is the run's expected head,
   which its push may replace and nothing else (§8.5). A branch whose
   worktree was removed gets a worktree again. A ticket whose pull request
   was merged starts `board/<KEY>` afresh from `origin/<base_branch>`, as
   its work is in the base already; its expected head is then the remote
   branch's head, if the forge kept it, as the merged pull request no
   longer needs it (§8.5). Review and planning worktrees are made after a
   fetch too (§8.2, §9.1).
3. Write `.board/ticket.md` into the worktree (the ticket, its dependencies'
   titles and the latest review findings, if any; in a linked project,
   without the comments from outside `[sync] people`, §14.4). This file is never
   committed: the engine adds it to the worktree's `info/exclude` (which git
   shares between the clone's worktrees). It is never written through a link
   the repository or a run put there, which could lead anywhere on the node:
   a linked `.board/ticket.md` is replaced, a linked `.board` fails the step.

Agents never set up their own checkout. Every git command here, as every
one the engine runs on a clone, runs with the clone's hooks and the config
keys that run programs turned off (§7.12).

### 7.6 Starting a run

```mermaid
sequenceDiagram
    autonumber
    participant D as Dispatcher
    participant S as Store
    participant H as Node runtime (hc on control node)
    participant M as Worker node
    participant A as Agent

    D->>S: pick next ready ticket (§7.2), check capacity
    D->>S: create Run (starting), mint run token
    D->>S: transition ticket refined → in_progress (actor: agent)
    D->>H: hc exec --on M (clone, fetch, worktree add)
    D->>H: hc run --on M --bg --keep --no-parent --cwd worktree<br/>--label board.run=… --label board.ticket=…<br/>--label herdr.space=… --label herdr.tab=…<br/>-- <profile argv>
    H->>M: start terminal
    H-->>D: address (node/t7)
    D->>S: Run.terminal = node/t7, state working
    D->>H: deliver task (argv or hc send)
    A->>A: works in the worktree
    A->>D: board submit DASH-42 (run token)
    D->>S: Run submitted; transition in_progress → agent_review
```

- **No parent:** runs are always started with `--no-parent`. The engine runs
  in a herdr-core terminal itself; without the flag every run would be its
  child, end when the engine restarts (`die_with_parent`), and herdr-core would
  type status notes into the engine's input (spike S3).
- **Labels:** every run terminal carries `board.run=<id>`,
  `board.ticket=<KEY>` and `board.project=<slug>`. It also carries
  `herdr.space=board-<project>` and `herdr.tab=<KEY>`, so that a Herdr app
  connected to that worker (§7.10) shows it in a space per project and a tab
  per ticket (confirmed in spike S2). Planning and chat runs have no
  ticket: they carry no `board.ticket`, their tab is `plan` or `chat`, and
  a chat run also carries `board.chat=<id>` (§9.1, §9.3). The app names such spaces after the
  folder and tabs by number; the board mods rename the ones nobody named
  (`space.rename`, `tab.rename`) to the project name and ticket key, because
  the engine can't control the app (it may run on another node). The pulse
  drawer does it, so it happens without an open board, and so does the
  board view; a name the person gave stays (D66).
- **Task delivery:** the profile decides how the agent gets its task: `argv`
  (appended as the last argument) or `send` (typed in with `hc send` once the
  agent reports `idle`). `hc send` wraps the text in `<hc from="…">` tags,
  which agents read fine. Where text must arrive verbatim, the engine uses
  `hc keys`, pressing one key per character; `hc keys` can only type letters,
  digits, spaces and the punctuation `` - , ; ' = [ ] \ ` / . `` (no line
  breaks), so longer text is always sent. If a `send` agent doesn't report
  `idle` within 5 minutes, or its terminal ends first, the task isn't
  delivered and the run fails.
- **Environment:** the run gets `BOARD_URL`, `BOARD_TOKEN` (run-scoped),
  `BOARD_TICKET` and `BOARD_RUN`; `BOARD_TICKET` is empty for a planning
  or chat run, and a chat run also gets `BOARD_CHAT`, its chat's id
  (§9.3). `BOARD_URL` is the
  engine's URL as the run's node reaches it: the node's `engine_url`, else
  the global `public_url` (§12.1), else the address the engine listens on.
  When neither is set and the engine listens on a loopback address, a run
  on another node than the control node fails with an `error` that says to
  set one of them, since its agent couldn't reach the engine. A URL the
  person sets is used as it is, a loopback one too (an SSH tunnel).
  A run in an `omac` sandbox (§7.9) gets `BOARD_BRIDGE_CODE` instead of
  `BOARD_TOKEN`, so the token never enters the sandbox. On a node with a
  `git_author` (§12.1), the run also gets `GIT_AUTHOR_NAME`,
  `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` from it,
  and so does the squash commit of an integration there (§8.5); without
  one, git uses the node's own identity, which the node check requires
  (§4.3); an `omac` run reads it from a git config the engine writes for it
  (`GIT_CONFIG_GLOBAL`, §7.12), since the node user's own stays closed.
- **Profile:** the run uses the profile of the `dispatch` effect of the state
  the ticket moves to (`implementer` in the default workflow, and when the
  state names none).
- **Failures:** if the ticket can no longer move when the run would start
  (it changed after it was picked), the run is `cancelled`. So is a run
  whose ticket leaves the state it runs for (or is deleted) while it is
  starting, of any kind of start (a new ticket, a rework run, a restart, a
  review run): the engine looks again after every step up to the launch of
  the agent, so none is started, and one launched in that very moment is
  killed. A rework run (§8.3), or one that continues a run after a request
  for permission sets (§7.12), is also dropped when its ticket is set to
  `agent: never` during its start, or when the stopped or failed run whose
  work it goes on with is cancelled. A hand-off has its own rule (§7.11). A run cancelled so is marked
  `dropped` and doesn't count as its round's rework run (§8.3), and neither
  does a run it was to replace (the person's restart of a stopped rework
  run): a ticket moved back gets one, unless the person cancelled the
  stopped run since, or that run stopped at a usage limit, whose hand-off is
  then due instead, also while it waits (§7.11). A run that ended to ask for permission
  sets is not replaced so: its request stands, or the person refused or
  cancelled it. Nor is a dropped run ever the ticket's latest run
  while there is another: the run before it still stands, with the actions
  and the inbox item its state offers (§7.8, §11), its waiting hand-off
  (§7.11) or its request for permission sets (§7.12). A run under way that
  the person restarted was ended for the dropped one: it is left `stopped`,
  not `cancelled`. Once the ticket is moved back, a first run stays with the
  person, who can restart it, while for a round's rework run a new one
  starts by itself (§8.3). Once the ticket moved, a
  failure of the checkout, the template or `hc run` makes the run `failed`
  with the reason in its `error`; the ticket stays in its `active` state and
  the inbox shows `agent_stopped` (§7.8). So does an `omac` run whose node
  lacks what the sandbox needs (§7.9).
- **Submitting:** `board submit <KEY> --summary "<one line>"` posts to
  `POST /v1/tickets/:key/submit` with the run token. The engine reads the
  head of `board/<KEY>`, the **submitted commit**, and counts the commits up
  to it beyond the base (`git rev-list --count
  origin/<base_branch>..<commit>` in the run's worktree, on its node,
  `origin/HEAD` without a `base_branch`) for `has_submission`. It records
  the commit on the run as `head` (`board/<KEY>@<commit>`), then moves the
  ticket with the actor `agent`: along the transition from its state that has
  the `has_submission` guard, else along one into a `review` state. The run
  records `summary` and `submitted_at` and stays unfinished until its agent
  goes idle (§7.8), so its token still works meanwhile; a second submission
  is refused. Commits the agent makes after submitting aren't part of the
  submission: the review reads the submitted commit (§8.2). Under
  `[integrate] mode = "pr"` (§8.5), an accepted submission also has the
  engine push the submitted commit and open the ticket's draft pull
  request, or update it; this happens after the answer, and a push or a
  forge that fails doesn't undo the submission (§8.5).

### 7.7 Task prompt

Prompt templates are markdown files with placeholders. Every built-in
template first has the agent run `board --version` and, if `board` is
missing or fails, say so in the terminal at once and wait, so a run that
couldn't submit shows as blocked before any work is done (the node check,
§4.3, should already have kept it off such a node). The built-in
implementer template tells the agent to:
- read `.board/ticket.md`;
- work only in the current worktree and commit on `board/<KEY>`;
- when finished, run `board submit <KEY> --summary "<one line>"`;
- never push or open pull requests: the engine does (§8.5), and the agent
  is given no credentials for it (§8.6);
- report newly found, unrelated problems with
  `board ticket new --discovered-from <KEY> …` instead of fixing them;
- when stuck on a decision only the person can make, ask in the terminal (the
  run then shows as blocked).

Profiles can point to their own template (§12.3).

### 7.8 Tracking runs

- The engine follows `hc events --label board.project=…` on the control node.
  It receives `created`, `status`, `turn`, `labels`, `foreground` and
  `finished` events for terminals on every worker, each with a `seq` (spike
  S3). herdr-core doesn't replay past events: a new subscription starts with
  a snapshot of the matching terminals, and only events after its `seq`
  follow. A `seq` counts within one herdr-core process: a restart
  (`hc update`, `hc server restart`, a reboot) may start it again. The
  engine keeps a cursor (the process, from `server.status` on the
  subscription's own connection, and the `seq`); when a new subscription's
  process differs or its `seq` is behind the cursor, herdr-core restarted,
  changes in between are lost, and the engine reconciles from the snapshot.
  Events are never dropped because of an old cursor. A `turn` event (the status left `working`)
  starts the stop-grace timer. Status changes map onto runs:

| hc agent status | Run state | Inbox |
|---|---|---|
| `working` | `working` | |
| `blocked` | `blocked` | `agent_blocked` |
| `idle` / `done` after a submission | `submitted` | |
| `idle` / `done` without a submission, for longer than `stop_grace` (default 2 min, §12) | `stopped` | `agent_stopped` |
| terminal exited without a submission | `failed` | `agent_stopped` |

- A run whose agent stopped at its account's usage limit is handed off to
  another account at once, without the stop grace (§7.11). For a chat run,
  the engine looks for the limit as soon as the status says that the agent
  rests, before the `turn` event: that rest ends the agent's turn in the
  chat (§9.3).
- **Chat runs (§9.3)** map differently, since a chat agent rests between
  messages and that is its normal state:

  | hc agent status | Chat run state | Inbox |
  |---|---|---|
  | `working` | `working` | |
  | `blocked` | `blocked` | `agent_blocked` |
  | `idle` / `done` | `working` (the chat's `agent` is `resting`) | |
  | terminal exited, or killed by the engine when the chat ends | `failed`, or `stopped` with `ended` | |

  A resting chat run stays `working`, so it stays unfinished (§7.4): it
  counts against the limits, keeps its token and keeps its chat open. The
  chat itself records what the agent is doing, `agent: working | resting |
  blocked`, from the same events, for the views and for delivering
  messages. A draft a chat submits (`board draft submit`) is no
  submission in this table's sense: the run never becomes `submitted`,
  records no `summary` or `submitted_at`, and may submit again (§9.3). **No
  stop grace** means that a chat run's `turn` events start no stop-grace
  timer, and resting never makes it `stopped`: it ends only as §9.3's
  Ending says (the person, the idle timeout, a delete), by a hand-off at a
  usage limit (the old run then ends as any handed-off run does, §7.11),
  or when its terminal exits. Its token is valid until then, however many
  drafts it submitted. Reconciliation treats a chat run as one without a
  submission: one whose node lists no terminal for it is `failed`.
- The stop grace starts on a `turn` event to `idle` or `done`, and is
  cancelled when the agent reports `working` or `blocked` again. An agent
  that goes from `blocked` to `idle` (its question was dismissed) counts as
  `working` and starts the stop grace too. A submission made while the agent
  already rests makes the run `submitted` at once. Events of a finished run
  change nothing: a stopped run whose agent works again stays stopped.
- A stopped or failed run leaves the ticket in `in_progress`. From the inbox,
  the person can act on the ticket's latest implementation run (runs of
  other kinds don't count; on a tie in start time, the one with the greater
  id, the same run for the engine, the views and `board run`):
  - **restart**: a run still under way is ended (its terminal killed, the run
    `cancelled`, or `stopped` if the restart is refused only then, §7.12, or
    the new run is dropped as the ticket moved, §7.6);
    a stopped run's agent, which still rests in the worktree,
    is killed; then a new run starts for the ticket on the same node, in the
    same worktree, with the profile of the ticket's state. The ticket must
    still be in an `active` state, and doesn't move. The limits (§7.4) must
    leave room for the new run, not counting the run it replaces; else
    nothing is ended or started.
  - **take over**: a run still under way is ended; the ticket moves back to
    the state an agent picks it up from (the source of the first agent
    transition into its state, `refined` in the default workflow; else the
    first `todo` state) with `agent: never`, as the person and regardless of
    the workflow's transitions, which may have none back. The ticket must
    be in an `active` state.
  - **cancel**: a run still under way is ended; a stopped or failed run
    becomes `cancelled`. The ticket stays where it is.

  A run the person ended or cancelled is `cancelled` without an `error`,
  even when the tracker saw its terminal end first.

  A run still starting (no terminal yet) can't be acted on; one that failed
  before it got a terminal (a checkout or start that failed) can. A stopped run's
  terminal is left for the person to read until the next implementation run
  of the ticket starts on its node (a restart, a rework run, or a new run
  once agents may take the ticket again after a take over): before that run
  starts in the worktree, the agents of the ticket's earlier, ended
  implementation runs there are killed, so it works there alone. Only live
  terminals on the node whose `board.run` label names one of those runs are
  killed, never a terminal by an address a run recorded, which herdr-core
  may since have given to another terminal.

  Actions on one ticket's runs take turns, and each acts on the run as the
  one before left it: of two restarts at once (a double click), the second
  finds the run no longer the latest and is refused. A restart and the
  dispatcher take turns too, so they can't both take the last free place.
  During start-up the actions wait until the runs left from before are
  reconciled.
- **Reconciliation:** at start-up and whenever a subscription starts with a
  snapshot (a new subscription after an `events` connection loss, a
  herdr-core restart, dropped events, a worker that connected again), the
  engine lists terminals (`hc ls --json --all`) on the nodes of the
  project's unfinished runs and matches them to runs by the `board.run`
  label. Runs whose node listed no terminal for them become `failed` (or
  `submitted`, after a submission). Whether a worker can be judged comes
  from its machine's state (`hc machine ls`), not from the listing: herdr-core
  answers a listing of a machine it isn't connected to from what it last
  heard, or with nothing (spike S3). Runs on such a worker are left until it
  is connected again, when its snapshot reconciles them. A live terminal resting without a submission starts the
  stop grace, as its turn may have been missed. At start-up, a run left
  `starting` by an engine that stopped mid-start takes its terminal if one
  carries its label, and fails otherwise. The engine reconciles before it
  starts dispatching. A run on a node the config no longer has fails (or
  is `submitted`, after a submission) with an `error` that says so: its
  terminal can no longer be listed, followed or killed, and it would
  otherwise count against `max_agents` for good. When a project is
  removed, its runs are no longer followed and their stop graces end; they
  keep their states, but no longer count against any limit (§7.4). If the
  project comes back, its runs are followed and reconciled again.
- Finished run terminals are left alone, so the person can read them. They
  are removed by `cleanup` (§6.3): as soon as their ticket enters a state
  with the `cleanup` effect (`done` and `cancelled` in the default
  workflow), or with its worktrees after `keep_worktrees` when the project
  sets `[cleanup] terminals = "with_worktrees"`. Only the terminals on the
  run's node whose `board.run` label names the run are removed (a live one
  is ended first), not whatever holds the address the run recorded (D90).

### 7.9 Sandboxing

Each agent profile has `sandbox = "none" | "omac"`:

- `none`: the agent runs directly in the worktree.
- `omac`: the agent is started through omac-herdr, which runs it in an omac
  sandbox.

Spike S4 found what omac compatibility needs:

| Need | State | Work |
|---|---|---|
| Non-interactive start in the worktree | ✓ `omac-herdr start <harness> --workdir <dir> [--profile <p>]` | None |
| Task | omac-herdr has no task option for its own agents | Omac profiles must use `task = "send"` |
| Model and reasoning effort | Not selectable per launch | Add `--model` and `--effort` options to `omac-herdr start` (below) |
| Reaching the engine | Network access from the sandbox goes through omac's approval prompts | The `board-bridge` omac skill (below) |
| Labels on the run's terminal | ✓ omac-herdr runs inside the terminal herdr-core started, so `board.*` labels stay | None |

**Starting an omac run:** the engine starts
`omac-herdr start <harness> --workdir <worktree> [--model <model>] [--effort <effort>] --sandbox-profile board-<run id>`
in the run's terminal, with the same labels and `--no-parent` as any run
(§7.6). It passes no `--profile`: that is omac-herdr's own orchestration
profile (helper-agent limits, `auto_approve`), not credentials, so
omac-herdr's `default_profile` applies (D111). The run's account (§7.11)
reaches the sandbox through the terminal's environment: omac follows the
harness's config-home variable in it. `--sandbox-profile` names
the omac sandbox profile the engine wrote from the run's granted permission
sets (§7.12); without one no omac run starts. The task is then typed
in (`task = "send"`, required for omac profiles). Right before, after the
ticket moved and before the checkout, the engine checks the run's node for
what omac runs need (validation, below); a node that lacks it fails the run
with what is missing, so no terminal starts.
- **Harness:** an omac profile's `argv` names the harness and nothing else:
  `["claude"]` starts omac-herdr's `claude-code`, `["opencode"]` its
  `opencode`. omac-herdr builds the harness's command line itself, so any
  other `argv`, or extra arguments, are rejected.
- **Model and effort:** `--model` is passed when the profile sets `model`,
  and `--effort` when it sets `effort` (§12.1); without them the harness uses
  its own default. These are omac-herdr options, contributed to omac-herdr
  as part of this work (version 0.5.0, its SPEC §4.1 step 5a). They mean the
  same for every harness, and omac-herdr turns them into the harness's own
  settings: Claude Code's `--model` and `--effort` flags; for OpenCode, whose
  interactive interface has no `--model`, its plugin sets the model of
  OpenCode's visible primary agents (spike S7), and the effort picks that
  model's variant (`provider/model#<effort>`). omac-herdr checks both values
  again and refuses to start on a value it doesn't take.

**`board-bridge`:** an omac skill, built and published from this repository,
following omac's skill contract (`SKILL.md` plus `omac.yaml`):
- Inside the sandbox it provides the `board` commands an agent needs:
  `board submit`, `board review submit`, `board ticket new`,
  `board draft submit`, `board ticket show` and `board permissions request`
  (§7.12), and for a chat run (§9.3) `board chat reply` and the read
  commands its template names (§12.3), whose routes are listed below. They call the skill's sidecar
  through omac's facade, the only network route out of the sandbox that needs
  no approval prompt.
- The **sidecar** runs outside the sandbox. It knows the engine's URL and holds
  the run token, which the engine hands to it when the run starts
  (`POST /v1/runs/:id/bridge`, a one-time code passed in the run's
  environment). The sandbox never sees the run token.
- omac passes `BOARD_URL`, `BOARD_RUN` and the one-time `BOARD_BRIDGE_CODE`
  from the run's terminal to the sidecar (`env_passthrough`). The sidecar
  spends the code before it answers anything, so the code is used up before
  the agent could read it from its own environment. If the exchange fails,
  the sidecar still starts and answers every operation with a 503
  `bridge_unavailable` that says why.
- The sidecar forwards only those six operations (and a chat run's routes,
  below), adds the run token, and
  refuses everything else with a 403 `bridge_refused`. Its routes are the
  engine's own paths (§13.3): `POST /v1/tickets/:key/submit`,
  `POST /v1/tickets/:key/reviews`, `POST /v1/projects/:slug/tickets` (only
  with `discovered_from`), `POST /v1/drafts`,
  `GET /v1/tickets/:key` and `POST /v1/tickets/:key/permissions/request`,
  plus `GET /status` for omac's health check. It
  forwards only the body, and passes back only the status and the body.
  omac's approvals let exactly these routes through without a prompt.
  For a chat run (§9.3) it forwards these routes as well, exactly the
  chat token's of §13.2: `POST /v1/chats/:id/replies`;
  `GET /v1/projects/:slug`, `GET /v1/projects/:slug/board`,
  `GET /v1/projects/:slug/tickets`, `GET /v1/projects/:slug/workflow`,
  `GET /v1/projects/:slug/schedules` and
  `GET /v1/projects/:slug/schedules/:id`; `GET /v1/tickets/:key/runs`,
  `GET /v1/tickets/:key/history` and `GET /v1/tickets/:key/transitions`
  (with `GET /v1/tickets/:key`, above); `GET /v1/inbox` (with `project=`)
  and `GET /v1/drafts/:id`. omac's approvals let these through too, and
  only these. The engine still refuses what the token can't do: another
  project, another chat, `permissions/request`.
- The code can be spent for 5 minutes from the moment the run's terminal
  starts: the engine gives the run its code right before it starts the
  terminal, after the checkout, which may take far longer. After that, or
  once spent, the code is refused, and an expired code is spent too. omac
  starts the sidecar as the sandbox starts, well within the 5 minutes. The
  window bounds
  the case where the exchange fails (the engine unreachable from the
  sidecar): the code is then still unspent, and the agent could read it
  from its environment. A sidecar that omac restarts or reloads during the
  run finds its code spent and answers `bridge_unavailable` until the run
  ends; restart the run (§7.8) to give it a new code. The sidecar gives up
  on an exchange the engine doesn't answer within 10 seconds, trying 3
  times, so a hung engine leaves the agent with `bridge_unavailable`
  instead of a sidecar that never serves; a refusal after a try that got
  no answer (timed out or cut off, not one that couldn't connect) says
  that try may have spent the code.
- The sidecar is a client of the engine like `board` and speaks the
  contract of the checkout it was built from (§4.6): it sends its own
  `Board-Contract` on every request, the code exchange included, and
  `board-bridge --version` prints it. The engine records the contract the
  sidecar sent with the exchange on the run, and a self-update waits for
  the runs whose bridge the new engine wouldn't serve (§4.6). The bridge's
  routes aren't exempt from the contract check. While the engine answers
  with a 503 `updating` (§4.6), the sidecar retries the code exchange (the
  refusal comes before the code is looked at), and the in-sandbox `board`
  retries its commands, but not a change the engine may have taken: the
  sidecar passes the refusal on at once, so no request has to outlast omac's
  facade.
- The skill's sidecar and its in-sandbox `board` are one binary compiled with
  Bun by the skill's install script; the person builds it before
  `omac register board-bridge`.
- When the run ends, the engine revokes the run token, so the sidecar can no
  longer act for it.

**Validation:** `sandbox = "omac"` profiles are rejected with a clear message
if omac-herdr is missing, older than 0.5.0 (the first version with `--model`
and `--effort`) or without `--sandbox-profile` (§7.12), if omac is missing or has no
`start --profile`, which omac-herdr passes that option on as, or if
`board-bridge` isn't installed on the run's node. `board doctor` checks all of
them. Whether omac-herdr has `--sandbox-profile` is read from
`omac-herdr start --dry-run --help`, and whether omac has `--profile` from
`omac start --help` (a line `  -profile string`), whatever their versions;
omac is looked for as omac-herdr does, in `~/.local/bin`,
`/opt/homebrew/bin` and `/usr/local/bin` before the `PATH`. The engine looks
with the environment herdr-core runs programs with on the node: `omac-herdr` must be on its `PATH`; its
version is the `version` in the top-level table of the `herdr-plugin.toml`
of the checkout its wrapper runs (a pre-release of 0.5.0, such as
`0.5.0-rc1`, is older than 0.5.0), else,
when that can't be read, whether `omac-herdr start --help` lists `--model`
and `--effort`; `board-bridge` is installed when omac's skill store holds a
registered snapshot of it with its built binary
(`${XDG_CONFIG_HOME:-~/.config}/omac/skills-v2/board-bridge/*/bin/board-bridge`,
from `omac register board-bridge`). A `model` or `effort` that omac-herdr would refuse
for the profile's harness is rejected with it, by the rules of §12.1, so a
run never starts only to fail in its terminal.
The node check (§4.3) checks the same on each worker a `sandbox = "omac"`
profile can run on (of the global config or a project, the worker having
every capability the profile `requires`, §7.3) and lists what's missing among that node's `warnings`
(`GET /v1/nodes`), so the views show it on the node; it doesn't make the
node not ready, since unsandboxed runs still work there.

### 7.10 Reaching an agent

The person often needs to talk to an agent directly: answer its question,
steer it, or watch it. There are two paths, one per kind of client.

```mermaid
flowchart LR
    subgraph Laptop["Laptop (client)"]
        app["Herdr app"]
        lcore["herdr-core"]
    end
    browser["Browser<br/>(web board)"]
    subgraph Control["Control node"]
        engine["engine"]
        ccore["herdr-core"]
    end
    subgraph Worker["Worker node"]
        wcore["herdr-core"]
        agent["agent terminal"]
    end
    app --> lcore
    lcore -- "1. native: ssh, ProxyJump via control" --> wcore
    browser -- "2. attach: WebSocket" --> engine
    engine --> ccore -- ssh --> wcore
    wcore --- agent
```

**1. Herdr app: native, over SSH.**
- The laptop's herdr-core adds each worker as a machine. When the laptop
  can't reach a worker directly, it jumps through the control node with
  standard SSH:

  ```sshconfig
  # ~/.ssh/config on the laptop
  Host gpu-box
    ProxyJump homelab
  ```

  ```sh
  hc machine add gpu-box
  ```

- Agent terminals then appear in the Herdr app like any local agent: in the
  sidebar and agents list, with live status, sounds, notifications, peek, and
  full keyboard and mouse input.
- `board nodes connect` sets this up: it prints the SSH config entries for
  every worker (with `ProxyJump` through the control node where needed) and
  runs `hc machine add` for each after confirmation. It never edits
  `~/.ssh/config` without asking. It first checks that the client logs in to
  the control node with a key: herdr-core can't use connections that ask for
  a password (spike S6). The control node is the host of the engine's URL,
  or `--jump <host>`; on the control node itself there is nothing to do.
  A worker needs an entry when the client can't log in to the target the
  control node uses (from `GET /v1/nodes`) directly with a key, and the
  person's `~/.ssh/config` has no `Host` of its name; the entry uses the
  machine's name on the control node, so terminal addresses match. Workers
  the client's herdr-core already knows, and ones the control node reaches
  with a command (`--via`), are skipped with a note, as are workers whose
  machine name or target starts with `-` or holds white space or a control
  character, which would read as an ssh option or as more of
  `~/.ssh/config`, or whose values would change what the entry means: the
  machine name (the `Host` pattern) and the target's user may hold only
  letters, digits, `.`, `_` and `-`, and its host only those and `:` (so
  no `*`, `?`, `!` or `,` pattern, no `%` token and no `"`). Such a
  `--jump` is refused; it may hold only those and `@`, `[` and `]`. Every ssh destination follows
  `--`. Without a terminal to ask in, the answer is no, and the command says
  to run it in a terminal.
- herdr-core can relay some operations on a known terminal address through
  the control node (`hc read`, `get`, `send` and `attach` on
  `homelab/<worker>/<t>`), but not listing, events or starting terminals, and
  the Herdr app doesn't show relayed terminals (spike S6). So the native path
  needs the client's herdr-core to know each worker directly.
- This needs the person's SSH key to be accepted on the workers, which is
  normal, because they are the person's own nodes.

**2. Board and web board: attach through the engine.**
- `GET /v1/runs/:id/attach` upgrades to a WebSocket that carries the agent's
  raw terminal stream in both directions, plus resize messages. The engine
  opens the stream with the node runtime's `attach`; herdr-core's attach works
  across the control node to a worker (spike S6). Authentication as for all
  WebSockets (§13.2): the first message is
  `{"token": "…", "cols": 80, "rows": 24}` (the size defaults to 80 × 24).
  A run token, or anything but the human token, closes it with 1008. A
  message over 4 KiB, the first or a later one, closes it with 1009
  (§13.2): clients send a long paste in pieces of up to 4 KiB.
- On connect, the engine answers with one text message,
  `{"type": "attached", "run", "ticket", "project", "chat", "terminal",
  "history"}` (`chat` is a chat run's `{ id, title }`, §9.3, else `null`), then sends the
  recent history (`read`, default 2,000 lines) and the live stream as binary
  messages. The stream opens before the history is read, and what it shows
  meanwhile follows the history, so no output is lost (some may come twice). The client sends keys as binary messages (or
  `{"type": "input", "data": "…"}`) and a new size as
  `{"type": "resize", "cols": …, "rows": …}`. When the terminal ends, the
  engine closes the socket with 1000; an unknown run closes it with 4404, a
  run without a live terminal with 4409, and a stream the node runtime can't
  open with 4503. Closing the socket detaches; the agent keeps running.
- The web board shows it in a terminal view in the browser, so an agent can be
  answered from a phone.
- `board attach <KEY>` does the same in any terminal (detach with `ctrl+\`).

**Which path "Go to agent" takes:**

| Client | Herdr app knows the worker's machine? | "Go to agent" does |
|---|---|---|
| Herdr app | Yes | `agent.focus` on the terminal: the native path |
| Herdr app | No | Opens a pane running `board attach <KEY>`, and suggests `board nodes connect` |
| Web board | n/a | Opens the attach view |

The board mods find the run's terminal among the app's terminals
(`terminals()`) by its `board.run` label, else by the run's address: the
app may name the control node's machines differently (`homelab/t7` for the
engine's `t7`). If that terminal is among the app's agents (`agents()`),
they use the native path (D66). "Go to agent" is offered on the inbox's
`agent_blocked` items, on a double-click of a card with a run in progress,
and on the ticket dialog's Runs tab, which also peeks at a terminal the app
shows (`terminal.peek`). A planning or chat run has no ticket, so `board
attach <KEY>` can't reach it: for one the app doesn't show, the mods say so
and name `board nodes connect` and the web board instead (D151).

**Security:**
- Attaching is a **human-only** action: run tokens can never attach, because
  typing into an agent's terminal is equivalent to shell access on its node.
- The attach endpoint has the same bind rules as the rest of the API
  (§13.1).
- Every attach session is logged by the engine (which client, which run,
  when, how long), and so is every refused attach: on standard error and in
  `runtime/attach.jsonl` (mode `0600`). The content isn't logged. Refusals
  need no token, so at most 30 a minute are logged; the others are counted,
  and the count (`suppressed`) goes with the next one logged. A refused run
  id and reason are printed on standard error as JSON strings, so they can't
  carry escape sequences. At 1 MiB, `attach.jsonl` is moved to
  `attach.jsonl.1`, replacing the one before.

### 7.11 Accounts and model routing

The engine can own a **pool of accounts** and choose, for every run, the
account and model it uses, by the ticket's **tier** (below) and the run's
kind. When an account reaches a usage limit, the engine hands the run off to
the next account, without the person stepping in. The pool, the routing and
the tracking are the engine's; omac-herdr only starts the harness safely with
what the engine chose (§7.9).

Without `[accounts.*]` in the global config, nothing in this section applies:
every run uses its profile's `argv`, `model` and `effort` (§12.1), with
whatever credentials the harness finds on its node.

**Accounts.** Each `[accounts.<name>]` in the global config (§12.1) has:

| Key | Meaning |
|---|---|
| `provider` | Who serves it: a name the tiers use, such as `anthropic` or `openai` |
| `kind` | `subscription` or `api` |
| `harness` | The harness that uses it: `claude` (Claude Code) or `opencode` |
| `family` | Its models' family, for the review policy (§8.1); default: its `provider` |
| `models` | Optional: the models it may run; without it, any model the tiers name for its provider |
| `limits` | Its usage windows, such as `["5h", "7d"]`, used when a limit message gives no reset time (below); default `["5h"]` |
| `use_extra_usage` | Subscriptions only, default `false`: a limit stops the account even when the harness offers to go on with paid extra usage (below) |
| `env` | Environment variables that point the harness at the account's credentials on the run's node, such as `CLAUDE_CONFIG_DIR = "~/.claude-company"` (a leading `~` is that node's home, as for `clone`, §12.2); in omac, only the harness's config-home variable (below) |

`[pool] order` lists every account once, in the order the router tries them.
The person's order, for example: the company subscription first (its limit
runs out quickly), then the personal subscription, then API accounts of other
providers:

```toml
[pool]
order = ["company", "personal", "openai-api"]
```

- **Credentials** never pass through the engine or the data folder: an
  account holds only a **reference** to them, held outside the sandbox. The
  engine passes `env` to the run's terminal (and on to the harness); it
  never reads, copies or stores what it points to. An
  `env` variable whose name looks like a secret (ending in `_KEY`, `_TOKEN`,
  `_SECRET` or `_PASSWORD`) is rejected: an API key belongs in the harness's
  own configuration on the node (in the folder `env` points to). An `env` variable named like one the engine sets
  itself (§7.6: any `BOARD_*`, `GIT_AUTHOR_*` or `GIT_COMMITTER_*` name) is
  rejected too, so an account can never change which engine, run, ticket or
  author a run uses.
- In an omac sandbox, omac decides what enters the sandbox. It follows a
  harness's **config-home variable** (Claude Code's `CLAUDE_CONFIG_DIR`):
  given one in its environment, it grants that folder to the sandbox and
  passes the variable on to the harness, and it strips every other
  variable. So in omac an account's `env` reaches the harness only through
  that variable: a `claude` account whose `env` sets anything else doesn't
  fit an omac profile (below), since the harness would run without it.
  OpenCode has no config-home variable omac follows, so an `opencode`
  account fits an omac profile only without `env`, and runs on the OpenCode
  login of the node. An account without `env` runs with the harness's
  default credentials on the node, in omac or not.
- The node check (§4.3) looks, on each worker, for every account's `env`
  value that is a path (one starting with `~` or `/`), and lists one that
  doesn't exist there among that node's
  `warnings` (`GET /v1/nodes`, `board doctor`): a harness pointed at a
  missing folder would start logged out, or on the node's default account,
  without saying so. It doesn't make the node not ready, since runs on other
  accounts still work there.

**Tiers.** A tier says how strong a model a ticket needs: `light`, `standard`
or `strong`. `[tiers.<tier>]` maps it to a model, and optionally a reasoning
effort, for each provider:

```toml
[tiers.standard]
anthropic = { model = "claude-sonnet-5-5", effort = "high" }
openai = { model = "openai/gpt-standard", effort = "medium" }
```

An entry's `model` and `effort` follow §12.1's rules ("Model and effort").
An `opencode` account runs `<provider>/<model>`: the entry's model with the
account's `provider` put in front when it has no `/` (`anthropic` and
`claude-sonnet-5-5` give `anthropic/claude-sonnet-5-5`); a `claude` account
runs the entry's model as it is. Each entry is checked, after that, for the
harness of every account of its provider, so one provider's entry can serve
Claude Code and OpenCode accounts alike: for example an `effort` that only
OpenCode takes (`none`, `minimal`), or a `#variant`, is rejected for a
provider that has a `claude` account. An account's `models` lists models as
the tiers name them. Moving a run to an account of another provider keeps
its tier and takes that provider's entry. A ticket's tier is:
1. the first `tier:<name>` label on the ticket that names a tier, if any (a
   `tier:` label naming none, such as `tier:huge`, is ignored); otherwise
2. from its `risk`: `low` gives `light`, `med` (or none) `standard`, `high`
   `strong`;
3. then a `size:small` label lowers it one tier, a `size:large` label raises
   it one;
4. then every rejected agent review and every "Request changes" (§8.3, §8.4)
   of the ticket raises it one tier,

never below `light` or above `strong`. Implementation and rework runs use the
ticket's tier; review runs use it without step 4, so every round of a ticket
is reviewed alike; planning runs use `strong`, and chat runs (§9.3)
`standard`.

A profile that sets `model` (§12.1) is pinned to it and isn't routed by tier:
the router tries only the accounts whose harness is the profile's (the base
name of `argv[0]`) and, with `models`, that list the model; the profile's own
`effort` goes with it. A profile that doesn't set `model` is routed, and its
`effort` is used when the tier's entry gives none (for OpenCode, as the
routed model's variant, §12.1). Since the routed account's harness may not
be the profile's, that `effort` is checked, as a tier entry is, for the
harness of every account the profile could be routed to (each account in
`[pool] order` that fits its sandbox, below): one that any of them would
refuse (for example `minimal` with a `claude` account) is rejected by config
validation and `board doctor`, naming the profile and the account, so a
routed run never starts only to fail in its terminal (§7.9). With an account
pool, a routed profile with
`--model` or `--effort` in its `argv` is rejected, as §12.1 rejects them next
to `model` and `effort`: the router sets them, so `argv` can't set them too.

**Routing.** A pure router (`packages/core`) takes the run's kind and tier,
the profile, the pool and the accounts' marks (below) at the current time,
and for a review run the families that wrote the code under review (below).
It returns the first account in `[pool] order` that:
- is **available**: no mark, or its mark's time has passed;
- has an entry for the tier for its provider (or, for a pinned profile, takes
  its model), allowed by its `models`;
- **fits the profile's sandbox**: for `omac`, its `env` sets nothing but its
  harness's config-home variable (above); for `none`, its harness is `claude`, since §12.1 rejects a model for OpenCode
  outside omac (its interactive interface has no `--model`, spike S7);
- for a review run with `[review] model_family = "different"` (§8.1), has a
  `family` other than each family that wrote the code under review: the
  families of the ticket's implementation runs (rework and hand-offs
  included) started since its latest submitted review, or of all of them
  when none was submitted. After a hand-off from `company` to `openai-api`,
  both `anthropic` and `openai` are avoided, since both wrote the branch. A
  run without an `account` (it started before the pool was configured, or
  the person implemented after a take over), or whose account is no longer
  in the pool, adds no family. When no account that could take the run
  (one that has the tier's entry, or takes the pinned model, and fits the
  profile's sandbox, as above, whatever its marks) lies outside
  all of them, only the latest implementation run's family is avoided, so a
  review never waits for an account that can't exist; an account of another
  family that can't take this tier or sandbox doesn't count. When that
  family is unknown too, or there is no implementation run, any account
  fits, as with `"any"`.

With the account comes the run's model and effort. The run's command is the
profile's `argv` when its harness is the account's, and otherwise the
account's harness alone (`["claude"]` or `["opencode"]`), so flags written for
one harness never reach another. The model and effort reach the harness as a
profile's `model` and `effort` do (§12.1): with `sandbox = "none"`, as Claude
Code's `--model` and `--effort` after `argv`; with `sandbox = "omac"`, as
omac-herdr's `--model` and `--effort` (§7.9). The account's `env` (its `~`
expanded to the node's home) goes into the run's terminal environment,
before the engine's own variables (§7.6), which it can't change. `task`,
`sandbox` and `prompt` stay the
profile's. The run records its `account`, `model`, `effort` and `tier`
(§5.3).

When no account fits, nothing starts: the ticket stays ready (or the review
or rework run waits), and the inbox shows `accounts_exhausted` (§11) with the
earliest time one of the accounts that would fit is available again. A run
that no account could ever take (for example `model_family = "different"`
with accounts of one family, or a tier with no entry for any provider) is a
configuration error: config validation and `board doctor` report it, and
the item says "no account fits" with the reason. Config validation checks
against the pool, when the global config, a project's settings or its
workflow are written (and reports it when it loads them), with the
router's own rules (the same functions, so the two can't disagree): the
global `[review] model_family` against the default workflow's profiles
(`implementer` implements, `reviewer` reviews), and each project's
effective one (its own, else the global one) against the profiles of its
effective workflow (`implementer` and every `dispatch` effect's profile
implement, every `review` effect's profile reviews). With `"different"`,
for each reviewing profile, each tier, and each family of an account that
fits an implementing profile (the family the latest implementation run
may have had), an account that fits the reviewing profile and the tier
must lie outside that family; otherwise that review could never start.
With §12.1's example pool, for example, the built-in `implementer` and
`reviewer` (`sandbox = "none"`) fit only the `claude` accounts, so
`"different"` is rejected until the reviewer runs in omac, where
`openai-api` fits it too. It also checks every profile (the global
config's, each project's own, and the built-in `implementer`, `reviewer`
and `planner` the global config doesn't replace): each needs an account
that could take its runs and, for a routed profile, one for every tier
that some account takes. A
built-in profile is checked whether or not a workflow uses it, since it is
the default; with a pool whose accounts don't fit it (for example only
`opencode` accounts, or `claude` accounts whose `env` sets more than
`CLAUDE_CONFIG_DIR`), the error says to redefine it under `[agents.<name>]`
with a sandbox and harness they fit.

**Usage limits.** Tracking is reactive: the engine doesn't count tokens; it
notices when an agent says its account is out.
- When a run's agent rests (a `turn` to `idle` or `done`), becomes `blocked`,
  or its terminal ends, without a submission, the engine reads its terminal
  (the node runtime's `read`: the screen and 50 lines of history above it)
  and looks for the harness's own limit messages: built-in patterns per
  harness for a session or weekly limit (Claude Code: "You've hit your
  5-hour limit · resets 3pm", formerly "5-hour limit reached ∙ resets 3pm")
  and for a rate limit (an API error with status 429, or Claude Code's text
  for one). It reads the terminal once more as the stop grace ends (§7.8),
  before it stops the run, in case the screen wasn't complete the first time.
- Only the harness's own message counts, so an agent's test output that
  mentions 429 doesn't: the whole message with its reset or offer (not a bare
  "Limit reached", nor a sentence that goes on), standing where the harness
  puts it. For Claude Code that is decided by the harness's own marks, never
  by a list of what else may be on the screen, so a task list, a hint or a
  counter below the message hides nothing:
  - the message stands after `∷` in the first column (an API error) or after
    `⎿` (a usage limit);
  - nothing below it in the transcript shows that the session went on: no
    text or tool call (`●`/`⏺`), prompt (`❯`), other result (`⎿`), later API
    error, "Usage limit reset" or finished turn ("✻ Worked for …"). While the
    footer ("⚠ Usage limit reached") or the limit menu says that the account
    is out now, that doesn't matter: a queued prompt may stand there;
  - after `⎿`, which a tool's output or an agent's quote may show too, Claude
    Code confirms it (its "∷ Usage limit reached" below, the footer or the
    menu), or it stands where only the harness writes: under a prompt, under
    the summary of collapsed tool calls ("Ran 1 shell command"), or as a
    further `⎿` of a tool call, whose first is the call's output.

  When a small terminal no longer shows the message, that status or the
  footer counts by itself, with the reset it gives. When in doubt it is no
  limit: a missed one leaves the run to the stop grace (§7.8), a false one
  kills a working agent.
- **Reset time:** the time the message gives ("resets 3pm", "resets Dec 12,
  9am"), in the time zone it names, else the run's node's (the node check
  reads it with `date +%z` on each worker; the control node's own zone until
  a check has), as the next such time after the message was seen. Only a
  message read late, at reconciliation (§7.8: the engine was down while the
  run rested), may name a time that has already passed: one within the
  account's shortest window before it was read, and after the run started,
  counts as passed, and the account isn't marked for another day. The same
  holds for the reading as the stop grace ends, from when the agent came to
  rest. An omac
  sandbox shares its node's time zone. A limit message without a reset marks the
  account for the shortest of its `limits`; a 429 without one, for 15
  minutes.
- The account is **marked** unavailable until then, in
  `runtime/accounts.json` (§5.1): the account, until when, why, and the run
  that saw it. One mark per account: a later limit replaces it only when it
  lasts as long or longer, so a 429 never shortens a weekly mark. Marks
  survive a restart of the engine; one whose time has passed is dropped. The
  person can clear a mark early
  (`POST /v1/accounts/:name/clear`, `board accounts clear <name>`).
- **An invalid `runtime/accounts.json`** (one edited by hand, say) goes to
  the engine's status and is never written over (§5.1, §5.6). The router
  then reads it as holding no marks, so every account counts as available:
  an account that is still out only shows its limit message again, which
  marks it anew, whereas treating all as unavailable would stop every run.
  New marks, and clears, are kept in memory only, used by the router as
  any mark, and lost when the engine restarts, until the person fixes or
  removes the file.
- **Extra usage:** with `use_extra_usage = false` (the default), a harness's
  offer to go on with paid extra usage at a limit (Claude Code's
  `/usage-credits`, formerly `/extra-usage`) counts as the limit, and
  the engine never accepts it, so the subscription's credit buffer isn't
  spent. With `true`, that offer isn't a limit: the run goes on as the
  harness lets it (a run that waits on the harness's question shows as
  `blocked`, for the person to answer); a limit the harness can't go past
  still counts.

**Hand-off.** A run that hit a limit before it submitted is handed off at
once, without the stop grace:
1. Its agent is killed and the run ends as `stopped`, recording the `limit`
   (account, reason, reset time). It raises no `agent_stopped` item, unless
   its ticket is `agent: never` (below).
2. A new run of the same kind starts for the ticket, on the same node, with
   the same profile, routed again (the marked account is now skipped): an
   implementation run in the same worktree and branch, a review run in the
   same review worktree at the same commit, a planning run with the same
   request. The tier stays, mapped to the new account's provider. The new run
   records `handed_off_from`, the old one `handed_off_to`.
3. The new run's task and `.board/ticket.md` carry a short **hand-off note**
   (`{{handoff}}`, §12.3): a run on another account stopped at a usage limit,
   which account and model it used, and that its work is in the worktree
   (commits on `board/<KEY>` beyond the base, and uncommitted changes, as
   `git status` shows), to continue rather than start over. A review run's
   note says to review afresh. The note holds nothing of the old agent's
   transcript.
4. The limits (§7.4) apply as to a restart (§7.8): the replaced run doesn't
   count. A hand-off doesn't move the ticket and isn't a review round.
   A hand-off never goes straight back to the account that just ran out:
   whatever reset the message gave, that account doesn't take it for 15
   minutes after the run stopped.
5. When no account fits, the hand-off waits: the ticket stays in its state,
   and the dispatcher starts the hand-off, before new tickets, once an account
   that fits is available again (its mark ran out or was cleared). The
   waiting run shows in the `accounts_exhausted` item's list (§3.1) and on
   its ticket's Runs tab as "waiting for an account until <time>".
   Meanwhile the person can act on the stopped run as §7.8 allows for its
   kind, with `board run` or in a view. No `agent_stopped` item stands for
   it (step 1) and the `accounts_exhausted` item has no ticket, so the
   views offer the actions here:
   - an implementation run, the ticket's latest: **restart**, **take over**
     or **cancel run** (§7.8), on the ticket's Runs tab (ticket dialog, web
     Ticket page, §3.1), as for any latest implementation run. A restart is
     routed too: while no account fits it is refused with
     `accounts_exhausted` and nothing is ended; a take over or a cancel
     drops the waiting hand-off.
   - a review run: only **cancel run**, as for any review run (§7.8), on
     the ticket's Runs tab, which offers it on a review run whose hand-off
     waits (§3.1). It drops the waiting hand-off: a review is then not
     started again by itself (§8.2, D65) until the ticket enters the review
     state again.
   - a planning run, which has no ticket: only **cancel run**, in the
     `accounts_exhausted` item's list (§3.1). It drops the waiting hand-off
     and the planning request.
   - a chat run (§9.3): **End chat**, in the `accounts_exhausted` item's
     list and in the chat, which drops the waiting hand-off and ends the
     chat.

   A hand-off that can't start for another reason (its node can't take runs
   or is no longer in the config, the limits, no account that could ever
   take it) is tried again by every pass, and the engine reports why, once
   for each reason, as for any run no account could ever take.

   The person may drop a waiting hand-off at any moment, also while another
   hand-off or this one is starting. The engine checks that it still waits
   right before its start and after every step of it, up to the launch of its
   agent: one dropped before its start leaves no new run, one dropped during
   it ends the new run as `cancelled`, and no agent works on. They drop it
   with a cancel of the stopped run, a take over, or, for an implementation
   run, by setting the ticket to `agent: never` or moving it. Once the new
   run is recorded, a take over is refused until its agent works, as for any
   run still starting (§13.3); a cancel of the stopped run and
   `agent: never` still drop the hand-off then.

   An implementation run's hand-off waits only while its ticket is in an
   `active` state and isn't `agent: never`, which a take over sets too. So
   one dropped because the ticket was moved or set so, before its start or
   during it, waits again once agents may go on with the ticket: the next
   start is a new run, which `handed_off_to` then names. It doesn't after a
   cancel of the stopped run, nor while the ticket is `agent: never`, also
   when the person moves it to an `active` state to work on it themselves;
   the stopped run then has its `agent_stopped` item there, as no hand-off
   stands for it.

   A dropped hand-off stays dropped when its ticket comes back for new work:
   a rework or fix run asked for since the stopped run started (§8.3–§8.5)
   starts as a run of its own, not as the hand-off, and a ticket that enters
   its review state again gets a new review of the new commit.

**Views:** the pulse's Accounts row shows marked accounts and when they
reset (§3.1); the Runs tab of the ticket dialog and the web board's Ticket
page show each run's account, model and tier, its hand-offs, and a hand-off
that waits, with Cancel run on a review run whose hand-off waits (§3.1); the settings view's and the web board's Settings page's
Accounts section lists the accounts in order with their marks and **Clear**,
and edits the accounts, `[pool]` and `[tiers.*]` as other global settings
(§3.1, §3.4, §12.5). `GET /v1/accounts` and `board accounts` give the same
(§13.3, §13.4), without the accounts' `env` values.

### 7.12 Permission sets

An agent profile (§12.1) says **who runs**: the harness, its model or tier
(§7.11), the prompt and whether a sandbox holds it. A **permission set**
says **what a run may do**: which folders it may read and write, which
hosts it may reach, which tools (omac skills) and secrets it gets, and
whether it may push. The two are separate settings: no profile carries
permissions, and no set names a harness or a model. Capabilities (§4.3) are
a third, separate concept: a capability says what a node *can* do, a
permission set what a run *may* do there. Requiring `mail`, for example,
usually goes with an elevated set that grants the mail tool.

**The sets.** Sets are named and live in the global config
(`[permissions.<name>]`, §12.1). Every set adds to the default; none takes
anything away. A set has:

| Key | Meaning |
|---|---|
| `description` | One line the views and the sign-off item show ("Send mail as the team") |
| `read` | Folders and files on the node the run may read, beyond the worktree and the harness's own (a leading `~` is the node's home) |
| `write` | Folders on the node the run may write, beyond the worktree, such as a package cache. Anything else on the node that reads such a folder trusts what the run wrote there (below) |
| `network` | Hosts the run may reach, as `host` or `host:port` (`registry.npmjs.org`, `*.example.com:443`), beyond the default's. omac holds a run to hosts only, each on every port, so a run granted a set with a `host:port` doesn't start under it (Enforcement, below) |
| `skills` | omac skills mounted into the sandbox, beyond `board-bridge` (a mail or chat skill, say) |
| `secrets` | Names of omac secrets passed into the sandbox. omac gives a secret only to the skill that declares it, so a run granted such a set doesn't start under it (Enforcement, below): grant the skill |
| `git_push` | `true`: the run may push to the project's remote itself, over SSH: the remote's host is reachable on its SSH port and the node's SSH agent is passed in. Only for a project whose `repo` is an SSH address (`git@host:…` or `ssh://…`): no HTTPS credentials (a credential helper, a token) are passed in, so validation refuses pre-approving such a set for a project with an HTTPS `repo`, and its elevation can't be approved there (409 `needs_ssh_remote`). Default `false`; the engine still does its own pushes (§8.5) |
| `requires` | Capabilities a run granted this set needs on its node (§7.3), such as `["mail"]` |

Names are lower case letters, digits and `-`. Two names are built in:

- **`default`**, which every implementation run gets: read and write in
  its worktree only (its `.git` file read-only), and in the clone's git
  folder only what a commit on its branch needs (below); read the rest of
  that git folder, the harness's own files (as omac gives them), the run's
  own git config, its skills' folders and the toolchains in the home folder
  (Enforcement, below);
  network only to the harness's model provider (as omac allows the harness)
  and the board bridge (§7.9); `board-bridge` as its only skill; no secrets
  and no push. The person may change it with `[permissions.default]` (an
  elevated setting, §12.5), but `git_push` can't be set on it.
- **`readonly`**, which every review run (§8.2), planning run (§9.1) and
  chat run (§9.3) gets, whatever the ticket asks for: the built-in `default` (not the
  person's changes to it) with the worktree and the clone's git folder
  read-only. The run writes its `review.json` or `draft.json` in a
  scratch folder outside the worktree: the engine creates one on the node
  for every review, planning and chat run, whatever its sandbox, sets `$TMPDIR`
  to it in the run's environment (for an omac run the sandbox profile
  makes it writable), and removes it when the run ends. `{{board.submit}}`
  and the built-in templates name the file there
  (`--file "$TMPDIR/review.json"`, §12.3). A project's tests usually
  write (build output, dependency folders, caches, coverage), so a review
  run that runs them copies the worktree into `$TMPDIR` and runs them
  there, or runs them with everything they write pointed outside the
  worktree; its `{{permissions}}` says so (§8.1, §12.3). `readonly` can't
  be configured, and a run never gets more than it: review runs are always
  read-only.

**The clone's git folder.** A worktree's commits go to its clone's git
folder (§7.5). Every worktree of the clone shares that folder, the
engine's own git commands use it (§7.5, §8.5), and when `clone` names the
person's own checkout, so do theirs. Its `config`, `hooks/` and `info/`
decide what git runs, so a run that could write them would get past its
sandbox through the next git command anyone runs on the clone. `default`
lets a run write only:

- `objects/` (but not `objects/info/`), for its commits' objects;
- its ticket branch's ref, `refs/heads/board/<KEY>`, with its lock file
  (`refs/heads/board/<KEY>.lock`) and its reflog
  (`logs/refs/heads/board/<KEY>`);
- its own worktree's folder, `worktrees/<id>/` (its `HEAD`, `index`,
  `logs/` and their lock files), but not its `commondir`, `gitdir` or
  `config.worktree`.

Everything else in it is read-only: `config`, `hooks/`, `info/`,
`packed-refs` (a commit writes a loose ref, never `packed-refs`) and every
other ref. A git command in the sandbox that needs more (`git config`,
`git gc`, a new branch, a tag) fails, and `{{permissions}}` says so. A
commit that works may still print that it couldn't create
`packed-refs.lock`, which `{{permissions}}` calls harmless. omac
allows creating files only per folder, not per name (Q8), so the folders
`refs/heads/board/` and `logs/refs/heads/board/` are writable instead, which
lets a run move another ticket's local branch: before the engine uses a
ticket's local branch (preparing a run, §7.5; merging it, §8.5), it checks
that the branch is where the engine knows it from, and fails the step with
an `error` naming the branch if it isn't. It knows a branch from the head
it recorded for it in the clone (`refs/board/heads/<KEY>`, which no run can
write), from the heads its runs recorded (taken in or submitted), and from
the ticket's own worktree, whose `HEAD` reflog only that ticket's runs can
write: commits a run made without submitting them are taken over so. git
removes the empty `refs/heads/board/` once it has packed the branches in it
(`git gc`), and a run under way couldn't make it again, so the engine keeps an
empty folder `.keep` in both, which git takes for nothing. `config`, `hooks/` and `info/`
stay read-only either way.

**Git commands the engine runs.** Before every git command on a project's
clone or one of its worktrees (the preparation of §7.5, the fetches,
merges, pushes and branch updates of §8.5), the engine reads the clone's
whole config: `config`, the worktree's `config.worktree`, and every file
they include. It refuses to run the command, and fails the step with an
`error` item naming the clone, the file and the key, if it finds:

- any `include.path` or `includeIf.*` (what they pull in could change
  between the check and the command);
- any `merge.*.driver`, `filter.*` (`clean`, `smudge`, `process`) or
  `diff.*.textconv` and `diff.*.command`, whatever the driver's name,
  since attributes in a commit can pick any of them;
- `core.gitProxy`, which may be set many times, one per host, so a `-c`
  adds a value instead of replacing the clone's;
- any other key git's documentation says runs a program or a command
  that the engine doesn't override (below), such as `gpg.program` and
  `gpg.*.program`, `remote.*.uploadpack` and `remote.*.receivepack`,
  `uploadpack.packObjectsHook`, `alias.*` and `url.*.insteadOf` naming an
  `ext::` address. The list lives in the core and is tested against the
  documentation of every git version the node check accepts;
- a `credential.helper` or `credential.<url>.helper` in the clone's own
  files: a fetch or push with the node's own credentials needs the helpers
  of the node user's global config, so not every command can drop them all;
- a `hook.*.command`, which newer git runs whatever `core.hooksPath` says.

These are the keys the engine can't take back on its own command line:
their names are chosen by whoever writes the config, a `-c` can't undo an
include, or a key holds many values. The keys it does override, it
doesn't refuse, since `-c` and the environment take precedence over every
config file: it runs git with hooks off (`-c core.hooksPath=/dev/null`),
`-c core.fsmonitor=false`, no pager, editor or askpass
(`-c core.pager=cat`, `-c core.editor=false`,
`-c sequence.editor=false`, `-c core.askPass=`, `GIT_TERMINAL_PROMPT=0`),
its own `GIT_SSH_COMMAND` (which git prefers to `core.sshCommand`),
`-c credential.helper=` before its own one-shot helper (§8.6; the empty
value drops every helper the config files named, per-URL ones too; a
command that uses the node's own credentials keeps the global ones),
submodules left alone (`-c submodule.recurse=false`,
`-c fetch.recurseSubmodules=false`),
`-c protocol.ext.allow=never` and `GIT_CONFIG_NOSYSTEM=1`. "The clone's
whole config" means the clone's own files: the node user's global git
config (`~/.gitconfig`, `~/.config/git/config`) is read by every git
command as usual and isn't checked, because it is trusted. It is the node
user's own, set up by the person like the rest of their home folder, and
outside every sandbox: validation refuses the home folder, `~/.config`
and `~/.gitconfig` as `write` entries (below), so no sandboxed run can
write it. The credential store's `~/.git-credentials`, which holds tokens, is closed to `read` and `write` alike. Only a
program running as the node user can, which is the case of an unsandboxed
agent (below). So a
`core.hooksPath = .husky` that husky or a similar tool writes into a
repository's `.git/config` on install, in the person's checkout used as
`clone` (§7.5) or in the engine's own clone, is left alone and the
engine's commands still run: the person's hooks just don't run for them.
A relative `core.hooksPath` names files in whatever work tree git runs
in, so in a run's worktree it names files the run wrote: git commands the
person runs by hand there run them, as checking the branch out and
building it does (below). The person's own settings of a refused key in a
checkout used as `clone` are refused like any other, and the item says
which key to move to their global config. The engine also gives the git
folder and work tree itself (`--git-dir`, `--work-tree`), and before
every command on a worktree it checks that the worktree's `.git` file and
its `worktrees/<id>/commondir` and `gitdir` hold what the engine wrote
when it created the worktree, that `objects/info/` holds no
`alternates` or `http-alternates`, and that no link is where a run may write
and git makes none: `objects`, `objects/info`, `refs/heads/board` and
`logs/refs/heads/board` themselves, and anything in the last two or in the
worktree's `worktrees/<id>/`. Through one, git would write a reflog into
another file, or the next run be given another folder. If not, it fails the step with an
`error` naming the file. On macOS, where omac can't deny a path inside a folder it allows (Q8), this
check is what protects these files; on Linux it is a second layer behind the
sandbox. As for the data folder (§5.1),
the person's own hooks in the clone, such as a `pre-push` hook, don't run
for the engine's commands.

Both this check and the hash check of objects (below) are checks before
use: they hold only if nothing writes between the check and the command.
While the engine prepares a worktree or merges, other runs on the same
clone are live, each with `objects/` writable, and so able to replace an object
in that window or, on macOS, to add `objects/info/alternates` or to put a
link in place of a folder it may write, just before omac opens that folder for
the run being started (Q8). The engine doesn't stop or wait for them (a ticket's run can last
hours, so waiting would hold every other ticket of the project), and it
accepts this race as a risk (§15): a run must land its change inside the
window of that one command, and a change that stays (an `alternates`
file, a replaced object, a link) is found by the engine's next check.

**Without a sandbox there is no protection here.** With
`sandbox = "none"` the agent runs as the node user (§12.5, §15). It can
write the clone's config and hooks, change them between the engine's
check and its command, write the node user's own git config, or put a
program on the `PATH` the engine's git uses, so an unsandboxed agent can
make the engine's git commands run code of its choosing, while the
engine holds a push token (§8.6). The check above catches a careless
change, not a deliberate one. Only the sandbox protects the clone, the
engine's commands on it and the person's own checkout, and only while
nothing else on the node runs unsandboxed (below).

**Every run of the ticket's code needs a sandbox.** The implementer isn't
the only run that executes what it wrote: a review run that runs the tests
(§8.2, §12.3) runs the test files, scripts and build steps (a
`postinstall`, say) of the branch, and a planning run that builds or tests
the project runs what earlier tickets merged. `readonly` is only as
read-only as the sandbox that holds it: an unsandboxed reviewer runs that
code as the node user, so a sandboxed implementer can write a test that
writes `.git/hooks/pre-push`, the person's checkout or `~/.local/bin`, or
pushes with the node's SSH agent, and the reviewer's `npm test` does it
without any sign-off. A project therefore **runs unsandboxed** when any
profile that runs code from its clone has an effective `sandbox` of
`"none"` (§7.9, §7.11): its `implementer`, the profile of each `dispatch`
and `review` effect of its workflow (§6.3), `planner`, or `chat` (§9.3). Such a project
is treated as a whole as having no sandbox (below, Enforcement): every
elevation on it is refused, it can't pre-approve a set with `git_push`,
`skills` or `secrets`, config validation warns about it (naming the
project and each unsandboxed profile with its role), and the project's
settings, the ticket dialog's Details, the web board's Ticket page and the
`elevation` item say "runs unsandboxed: <profile> (<role>) runs this
project's code without a sandbox". Unsandboxed runs still work, as before
sets existed; the warning is so the person doesn't trust the
implementer's sandbox to hold more than it does.

**Every agent on the node, too.** Nodes are shared by projects (§7.3,
§12.1), and every built-in profile defaults to `sandbox = "none"`
(§12.1), so a project whose own profiles are all sandboxed often shares
its node with another project that keeps the defaults. That project's
unsandboxed agent runs as the node user. It can write the first project's
clone (`config`, `hooks/`, objects and refs), its worktrees, the person's
checkout used as its `clone` (§7.5), the node user's global git config
and the `PATH`, and read the environment of the engine's `git push` on
that node (§8.6, §15). An agent the person starts on the node outside the
board can do the same. **An unsandboxed agent of any project voids the
guarantees of this section (the clone, the worktrees, the person's
checkout, the node user's git config, the `PATH` and a push's
environment) for every project on its node.** The engine doesn't refuse
anything for it: a project is judged as running unsandboxed (above) by
its own profiles only, so its elevations can still be approved and its
sets pre-approved. It says so instead. A project **shares a node with
unsandboxed agents** when one of its nodes (its `default_node`, else the
global one, §7.3; each node with a `[nodes.<name>] clone` for it, §12.2;
each node where it has a worktree) is also a node of another project that
runs unsandboxed. Config validation warns about it, once for each such
node, naming the projects, and the project's settings, the ticket dialog's
Details, the web board's Ticket page and
the `elevation` item say "shares <node> with <project>: <profile> (<role>)
runs there without a sandbox", once for each such node, project and
profile. The `elevation` item still offers Approve: the run's own sandbox
holds what the run itself can do, while the mark says what the other
agents can undo around it. To keep the guarantees, every project on the
node uses sandboxed profiles, or the projects that don't use another
node. The mark reflects where the other project's runs are placed now: a
`node:<name>` label or a capability fallback (§7.3) can place one on a
node before it has a worktree there, so the mark can come after the
risk. Removing the mark (the other project sandboxed, or its worktrees
cleaned up) doesn't undo what its agent already wrote: a hook, the node
user's `~/.gitconfig` or a program on the `PATH` stays until someone
removes it.

**Objects the run can replace.** `objects/` is writable as a folder, but
the rest of the git folder isn't, so the git commands a run makes can't
write `gc.pid`, `gc.log` or `packed-refs` there: the engine sets
`gc.auto=0` in the run's environment (`GIT_CONFIG_COUNT=1`,
`GIT_CONFIG_KEY_0=gc.auto`, `GIT_CONFIG_VALUE_0=0`), so a commit doesn't
start an automatic `gc` that would fail halfway after repacking. The
engine's own git commands on the clone keep git's default `gc.auto`, so
git still collects garbage there; only the run's environment sets it to
0. omac can't allow creating files there without deleting or replacing them
(Q8), so a run can replace an existing loose
object or pack with other content under the same name: git doesn't
recompute an object's hash when it reads it. Pushes are safe (the remote hashes what it
receives), local trees aren't. So the engine hashes every object of the base commit's tree before it prepares a
worktree from it or merges into it (§7.5, §8.5), and fails the step with
an `error` naming the object if one doesn't match its name. Another live
run can still replace an object after that hash and before the command
(above, an accepted risk). The person's own git commands in their
checkout get no such check: a `clone` that is the person's checkout
accepts that risk (§15), and with it objects reached through an
`objects/info/alternates` a run added, which the engine's check of that
folder catches only for the engine's own commands.

**The person's own checkout.** A `clone` that is the person's own checkout
(§7.5) is protected by the sandbox: a run can't write its `config`,
`hooks/` or `info/`, so the git commands the person runs there afterwards
run only what they set up. What a run does write is commits on
`board/<KEY>`; checking that branch out and building it runs its files,
as checking out any pull request does, so the person reads it first. With
`sandbox = "none"` nothing protects the checkout from the agent, which runs
as the node user (§12.5, §15): a project that runs unsandboxed, or that
shares a node with unsandboxed agents (above), should use the engine's
own clone (no `clone`, §7.5), not the person's checkout.

**What a set's folders open.** A set's `read` and `write` can't undo the
above: validation refuses an entry that is, or holds, a project's clone,
its git folder or a worktree root (§7.5), the board's own config and data
folders (§12), `~/.ssh`, `~/.git-credentials` or the home folder itself.
A `write` folder is
shared with everything else on the node that reads it: what a run writes
in a package cache, a folder on the `PATH` or under `~/.config` may run
later outside the sandbox, in the node user's own builds and shells. So
`write` is for folders only tools read from (a package cache whose
packages are checked against their lock file, say), the views,
`board permissions` and the `elevation` item list each `write` folder as
"shared with the node", and validation also refuses `~/.config`,
`~/.local/bin`, the global git config `~/.gitconfig` (which the engine's
own git commands read, above) and the shell's startup files. An entry inside `~/.ssh`,
the board's folders (its config folder, `~/.herdr-board` with its clones
and the worktree root, the data folder) or a clone's git folder is refused
as well, and a `write` entry inside a project's clone. Entries are paths on
whichever node runs the set, so they are compared by form, `~` for the
node's home: an absolute path under `/home/<user>`, `/var/home/<user>`
(Fedora Atomic's form), `/Users/<user>` or macOS's
`/System/Volumes/Data/Users/<user>` (not their `Shared`), `/root` or
macOS's `/var/root` (`/private/var/root`) counts as under `~`, and `/`,
`/home`, `/var/home`, `/Users`, `/var`, `/private`, `/private/var`,
`/System`, `/System/Volumes`, `/System/Volumes/Data` and
`/System/Volumes/Data/Users` hold the home folder. Case is ignored, since macOS's file
systems ignore it: `~/.SSH` is refused as `~/.ssh` is. An entry with
characters outside ASCII is also checked with them folded to their ASCII
look-alikes (compatibility forms, accents and Unicode's case mapping), and
refused when that opens a closed path, since a file system may fold them
too: `~/.ſsh` is refused. Entries are
literal paths: one with `*`, `?` or `[` is refused, so no sandbox reads it
as a pattern that matches a closed folder.

Example:

```toml
[permissions.registries]
description = "Install dependencies"
network = ["registry.npmjs.org", "crates.io", "static.crates.io"]
write = ["~/.bun/install/cache", "~/.cargo/registry"]

[permissions.mail]
description = "Send mail as the team"
skills = ["mail"]   # the skill declares its own secret
requires = ["mail"]
```

**Asking for a set.** A ticket asks for sets in its `permissions` field
(§5.2), each with who asked:

| Who asked | How | `by` |
|---|---|---|
| The person | The ticket dialog or Ticket page, `board ticket edit --permission <set>`, or the file | `human` |
| A schedule | Its template's `permissions` (§5.5) | `schedule:<id>` |
| A planning or chat run | A draft ticket's `permissions` (§9.1, §9.3) | `agent:<run>` |
| An implementation run, for a ticket it discovers | `board ticket new --discovered-from <KEY> --permission <set>` (§9.2) | `agent:<run>` |
| An implementation run, for its own ticket | `board permissions request <set>… --reason "<why>"` (below) | `agent:<run>` |

A set the config doesn't define is refused (400 `unknown_permission_set`);
an agent can only ask for sets the person defined, never make one. Asking
grants nothing. Accepting a draft or a triaged ticket (moving it out of
triage) grants nothing either: its requests stay requests.

**Pre-approved sets.** A project lists the sets it pre-approves in
`[permissions] approved` (§12.2; an elevated setting, §12.5). A run is
**granted** `default`, plus each set its ticket asks for that the project
pre-approves; a ticket that asks only for pre-approved sets dispatches as
any other, whoever asked. Any other set the ticket asks for is an
**elevation**.

**Sign-off.** An elevation needs the person's sign-off, for one run:
- A ticket that asks for an elevation isn't ready (§7.1) until the person
  approved it for its next run. When it would otherwise be ready (or, for
  a rework run, §8.3–§8.5, when that run would otherwise start), the inbox
  shows an `elevation` item (§11): the ticket, each set that needs sign-off
  with its `description` and what it adds, who asked and their reason.
  A ticket in the backlog doesn't ask the person yet.
- **Approve** grants those sets to the ticket's next implementation run
  only. The engine keeps the grant in `runtime/grants.json` (§5.1) until
  that run starts, and the run records it (§5.3): the sets, that the
  person approved them, when, and who had asked. Only an added request
  cancels a grant: a set added to the ticket's `permissions` before the run
  starts makes the whole grant lapse, and the `elevation` item comes back
  for every set that needs sign-off. Removing a set (Refuse of some sets,
  `board ticket edit --no-permission`, the views or the file) keeps the
  grant for the sets that remain. A grant also lapses when the ticket
  leaves its state for a `done` or `cancelled` one.
- **Refuse** removes the refused sets from the ticket's `permissions` (in
  its history, by `human`). The ticket then runs with what remains (the
  default, its pre-approved sets and any set already approved for its next
  run, whose grant stays) on the next dispatcher pass, once it has no
  unfinished run (§7.1): a stopped run (one that asked for the sets
  itself, below, or a refused hand-off) is still the person's to restart
  or cancel from its `agent_stopped` item (§7.8). To keep agents off the
  ticket instead, the person sets `agent: never`.
- Every run asks again: a rework run, a fix run (§8.5) and a later run after
  a take over each need their own sign-off. Two runs continue one run's
  work and keep its grant: a hand-off after a usage limit (§7.11), which
  starts without the person, and the person's own **restart** (§7.8),
  which counts as the sign-off (the views' confirmation names the sets it
  grants again; `board run restart` prints them). Both keep only the
  elevated sets the ticket still asks for. A set the ticket was given
  since that needs sign-off isn't covered by either: a hand-off waits with
  an `elevation` item until the person approved or refused it, and a
  restart answers 409 `needs_sign_off`, naming the set, and ends nothing.
  The inbox asks for that set too: while the views offer Restart on the
  ticket's latest implementation run (§7.8) and it would be refused so, the
  ticket has an `elevation` item, next to the run's `agent_stopped` item if
  it has one, whether the run is under way or over, also with
  `agent: never` and whatever its node lacks, as a restart asks for neither.
  Approve then starts nothing by itself: the person restarts the run, and
  the new one gets the set. A run under way goes on without it.
- A restart of a ticket that asks for a set the config doesn't define
  answers 409 `unknown_permission_set`, naming it, and ends nothing:
  nobody can approve such a set, so the person removes it from the ticket
  or defines it.
- A restart checks all this before it ends a run under way, and again once
  the agent is killed. If the ticket or the config changed in between so
  that the restart is refused after all, it answers with the same error,
  saying that the run has stopped, starts nothing, and leaves the run
  `stopped`, not `cancelled`: its `agent_stopped` item, and the `elevation`
  item for a set asked for meanwhile, are in the inbox.
- A grant never outlives the sandbox. If the project runs unsandboxed
  (above: the run's profile, or any other profile that runs the project's
  code, has an effective `sandbox` of `"none"`, §7.9, §7.11; changed since
  the grant, an elevated setting, §12.5) when a run with an elevated set
  would start, the engine refuses
  to start it and never drops the sets silently: a restart answers 409
  `needs_sandbox` and ends nothing; a hand-off doesn't start, its stopped
  run records why (`handoff_refused`) and gets its `agent_stopped` item (§7.8), the grant lapses, and the
  `elevation` item comes back offering only Refuse (below); the run after
  an Approve doesn't start either, its grant lapsing the same way. Refuse
  then removes the sets; after a refused hand-off the stopped run is still
  the ticket's unfinished run (§7.1), so the person also restarts it (now
  without the sets) or cancels it before the ticket runs again.
- A run's sets never change while it runs.

**An agent that finds it needs more.** An implementation run can ask for
sets for its own ticket with `board permissions request <set>…
--reason "<why>"` (through `board-bridge` in a sandbox, §7.9). The built-in
template tells the agent to commit its work first and that the request
ends its run. This is the only way a run token changes its own ticket's
`permissions` (§5.2): it adds requests, never grants or removes one. The
engine records the request on the ticket
(`by: agent:<run>`, with the reason), then ends the run as for a hand-off
(§7.11): its agent is killed and the run ends as `stopped`, recording
`elevation_requested`, without an `agent_stopped` item: the `elevation`
item stands for it. Approve starts a new run in the same worktree and
branch, on the same node, with the granted sets and a short note
(`{{elevation}}`, §12.3: which sets were granted, and that the earlier
run's work is in the worktree, to continue). Refuse leaves the stopped run
to the person as any stopped run: its `agent_stopped` item appears, to
restart (without the sets), take over or cancel (§7.8). A request for sets
the run already has, or only pre-approved ones, is answered at once and
doesn't end the run when all are granted to it; one from a run that has
submitted, has ended or is still starting is a 409 (`already_submitted`,
`run_over`, `run_starting`); one for a pre-approved set
it lacks ends the run the same way and a new run starts with it without
sign-off. When that new run is dropped during its start because the ticket
was moved or set to `agent: never` (§7.6), the request stands again once
agents may go on with the ticket, unless the person cancelled the stopped
run: another run starts, and for a set that needs sign-off the person is asked
again, as the approval went with the dropped run. A planning, review or chat
run can't ask (403 `run_token_refused`).

**Placement.** A set's `requires` adds to the run's requirements (§7.3) as
soon as the ticket asks for the set, approved or not, so the ticket waits
for a node that can take it before the person is asked; `default`'s
`requires` adds to every implementation run's.

**Enforcement.** The engine enforces a run's granted sets through omac:
- `sandbox = "omac"` (§7.9): when the run starts, the engine writes an omac
  sandbox profile for it on the run's node (`board-<run id>`, in omac's
  sandbox profiles folder) from the union of its granted sets: the worktree
  read and write and, in the clone's git folder, only the paths listed
  above (`readonly`: both read only), `read` and `write` as omac's
  filesystem rules, `network` as omac's filtered network with those hosts
  allowed and its network prompt off, so anything else is denied without
  asking (a prompt nobody watches would only stall the run, and sign-off
  happens before the run, here), `skills` and `secrets` as omac's, and for `git_push` the remote's host on its SSH port and the node's SSH agent.
  What omac has no exact rule for stops the run (below).
  It starts `omac-herdr start … --sandbox-profile board-<run id>`, which
  omac-herdr passes on as `omac start … --profile board-<run id>`: omac then
  uses that file instead of the configured one, for that start only, and
  doesn't start when it can't (Q8: neither is released yet, and M16.4 waits
  for both). When the run ends, the engine
  removes the profile file, the run's git config and the scratch folder
  (from a node that can't be reached, once it can). The account's
  config-home variable (§7.11) still reaches the harness as omac follows it. The node check and
  validation (§4.3, §7.9) require an omac-herdr and an omac with those
  options, and that
  each `skills` entry is registered with omac on the node.
- **What every omac run reads besides.** A profile of its own replaces
  omac's `default` one, so the engine's names what a run needs of what that
  one opens, all of it read-only:
  - **A git config of its own.** The node user's global git config
    (`~/.gitconfig`, `~/.config/git/`) stays closed, because it can hold
    tokens (`http.<url>.extraHeader`, a `url.<base>.insteadOf` with a
    password). On macOS git fails outright on a config it may not open, so
    the engine writes one for the run, `~/.herdr-board/runs/board-<run
    id>/gitconfig`, and points `GIT_CONFIG_GLOBAL` at it: git then opens
    neither of the person's files. It holds the identity (`user.*`,
    `author.*` and `committer.*` names and emails), the line-ending settings
    (`core.autocrlf`, `core.eol`, `core.safecrlf`), `core.quotePath`,
    git-lfs's filter, and a copy of the person's ignore list
    (`core.excludesFile`, else `~/.config/git/ignore`), with their includes
    followed. Nothing else is copied: no credential helper, header, URL
    rewrite, hook, alias or commit signing, so a run's commits aren't
    signed. The values come from the node user's global config only, never
    from the clone's, where a run could name a file for the engine to copy;
    git gives them with their scope, apart by NUL, so no value can pass for
    another. A value with a line break and a relative `core.excludesFile`
    (which git looks up in the worktree) aren't copied.
    No set can open that folder, so no run can write it.
  - **Its skills' folders**, `board-bridge`'s and the granted ones', links
    followed: `~/.agents/skills/<skill>` and `~/.config/agents/skills/<skill>`,
    and the folder named in the node user's own omac registry
    (`~/.config/omac/sidecar.json`), held to the closed folders and the
    rule on links below. A folder in the harness's own
    (`~/.claude/skills/<skill>`) needs nothing, since omac opens that for the
    harness; where it is a link, a run may have made it, so it must lead to
    the skill's folder in one of the first two, or the run doesn't start.
  - **The toolchains in the home folder** that omac's own `default` profile
    opens, those that are there: `~/.nvm`, `~/.bun/bin`, `~/.cargo/bin`,
    `~/.rustup`, `~/go/bin`, `~/.local/share/pnpm`, `~/Library/pnpm` and
    `~/.local/share/uv/python`. They hold programs, not credentials;
    without them a review run, which no set can give more, couldn't run a
    project's tests on a node whose tools are installed there. One that
    links to a closed folder, or through a link a run may have made, is left
    out.
- **Nothing a run, a repository or a clone's config can write chooses what a
  run gets.** Each value of the profile, the run's git config and its
  environment comes from the board's config and records, from the engine
  itself, or from files of the node user that no sandboxed run can write.
  So the run doesn't start, with an `error` that names the path and says what
  to do, in each of these cases:
  - **Links.** omac opens what a path leads to, and on macOS a run can put a
    link in place of a folder it may write, or anywhere in one. So the engine
    follows each path link by link, and the run doesn't start when one of them
    is where any run can write: at or in a `write` entry of any configured
    set, in a harness's own folders (an account's config home too), in the
    worktree root, a project's clone, `~/.herdr-board` or macOS's
    `/var/folders`. The `error` names the link. A `write` entry that is itself
    a link is refused for the same reason: name the folder it leads to. The
    person's links elsewhere, such as a `~/.cache` on another disk, are
    followed.
  - **The worktree's own omac registry** (`.opencode/sidecar.json`), which omac
    prefers to the person's, stops the run unless its list is empty, whether
    a run wrote it or the repository has it committed. The engine takes
    no folder and no skill from it.
  - **omac's other files in the worktree**, `.opencode/oh-my-agentic-coder.yaml`
    (which could give the run the tool cache other runs use) and
    `.opencode/skill-config.yaml` (which changes how skills run outside the
    sandbox), stop the run unless they are blank. What they should set
    belongs in the node user's `~/.config/omac`.
  - **What omac opens for the harness.** omac makes the harness's own folders
    writable for every run, whatever the profile says, and follows links in
    them. Before each omac start, whatever the run's kind, the engine looks at
    each of them on the run's node:
    - Claude Code: its config home, which is the account's
      `CLAUDE_CONFIG_DIR` (§7.11), else the one herdr-core's environment sets,
      else `~/.claude`; and `~/.local/share/claude`;
    - OpenCode: `~/.config/opencode`, `~/.opencode`,
      `~/.local/state/opencode`, and `opencode` and `opentui` in
      `~/.local/share` and in `$XDG_DATA_HOME` when it is set;
    - either: omac's tool caches, `~/.cache/omac` and `$XDG_CACHE_HOME/omac`.

    The run doesn't start when one of these folders is a link, also the
    person's own (the engine can't tell who made it), when a folder above
    one is a link where any run can write, or when it leads to a folder closed
    to sets, to `~/.config` itself, to the config of omac, omac-herdr or the
    Herdr app, or to `~/.local/bin`. One that isn't an absolute path, or isn't
    a folder, is refused too. For the caches, only the folder itself may
    be the person's link, where no run can write. To fix it, put the folder
    itself where the link is. A missing folder doesn't stop the start: omac
    makes a config home that `CLAUDE_CONFIG_DIR` names, OpenCode's data folders
    and its own caches, and leaves out any other, such as a missing
    `~/.claude`, which the harness then can't write. The engine reads these
    variables, and the `PATH` below, from the environment herdr-core runs
    programs with, which it also gives a run's terminal.
  - **The harness's program.** omac makes the program's folder readable, those
    of the links on the way to it, and the `lib`, `lib64`, `libexec` and `conf`
    folders beside each of those that is a `bin`, `sbin` or `libexec`; the same
    for the interpreter its first line names; and it runs `opencode --version`
    outside the sandbox. The engine finds the program as omac-herdr would. The
    run doesn't start when a link on the way to any of these is where a run can
    write, when one leads to a folder closed to sets, when OpenCode's program
    or its interpreter is where a run can write, or when Claude Code's is there
    and is a script or in a `bin` folder. Claude Code's own installer puts a
    plain program in `~/.local/share/claude/versions`, which is fine;
    OpenCode's puts one in `~/.opencode/bin`, which isn't: install it with
    npm or Homebrew.
  - **The `PATH`** herdr-core runs programs with has an entry that isn't an
    absolute folder (an empty one is the worktree), or one in a
    harness's folders, a clone, a worktree or `~/.herdr-board`: omac,
    omac-herdr and the engine run programs by name from it, outside the
    sandbox.
  - **omac's own config** (`~/.config/omac`, or `$XDG_CONFIG_HOME/omac`), or
    its `config.yaml`, `sandbox-profiles`, `sidecar.json`, `approvals.json`,
    `skill-config.yaml` or `skills-v2`, leads through a link to where a run can
    write, a set's `write` folder included.
- **The person's launch command.** omac's `config.yaml` can hold the command
  that starts its sandbox (`sandbox.default_profile`), and omac replaces only
  the sandbox profile in it: a flag such as `--allow ~/work` or
  `--open-port 3000` would widen every run beside its sets. No run can write
  that file, but a run would get more than its sets say, so the engine
  reads it on the node before each omac start and refuses a command that
  has anything besides what omac's own has: `{{self}} sandbox run`,
  `--profile`, `--allow-file {{socket}}`, `--open-port {{tcp_port}}`, the
  older `{{tmpdir_flags}}` and `{{per_skill_env_flags}}`, and after the `--`
  the program, with at most `env NAME=value` before it. It also refuses an
  `inner_cmd` other than the harness, a default that isn't omac's own
  sandbox, `data.scope: workdir` (a data folder the engine doesn't look at)
  and a file it can't read. What the person's own sessions need belongs in
  omac's `default` sandbox profile, which runs don't use. Launch commands that
  aren't the default don't matter.
- **What a run leaves in the harness's folders stays an accepted risk**
  (§15). The checks above keep those folders in place; they don't judge what is
  in them. Runs of one harness on a node share its settings, hooks,
  instructions, plugins and, for Claude Code's own installer, its program, and
  any of them can change these. What it leaves steers later runs,
  each inside its own sandbox and sets, and runs outside a sandbox
  once the person, or an unsandboxed agent, uses that harness there with the
  same config home. An account with a config home of its own, or a node for the
  board alone, keeps them apart. The same holds for a tool cache that omac's
  `config.yaml` shares (`cache.scope`), and for a folder on the `PATH`
  that the person opened with a set's `write`.
- **The scratch folder's path** is at most 70 characters: on macOS omac puts
  a socket under `$TMPDIR`, whose path may have 103, and doesn't start when it
  is longer. Where the node's own temporary folder would make it longer, as
  macOS's does, the scratch folder is made in `/tmp`, for the node user
  alone.
- **What can't be applied stops the run.** A run never gets more than its
  sets, nor less protection than they say: when omac can't hold it to
  exactly those, it fails before its agent starts, with an `error` naming
  each set and entry. omac-herdr without `--sandbox-profile`, or omac without
  `--profile`, on the node does so for every omac run, which is why M16.4
  is merged only once omac and
  omac-herdr have the option, or when the person decides otherwise (Q8).
  With omac 0.16 (Q8) so do, in a granted set:
  - `git_push`: omac can open a port only to every host. The board pushes
    branches itself (§8.5), so no run needs it for its own ticket;
  - `secrets`, and a `network` entry with a port (table above);
  - `*.example.com` without `example.com`, which omac opens with it;
  - a `read` or `write` path that isn't there (omac would skip it without a
    word), has a `$` in it (omac would expand it), or is a link to a folder
    a set can't open (below its real path, the rules of "What a set's
    folders open" apply again on the node, against the closed folders' own
    real paths too, such as a worktree root that is itself a link);
  - a skill that isn't registered with omac on the node.

  So does a skill that **is** registered there but not granted, omac-herdr's
  own included (it starts helper agents under the person's profile, outside
  the run's sets): omac starts every registered skill with every run and has
  no way to leave one out. A node thus gives all its omac runs the same
  skills, and a set with `skills` belongs on a node of its own (`requires`).
  Config validation warns about a `default` or pre-approved set of a project
  with sandboxed profiles that omac can't apply.
- The model provider's hosts are, for Claude Code, `api.anthropic.com` and
  `platform.claude.com` (which renews its sign-in), and for OpenCode those of
  the provider its model names, for the providers the engine knows
  (`anthropic`, `deepseek`, `google`, `groq`, `mistral`, `openai`,
  `opencode`, `openrouter`, `xai`). With another provider or no `model`, an
  implementation run needs the host in a granted set's `network`
  (`[permissions.default]`, say); a read-only run, which gets no
  configured set, doesn't start.
- `sandbox = "none"`: nothing enforces a set: the agent runs with the node
  user's full access (§12.5, §15). The engine says so plainly instead of
  pretending: the run records `enforced: false`, and the views show
  "unenforced" next to its sets. The `default`, `readonly` and pre-approved
  sets still run that way, as runs did before sets existed.
- A project that runs unsandboxed (above), whichever of its profiles has
  no sandbox: an **elevation is refused**, since the person can't approve a
  set for a run that nothing would hold to it, or whose work a later
  unsandboxed run of the same code would carry out of its sandbox. The
  `elevation` item says "needs sandboxed profiles: <profile> (<role>) runs
  without one", and offers only Refuse; `POST …/permissions/approve`
  answers 409 `needs_sandbox`. A set with `git_push`, `skills` or
  `secrets` can't be pre-approved for such a project either (config
  validation names the project, the profile and the set), since without a
  sandbox those keys mean nothing. A sandboxed run of such a project
  still records `enforced: true`: its own sandbox holds while it runs, and
  the project's "runs unsandboxed" mark says what the later runs undo.
- `git_push` reaches only an SSH remote (above). For a project whose
  `repo` is an HTTPS address, a `git_push` set can't be pre-approved
  (config validation names the project and the set), and its elevation is
  refused as above: the item says "needs an SSH remote: the project's
  `repo` is HTTPS", offers only Refuse, and
  `POST …/permissions/approve` answers 409 `needs_ssh_remote`.

**Views:** the ticket dialog's Details and the web board's Ticket page show
and edit the ticket's requested sets, each marked pre-approved or needing
sign-off; the `elevation` item offers Approve and Refuse (§3.1); the Runs
tab shows each run's granted sets, who approved an elevation, and
"unenforced" for a run without a sandbox; a project that runs unsandboxed,
or that shares a node with unsandboxed agents, is marked so in its
settings, the ticket's Details and the `elevation` item, naming the
profile and, for a shared node, the node and the other project (above); the settings view's and the web
board's Settings page's Permissions section lists and edits the sets, and a
project's settings its pre-approved sets (§12.5). `GET /v1/permissions`
and `board permissions` list the sets (§13.3, §13.4).

---

## 8. Review

### 8.1 Principles

- **Agent review is always adversarial.** The reviewer is a different agent
  run, with its own profile, ideally a different model. It is told to look for
  reasons to reject.
- **Model family:** with an account pool (§7.11), `[review] model_family`
  (§12.1, §12.2) says whether a review run must use a model of another family
  than the runs that wrote the code under review: `"different"` (the router
  skips accounts of every family whose implementation runs wrote the branch
  since the latest submitted review, falling back to the latest run's family
  alone when no account that could take the run lies outside them all; a run without an account
  adds no family, §7.11) or `"any"` (the default; the reviewer takes the
  first account that fits). Both are valid choices: a
  different family catches other mistakes, the same family keeps reviews
  running when only one provider has room.
- The reviewer **does not see** the implementer's transcript or summary. It
  sees the ticket (with acceptance criteria), the diff between the base and the
  ticket branch, and read access to the worktree (a review run is always
  read-only: the `readonly` permission set, §7.12). To run the project's
  tests, which usually write into the tree, it copies the worktree into
  its scratch folder (`$TMPDIR`) and runs them there, or points
  everything they write outside the worktree; its `{{permissions}}` and
  the built-in `review` template tell it so.
- An agent can never approve its own ticket: run tokens can't take human
  transitions, and a reviewer token can only submit a review.

### 8.2 Review run

1. On entering `agent_review`, the engine starts a review run (profile from the
   effect). It runs in a **separate worktree** of the same branch, at the
   submitted commit, outside the implementer's worktree:
   `<worktree_root>/<project>/<KEY>-review` in the project's clone on the
   node of the ticket's latest implementation run (§7.3 without one),
   detached at the commit that run submitted (§7.6), whatever its agent
   commits afterwards, or at the head of `board/<KEY>` for a ticket the
   person moved into the state; replaced in each round, after the engine has
   ended the ticket's earlier review runs still under way (an agent resting
   after its review ends as `submitted`, any other as `cancelled`). Its
   `.board/ticket.md` has the ticket with its acceptance criteria, the
   submitted commit and the command that shows the diff (from where the
   branch left `base_branch`), and nothing of the implementer's summary or
   earlier reviews. Review runs count against `max_reviewers` (§7.4), except
   a reviewer resting after its review when its own ticket's next round is
   due, since that round ends it. A ticket gets one review run each time it
   enters the state (when the engine has no record of the entry, §11, since
   its latest submission); one that fails or stops shows as `agent_stopped`
   and isn't started again by itself (D65). A review run that hasn't
   submitted when its ticket leaves the state (the person moved it) is ended
   as `cancelled`, freeing its slot (D73); one still starting then never
   launches its agent (§7.6).
2. The reviewer writes its result as JSON (schema in §5.4) and submits it with
   `board review submit <KEY> --file "$TMPDIR/review.json"`, in the
   scratch folder outside its read-only worktree (§7.12).
3. The engine validates it:
   - `verdict` is `pass` or `reject`;
   - `pass` is invalid if any finding is `blocker` or `major`, or any
     criterion is `met: false`. The engine turns such a result into `reject`
     and notes why in `verdict_note`;
   - `risk` is `low`, `med` or `high`;
   - `criteria` has an entry for each item of the ticket's acceptance
     criteria, with its text (case, white space, Markdown marks and
     punctuation don't matter: a link counts as its text, and the rest is
     compared as a discovered title is, §9.2); a review that leaves one out
     is refused, naming it, so the reviewer can submit again (D73, D83).
4. The engine stores the review as `round-<n>.json` and takes the first
   `system` transition from the ticket's state whose guards hold (§6.4), as
   the actor `system`. A ticket it closes without the person gets an
   `auto_done` inbox item (§8.4) as it reaches its `done` state: one the
   review sent there, or into the state with the `integrate` effect
   (`merging`), with no decision of the person's since. Under `pr` the
   review is also posted on the ticket's pull request (§8.5). If the engine stopped (or the move
   failed) after storing the review, the dispatcher takes that transition
   on its next pass: for a ticket still in a state with a `review` effect
   whose latest review came after it entered the state, unless an
   `integration_failed` item explains why it stays (§8.5). It does so in
   the background, since the move may integrate the branch, so a merge
   doesn't hold up dispatch; such a ticket gets no new review run
   meanwhile (D83).

Finding severities: `blocker`, `major`, `minor`, `nit`.

### 8.3 Rounds

- On `reject`, the ticket goes back to `in_progress`, and a rework run starts
  with the same profile, in the same worktree. `.board/ticket.md` then includes
  the findings. The dispatcher starts it (§7.1, before new tickets) when the
  ticket is in an `active` state, isn't `agent: never`, its latest review is
  a `reject` with rounds left and none of its implementation runs started
  since that review: the profile and node of its latest implementation run,
  within the limits (§7.4), the ticket not moving. An implementation agent
  still resting after its submission (§7.8) ends as `submitted` first. Each
  rejected round gets one rework run; one that fails or stops shows as
  `agent_stopped` and isn't started again by itself (D73).
- `[review] max_rounds` (default 3, §12) limits the loop. After the last rejected
  round, the ticket goes to `human_review` with an inbox item
  `review_exhausted`.

### 8.4 Human review policy

Configured per project (§12.2), `[review] human = …`:

| Value | Behaviour |
|---|---|
| `risk` (default) | Human review unless the review passed **and** the risk is `low` (the review's, and the ticket's own `risk` isn't higher). Low-risk tickets are closed with an informational `auto_done` inbox item and can be reopened. |
| `always` | Every ticket goes to human review after a passing agent review. |
| `never` | A passing agent review closes the ticket, whatever its risk, with an `auto_done` inbox item. Not recommended; shown with a warning in the project's settings. |

The default workflow follows the policy through the `auto_done_allowed`
guard (§6.3); a rejected review goes by the rounds (§8.3) under every policy.

In human review, the person sees, in this order: the reviewer's findings, the
acceptance criteria checklist, then the diff. **Approve** moves the ticket to
`merging`, which integrates it (§8.5): under `pr` it reaches `done` once its
pull request merges. **Request changes** takes a comment, moves the ticket to
`in_progress`, and starts a rework run whose task includes the comment.
**Cancel** moves it to `cancelled`. Each decision (`POST
/v1/tickets/:key/decision`, §13.3) takes the first state, in workflow order,
that a human transition from the ticket's `review` state allows now: for
Approve, a state with the `integrate` effect, else one of the `done`
category; for Request changes, an `active` state; for Cancel, a `cancelled`
one. It is stored (§5.4), and under `pr` posted on the pull request (§8.5).
In `merging` the person can Request changes (turning auto-merge off) or
Cancel; Approve has no transition there.

The rework run after Request changes is started by the dispatcher as in
§8.3, under every policy and also after `review_exhausted`: when the
ticket is in an `active` state, isn't `agent: never`, its latest decision
is `changes` with no review submitted since, and none of its
implementation runs started since that decision. Its `.board/ticket.md`
and its task (`{{human.comment}}`, §12.3) quote the comment, with the
latest review's findings when that review rejected; once an implementation
run has submitted after the decision, later runs no longer quote it (D83). Each request gets one
rework run; the review that follows it counts as a further round, so a
ticket that had used up its rounds comes back to human review after one
more rejection.

### 8.5 Integration and the pull request

What happens to a ticket's branch is configured per project,
`[integrate] mode = …` (§12.2):

| Mode | Behaviour |
|---|---|
| `pr` (default) | The ticket's life follows a pull request on the project's forge (below): a draft while the work goes on, the reviews posted on it, ready for review in human review, and **`done` once it is merged**. |
| `merge` | When the person approves, squash-merge `board/<KEY>` into `base_branch` in the project clone on the run's node, with `<KEY>: <title>` as the commit message. With `push_base = true`, the commit is pushed to the remote's base branch as well (below). |
| `none` | The branch is left as it is. |

`pr` is the default (Q1, D95): merging into a local base branch doesn't
reach the forge, where the work is shared, checked and kept, and a
person's local clone may be anywhere.

A project in `pr` mode **works as `none`** when its remote isn't on a
supported forge (§8.6: GitHub, or a Bitbucket named in `[bitbucket.*]`,
§12.1), or is on GitHub without the board's App (`[github]`, §12.1), and
says so: `GET /v1/projects/:slug` gives
`integration: { mode, effective, problem }` (§13.3), the board's toolbar
and the web Settings page show the problem ("`git.example.com` isn't a
supported forge: tickets close without a pull request", "pull requests need
the board's GitHub App, §12.1"), and `board doctor` lists it. A forge that
is configured but can't reach the repository (the App isn't installed on
it, or lacks a permission) is no fallback: its steps fail with `pr_failed`
(below), since the person meant to use it.

#### The pull request's life

Under `pr`, a ticket has one pull request at a time, from `board/<KEY>`
into `base_branch`, and the engine moves it along with the ticket:

| When | On the pull request |
|---|---|
| An implementation run's submission is accepted (§7.6) | The engine pushes the submitted commit to `board/<KEY>` on the remote. At the first submission it opens a **draft** pull request; later ones update the same pull request, its title and body included. A ticket in a `done` or `cancelled` state gets neither: one that closed without a pull request (under `merge`, or under `pr` before the App was set up) keeps it that way |
| A review is stored (§8.2) | The review is posted on the pull request, at the reviewed commit (below) |
| The ticket enters a `review` state with `notify` (`human_review`) | The pull request is marked **ready for review** |
| The person decides (§8.4) | Approve: an approval, then merging (below). Request changes: a change request with the comment. Cancel: the pull request is closed, with the comment |
| The ticket enters a state with the `integrate` effect (`merging`), by the person's approval or after a passing review the policy closes by itself | The pull request is marked ready if it is still a draft, and **auto-merge** is turned on with `merge_method` (`squash` by default) |
| The ticket enters a `cancelled` state other than by Cancel (a card dragged there) | The pull request is closed, with a comment naming the state |
| The forge merges it, by auto-merge or by hand | The ticket moves to `done` (below) |

- **Push:** from the project's clone on the run's node, through the node
  runtime: `git push` of the submitted commit to `refs/heads/board/<KEY>`
  at the repository's HTTPS address, with `--force-with-lease` against
  the run's **expected head**: the head of `board/<KEY>` on the remote
  that the run's preparation fetched and took in (§7.5), which the run
  keeps with its record; without a branch on the remote then, the branch
  must not exist. The engine then fetches, so `origin/board/<KEY>`
  follows. For GitHub, the push carries a token that exists for that
  `git push` only (§8.6); agents never push (§7.7).
- **Whose commits the push may replace:** the preparation of a run takes
  in the remote branch's head when it is the run's branch or ahead of it,
  fast-forwarding the branch to it, whoever made the commits: the
  engine's own pushes, its own branch update on the forge ("Rework from
  the forge", below), or someone's push. The run builds on them, so its
  submission carries them (a rebase in a fix run rewrites them along with
  the rest), and its push, though it may replace the branch, drops nothing
  the run didn't have. (A branch started afresh after its pull request
  merged takes the remote branch's head as its expected head instead, if
  the forge kept the branch, §7.5.) Such commits are part of the ticket's work from
  then on: the agent review and the person see them in the pull request's
  diff like the agent's own. Commits pushed **after** the preparation,
  which the submission doesn't contain, are never overwritten: the lease
  refuses that push. One exception is the engine's own: a branch update
  it asked the forge for, landing while a run was under way, leaves a
  merge of the base on the branch whose first parent is the expected head;
  the engine records each head its updates produce (in `runtime/prs.json`,
  below), and when a push is refused for such a head only, it pushes again
  against that head, as the merge it drops held nothing but the base,
  which a later update brings back.
- **A refused push:** a remote branch that has **diverged** from the run's
  branch at its preparation (commits replaced on the forge) isn't taken in
  either, and that run's push is refused too. A refused push raises a
  `pr_failed` item saying that the pull request has commits the board
  didn't push, and isn't tried again before the next submission, whose
  run's preparation takes in what it can: someone's later push, once
  fetched, is ahead and taken in; a diverged branch stays refused until
  someone joins the two on the forge or resets the branch there. When the
  branch was deleted on the forge before the engine's own update of it
  landed, the item says that instead, and the next submission makes the
  branch again.
- **Title and body:** the title is `<KEY>: <title>`. The body holds the
  ticket's body, its acceptance criteria as a checklist, the summary of the
  latest submission, in a linked project (§14) a line `Closes #<n>` naming
  the ticket's issue, and a last line `herdr-board: <KEY>`. The engine
  writes both at each submission; an edit made on the forge in between is
  replaced.
- **Finding it again:** the engine keeps the ticket's pull request in
  `runtime/prs.json` (§5.1): its number and address, the commit it pushed
  last, the heads its own branch updates produced, the address of each review
  it posted (for the ticket's Review tab, §3.1), and the state the last
  poll saw. Without a record (a new data folder, an invalid file), it
  looks the pull request up by its head branch, `board/<KEY>`; a ticket
  without one opens one at its next submission. The lease doesn't depend
  on the record, since the expected head is the run's (above). While the
  file is invalid, the engine keeps its records in memory only, never
  writing over the file, and loses them when it restarts: a branch update
  of its own whose head is lost so is treated as anyone's commits, and a
  push it refuses waits for the next submission. A closed pull request is
  reopened at the next submission,
  or a new one opened when the forge can't reopen it.
- **Agent reviews:** posted by the board's identity at the reviewed commit,
  as one review. Its body has the verdict, the risk, the criteria checklist
  (met or not, with the evidence) and the findings that name no place. A
  finding with `file` and `line` inside the pull request's diff becomes an
  inline comment on that line; one whose place is outside the diff goes in
  the body with its place. A `reject` is a change request and a `pass` a
  comment, where the forge lets the board's identity do so. GitHub doesn't
  let a pull request's author approve or request changes on it, and the
  board's App is the author, so on GitHub both are comment reviews whose
  first line is the verdict (Q7). When the forge refuses the reviewed commit
  (a later push rewrote the branch, so it is no longer in the pull request),
  the review is posted at the pull request's head with every finding in its
  body and the commit it read, so it holds none of the later steps. A
  review stored while the pull request is closed or merged isn't posted,
  even when the pull request opens again: it would be out of date.
- **The person's decisions:** Approve becomes an approval, Request changes
  a change request with the person's comment, Cancel a comment and the
  pull request closed. They are posted as the person when the engine has a
  token of theirs (`[github] person_token_file`, §12.1), which also meets a
  branch rule that asks for an approval. Without one, the App posts them as
  comment reviews naming the decision and that the person took it in the
  board, and an approval a rule asks for has to be given on the forge: the
  pull request then waits in `merging`, and its `pr_blocked` item says so
  (Q7).
- **Failures:** a push, an opening, an update, a review posted or a pull
  request marked ready that fails holds no move of the ticket: the ticket
  goes on through its workflow, and the step is tried again a minute
  later, then after a wait that doubles with each failure, up to six hours,
  as cleanup is (§6.3). The first failure raises a `pr_failed` notice with
  the reason; a later one replaces it, so the ticket shows one item with
  the latest reason, and it goes once the step has worked. A refused push
  (commits the board didn't push) isn't tried again before the next
  submission (above). Approving a ticket whose pull request doesn't exist yet
  fails as below. A step on a forge that is reached from a node waits while
  that node can't be reached, rather than failing (§8.6).

#### Merging

- **Approve** takes the ticket into the state with the `integrate` effect
  (`merging` in the default workflow, §6.4, §8.4). The engine integrates
  **before** the ticket enters it, as in every mode: under `pr`, the pull
  request is marked ready, reopened if it was closed, the person's approval
  posted, and auto-merge turned on with `merge_method`: `squash` (the
  default), `merge` or `rebase`. A pull request that can merge at once
  (its required checks passed and nothing else holds it) is merged at once,
  since GitHub turns auto-merge on only for one that still waits; so is one
  in a repository that doesn't allow auto-merge, once the forge reports it
  mergeable, at a later poll. A pull request the engine can't find, or a
  forge that refuses the approval or the merge, is a failure (below).
- **Only the approved submission merges.** While the ticket's latest
  submission is still to be pushed, Approve takes a ticket whose pull request
  is open to `merging` without asking the forge for anything: the push comes
  first, then the approval, then the merge, which the engine makes itself at
  a later poll. Until the pull request shows the pushed commit, a poll of it
  merges nothing and starts no rework. A submission whose push was refused
  can't be approved: a failure that says so. So is Approve without a record
  of the pull request (above) when its head isn't the submitted commit. A
  merge the engine makes at a later poll comes only once every agent review
  and every decision of the person's is posted, and takes only a head the
  engine pushed or that its own branch updates made. A review that can't be
  posted doesn't hold the merge for good: the ticket's `pr_failed` item says
  that the merge waits for it, and after five failed tries in a row (about a
  quarter of an hour) of posting it, or of the pull request's update before
  it, the item says that the merge no longer waits. The review stays on the
  board. With commits someone
  else pushed since, the ticket waits in `merging` with a `pr_blocked` item:
  the person merges on the forge, or requests changes, so that the next run
  takes them in.
- **`done` means merged.** Under `pr` the ticket waits in `merging`, a
  `review` state without `notify` (so it raises no inbox item), until the
  engine sees the pull request merged; then it takes the system transition
  `merging → done` (guard `integrated`, §6.3), and `deps_done` holds for its
  dependents. Under `merge` and `none`, the integration is done as the
  ticket enters `merging`, so `integrated` holds and the ticket goes on to
  `done` at once.
- **Merged by hand:** a pull request merged on the forge in any other way
  (by the person or anyone else) moves the ticket to `done` from whatever
  state it is in, through the default workflow's `* → done` system
  transition (guard `pr_merged`). Its runs still under way are ended as
  `cancelled` (one still starting is recorded so at once, and its agent
  ended once its terminal is known), and a submission that arrives from one
  afterwards (a review run in `agent_review`, say) is refused like any
  submission from an ended run. The engine records the pull request merged
  with the ticket's move still to follow, so a move that fails (a store
  error) is tried again as a failed step is, with a `pr_failed` item; a
  ticket that entered its state after the merge (a Request changes taken
  before the poll saw it) doesn't satisfy `pr_merged` and stays there, with
  a `pr_merged` notice saying so. A **cancelled** ticket is the exception: `cancelled` has no way out
  (§3.1), so `pr_merged` doesn't hold there and the ticket stays where it
  is (for example, one whose pull request was merged while the engine was
  still trying to close it, `pr_failed`). The engine stops trying to close
  it, which resolves that `pr_failed` item, and records a `pr_merged`
  notice instead (§11), saying that the pull request of a cancelled ticket
  was merged, with a link to it; its work is in the base, and undoing it is
  the person's call.
- **Closed without merging:** a pull request closed on the forge sends a
  ticket in `merging` back to human review (system transition
  `merging → human_review`, guard `pr_closed`). In any state but a
  `cancelled` one, a `pr_closed` notice is raised; it replaces the ticket's
  `human_review` item, as `integration_failed` does (§11). Approving again
  reopens the pull request; the next submission does too. A pull request
  **deleted** on the forge (Bitbucket can) counts as closed, and the item
  says that it was deleted. It can't be reopened: Approve fails saying so,
  and the next submission opens a new one.
- **A done ticket reopened:** its merged work is in the base, so its next
  implementation run starts `board/<KEY>` afresh from `origin/<base_branch>`
  (§7.5), and its next submission opens a new pull request.

#### Following the forge

The engine has no public address that a forge could call, so it **polls**
instead of taking webhooks:

- Every `poll_interval` (`[github] poll_interval`, default 60 s), the
  engine reads each repository's followed pull requests (those of tickets
  in a state other than `done` and `cancelled`, and of tickets in `done`
  or `cancelled` whose pull request the last poll saw open, such as one
  dragged to `done` by hand or one whose closing failed) in one request
  per repository (GitHub's GraphQL API): its state, draft or ready, merged,
  mergeability and merge state, auto-merge, head commit, and the rollup of
  its checks. A pull request the engine just changed is read again 10 s
  later as well.
- **The checks one by one** (name, whether the base branch's rules require
  it, conclusion, link) take further requests: one per open pull request
  with checks, and one more for every further 100 checks. They are read
  at each poll, whatever the rollup says: it stays the same when a check
  finishes beside a failed one, runs again or is added. What was read
  belongs to the head and the poll it was read at: once the head moves, the
  views show no checks and no merge state until they are read again, and
  after a poll that couldn't read the single checks (the rate limit below,
  an error), they say so instead of showing an earlier poll's. What the
  engine does to a pull request while a poll reads the single checks (an
  approval, a push, a merge, a close) is newer than that poll's answer and
  stays; the next poll reads it again.
- **Rate limit:** each answer says how much of the forge's budget is left.
  Under 10 % of it, the engine spreads the rest evenly until the budget's
  reset, polling less often; when it is used up, or the forge asks it to
  wait (GitHub's secondary limits, `Retry-After`), it sends nothing until
  then. This holds for the reads of single checks too: each answer's
  budget counts, the first refusal or an empty budget ends the poll's
  reads, and under 10 % only failing checks, which a fix request needs, are
  read one by one. Writes (pushes aside, which don't count) wait the same
  way and go before reads; a push refused over a branch update the engine
  has yet to look up waits too, and goes on after it. `/v1/health` lists a
  forge that is waiting, with until when (`problems.forges`, §13.3).
- A poll that fails (an unreachable forge, an error) is tried at the next
  interval, and a forge that has failed for 10 minutes is listed in
  `/v1/health` with the error. A failed poll moves nothing.
- **Blocked, or waiting:** GitHub's merge state `BLOCKED` only says that a
  rule isn't met yet, and most drafts have it. The views say `blocked` for
  required checks that fail or are pending, and, once the ticket is in a
  state that integrates, for something the board can't do. A draft is shown
  as a draft; before human review a ready pull request waits for the
  ticket's work and review, and in human review for the person's decision,
  whose Approve posts the approval when the board has the person's token
  (otherwise a required approval is given on the forge).
- What the poll sees is the ticket's `pr` that the views show (§3.1, §3.4,
  §13.3); each change reaches the change feed as a change of the ticket's
  project.

#### Rework from the forge

While a ticket is in `merging`, the poll may find that the pull request
can't merge as it is:

- **Failing required checks:** a check that the base branch's rules
  require ended in failure, a time-out or cancellation, at the pull
  request's head. The fix request names each failing check with its link and
  output (title, summary and text), and, for a GitHub Actions job, the last
  200 lines of its log (this needs the App's `actions: read` permission;
  without it, the output and the link only).
- **A conflict:** the forge reports that the pull request can't be merged
  (GitHub: `CONFLICTING`). The fix request asks for a rebase onto
  `origin/<base_branch>`.
- **Only behind the base,** where the rules ask for a branch that is up to
  date: no fix run. The engine updates the branch on the forge (GitHub's
  "update branch", which merges the base into it) and goes on waiting; one
  the forge accepted but that hasn't shown up after 5 minutes is asked for
  again (D136). While the engine can't tell yet whether a new head is its
  update's (the forge didn't answer), it asks for no other. The next poll
  that sees the branch's head as a merge of the base whose first parent is
  the head before the update records that head as the engine's own (§8.5
  "Whose commits the push may replace").

A fix request is stored as `reviews/<KEY>/fix-<n>.json` (§5.4, committed as
`system`); auto-merge is turned off, and the ticket takes the system
transition `merging → in_progress` (guard `pr_fix_needed`). The dispatcher
starts its rework run as for a rejected review (§8.3): when the ticket is in
an `active` state, isn't `agent: never`, its latest review, decision or fix
request is the fix request, and none of its implementation runs started
since; with the profile and node of its latest implementation run, in the
same worktree and branch. Before it starts, the engine fetches, and
fast-forwards `board/<KEY>` to the pull request's head when that is ahead
(after an update on the forge, or someone's push): the run builds on that
head, and its push may replace only it (§7.5, "Whose commits the push may
replace" above). Its `.board/ticket.md` and its task
(`{{pr.fix}}`, §12.3) carry the failing checks with their output and logs,
or the rebase: "rebase `board/<KEY>` onto `origin/<base_branch>`, resolve
the conflicts, run the tests, then submit". The run submits as any run; its
push replaces the branch (`--force-with-lease`, above), and the ticket goes
through agent review and the human review policy again. As after Request
changes (§8.4), the review that follows counts as a further round.

- **Limit:** `[integrate] max_fix_runs` (default 2) fix requests per ticket
  since the person's latest decision (since the start without one). A
  failing check or a conflict that comes with none left sends the ticket
  to human review instead (system transition `merging → human_review`,
  guard `pr_fix_exhausted`) with a `pr_blocked` notice naming the checks
  or the conflict. Auto-merge is turned off here too: the person is being
  asked, so checks that pass on a re-run don't merge the pull request
  before they decide. While the pull request still can't merge, the
  notice follows its reason (failing checks that become a conflict, say).
  The person can Approve again (which counts afresh, and turns auto-merge
  on again), Request changes or Cancel.
- **No way out in the workflow:** a workflow with no system transition out
  of the integrating state with the guard the fix needs (`pr_fix_needed`,
  or `pr_fix_exhausted` once the fix runs are used up) stores no fix
  request and leaves auto-merge as it is; the ticket stays where it is with
  a `pr_blocked` notice that names the missing transition, and the move is
  the person's.
- **Many checks:** the engine reads all of the head's checks, page by page
  (GitHub gives 100 at a time), so a failing required check is found
  however many checks the head has.
- **Blocked for another reason:** a pull request that waits for something
  the engine can't do (an approval a rule asks for, a rule the board's
  identity can't meet; GitHub's merge state `BLOCKED` with no check failing
  or pending) stays in `merging` with a `pr_blocked` notice that says what
  it waits for. The notice goes when the pull request moves on.

#### Merge mode

- **The commit:** after a fetch (an unreachable remote isn't a failure
  without `push_base`), the squash commit is made in a temporary worktree,
  `<worktree_root>/<project>/<KEY>-integrate`, detached at the local
  `base_branch`, or at the remote's when the local one is behind it or
  missing, so the commit holds only the ticket's changes. The worktree is
  removed afterwards. `base_branch` then moves to the commit: by a
  fast-forward in the worktree that has it checked out (the person's clone,
  say), which git refuses if it would overwrite changes there, otherwise by
  a ref update that fails if the branch moved meanwhile. No working tree is
  ever reset. A branch whose changes the base already has integrates
  without a commit. A conflict, a refused fast-forward, or a node that
  can't be reached is a failure.
- **`push_base = true`:** the fetch must work, and the squash commit is
  made on the remote's `base_branch` and pushed there (a fast-forward,
  refused if the remote moved meanwhile) before the local `base_branch`
  follows; a local base that has commits of its own is left as it is, with
  a warning in the answer. A refused push is a failure. A GitHub remote
  pushes with the App's token as above (and the clone's
  `origin/<base_branch>` is moved to the pushed commit when `origin` is
  that repository), any other with the node's own git credentials. Neither
  push runs the clone's git hooks, so a `pre-push` hook there (Git LFS's,
  say) can't hold up or fail an approval. A project on GitHub without a
  usable App (`[github]`, §12.1) is a failure that says so. Once the push
  landed the work is in the base, so whatever keeps the local base from
  following (a working tree with changes the fast-forward would overwrite,
  say) is a warning too, not a failure. When the remote's base has the
  branch's changes already (a push whose answer was lost), nothing is pushed
  and the local base follows all the same. A ticket the review policy closes
  (§8.4) has no answer to the person: its `auto_done` item says the warning.

#### In every mode

- **What integrates:** the ticket's branch, from the node of its latest
  implementation run that checked out the branch (the run's node). A
  ticket without one (no run, or none got as far as its worktree, so any
  work was done elsewhere) has nothing to integrate and moves at once, as
  under `none`, also under `pr`, where it then has no pull request. A
  clone that has lost `board/<KEY>` since is a failure, naming the branch,
  so the ticket doesn't close with its work silently left behind (D83).
- **On failure** (any mode): the ticket stays where it is, or, when the
  engine was moving it after a review (§8.2, §8.4), goes to the workflow's
  human review state instead (the first `review` state with `notify`): an
  inbox item `integration_failed` with the reason replaces its
  `human_review` item (§11), and the ticket's earlier `integration_failed`
  item, so failing again shows one item with the latest reason. The
  person's move or decision gets a 409 `integration_failed` (§13.3).
  Approving again tries again; under `merge`, a branch the person merged by
  hand in the meantime integrates without a commit.
- One ticket's integrations take turns, so a double click merges once. A
  move into an `integrate` state (the person's move or decision, or the
  engine's after a review) and its integration are one turn of the
  ticket: another move of the ticket waits for both (D83). The store's
  queue isn't held during the integration, so other writes go on; once the
  branch has integrated (under `pr`: auto-merge is on, or the pull request
  merged), the move follows if the ticket is still in the state it was
  moved from, even if an edit changed a guard meanwhile (the merge can't be
  taken back); a ticket moved elsewhere meanwhile stays there, whatever
  moves it could make from there, and the person's answer (a 409
  `transition_rejected`) says the branch was integrated. After a review
  there is no one to answer: under `merge`, unless the ticket is in a
  `done` state by then, a `pr_merged` item says that its work is in the
  base (under `pr`, the poll that sees the merge does).

### 8.6 Forges

The engine reaches a forge through an **adapter** with these steps: push a
branch; open, update, reopen and close a pull request; mark it ready; post a
review with inline comments; approve or request changes; turn on auto-merge
or merge; update a branch from its base; and read pull requests' state,
checks and check logs. The lifecycle (§8.5) is the same for every forge.

| Forge | State | Where its steps run |
|---|---|---|
| **GitHub** (`github.com`) | Built in M6 | API calls from the engine, as the board's GitHub App; pushes from the run's node, with a token for that push only |
| **Bitbucket** (Data Center and Server) | Built in M6 | API calls from a node with the capabilities the project requires (§7.3), through the node runtime, with a token that stays on that node; pushes from the run's node, with its own git credentials. While no such node can be reached, steps and polls wait, with an inbox item (below) |
| Bitbucket Cloud, GitLab, Forgejo, Gitea, Azure DevOps and others | Not supported | A `pr` project there works as `none` (§8.5); `merge` and `none` work as everywhere |

**A forge without a feature** keeps the same states, and the adapter does
this instead:
- no draft pull requests: the pull request opens as an ordinary one at the
  first submission, and marking it ready does nothing;
- no auto-merge: the engine merges once the forge reports the pull request
  mergeable with its required checks passed;
- no inline comments: findings go in the review's body, with their place;
- no approvals or change requests by the board's identity: comment
  reviews that name the verdict or decision;
- no required checks: nothing to fix but conflicts.

**The board's GitHub App** is the board's identity on GitHub, so pull
requests come from the App, not from the person's account.

- **What it needs:** repository permissions Contents (read and write:
  pushes and branch updates), Pull requests (read and write), Checks (read
  and write) and Metadata (read); optionally Actions (read), for job logs
  in fix requests, and Workflows (read and write), for pushing changes to
  `.github/workflows` (a push that changes them is refused without it, and
  reported as `pr_failed`); and Issues (read and write) for a project
  linked to GitHub's issues (§14.1). It is installed on every repository of a
  project in `pr` mode or in `merge` mode with `push_base`, and on every
  linked one. The repository should allow auto-merge (otherwise
  the engine merges, above) and the `merge_method` the project uses.
- **Its private key** lives on the control node only: a file named by
  `[github] private_key_file` (§12.1), mode `0600`, never in the data
  folder or its git history, never sent to a worker. `board doctor` checks
  that it reads and GitHub takes it, and that the App is installed on each
  project's GitHub repository with the permissions above, through the
  engine (`POST /v1/forges/check`, §13.3), so the key and its tokens never
  leave it: a missing installation or required permission is a problem for
  a project that pushes through the App (one in `pr` mode, or in `merge`
  mode with `push_base`) and a warning for any other; a missing optional
  permission, and a `pr` project's repository that doesn't allow
  auto-merge, are warnings. Without `[github]`, a `pr` project on GitHub is
  a warning (it works as `none`, §8.5) and a `push_base` one a problem (its
  approvals fail).
- **Tokens:** with the key, the engine signs a JWT and gets an
  installation token for each repository's installation (looked up per
  repository), which lasts an hour; it uses it for its own API calls and
  gets a new one five minutes before it ends. For a push, the engine mints
  a token limited to that repository with Contents (and Workflows) write,
  and hands it to the run's node for that `git push` only: in the
  environment of the node runtime's `exec`, read by a one-shot credential
  helper given on the command line (after an empty `credential.helper`,
  so none of the node's own helpers is asked or stores the token; it
  answers for `github.com` only). The push goes to the HTTPS address of
  the project's `repo`, which also decides whether a project uses the App
  at all, for `board doctor` as for the push (not the clone's `origin`).
  It never falls back to the node's own credentials: an empty
  `http.extraHeader`, unscoped and for the whole address, keeps the
  node's own headers off it; rules for the whole address that map it to
  itself outdo the node's `url.<base>.insteadOf` and `pushInsteadOf`
  rewrites, only HTTPS is allowed, and a rewrite git still prefers fails
  the push with a reason that says so. The token is never written to a file, a
  worktree or the git config, and never put in an agent's environment or
  terminal. The engine revokes it as soon as
  the push ends (it would lapse within the hour anyway). Worker nodes need
  HTTPS access to `github.com` for the push.
- **What that keeps from agents:** an agent in an `omac` sandbox (§7.9)
  can't reach the token at all. An agent without one (a profile with
  `sandbox = "none"`) runs as the same OS user as the `git push`, and can
  read that process's environment while the push runs
  (`/proc/<pid>/environ`); its terminal is usually still open then
  (§7.6). Such an agent could take the token for those seconds and push
  with it to any branch or tag of the repository that no rule protects.
  The engine narrows this without closing it: the token lives only for the
  push and allows Contents (and Workflows) on one repository only, so it
  can't merge, approve or change settings; and `board doctor` warns about
  a project that pushes through the App whose base branch has no rule
  against direct pushes (a ruleset that requires a pull request or restricts
  updates, or branch protection that requires reviews, restricts who can
  push or locks the branch), as far as the App can read the repository's
  rules; protection it can't read is counted neither way. Under `push_base`
  the board pushes to the base branch itself, so a rule there refuses its
  pushes unless the App may bypass it, and the token then may too: the
  warning names a sandbox or `pr` mode instead. Only a sandbox keeps the
  token out of an agent's reach: profiles that must not be able to push use
  `sandbox = "omac"`.
- Creating the App and installing it is the person's step; its setup
  guide is [`docs/github-app.md`](github-app.md): the permissions above,
  where the key goes, the installation and the repository settings.

**Bitbucket Data Center** (and Server, version 8 or newer) is reached from a
**node**, never by the engine itself: such a Bitbucket is often behind a VPN
that only some machines are in. Bitbucket Cloud has another API and isn't
supported.

- **Which projects:** the config names each Bitbucket (`[bitbucket.<name>]`,
  §12.1). A project is on it when its `repo` names a repository there:
  `https://<host>/scm/<PROJECT>/<repo>.git`, or over SSH
  `ssh://git@<host>:<port>/<PROJECT>/<repo>.git` or
  `git@<host>:<PROJECT>/<repo>.git`. A `repo` on any other host is an
  unsupported forge (§8.5).
- **Which node:** a worker that has every capability the project requires
  (`[placement] requires`, §7.3): the project's default node (§4.3) if it
  does, else the others that do. Of several, the first that is connected
  makes the call; when it goes away, the next try takes another. A project
  that requires nothing is called for from its default node. The node needs
  `curl`, and HTTPS access to Bitbucket.
- **The token stays on the node.** `token_file` is a path on it, holding an
  HTTP access token of the account the board acts as, with write permission
  for the repositories; only its owner may read the file (`0600`). Every
  node that may make the calls needs one. The engine knows the path only: it
  runs a small script on the node (the node runtime's `exec`, §4.4), which
  reads the file and hands the token to `curl` through a pipe, so it is in
  no command line, no environment, and in nothing the engine receives,
  stores or logs. An answer that contains the token is held back on the
  node, and fails the step. A missing file, or one others can read, fails
  the step too, with a reason that names it. An agent without a sandbox runs
  as the node's user and can read the file, as it can the node's git
  credentials (§7.9); an `omac` sandbox keeps it out.
- **Pushes** go from the run's node to the project's `repo` with that node's
  own git credentials, as its clone fetches with (§7.5), without asking for
  any and without running the clone's hooks. The lease is the one of §8.5. A
  push that a hook or rule on Bitbucket declines is a failure that is tried
  again (§8.5 "Failures"), not a refusal for good. In `merge` mode,
  `push_base` pushes as to any remote that isn't GitHub.

What it does differently:

| Step | On Bitbucket |
|---|---|
| Draft | A draft since 8.17. An older one ignores it: the pull request opens as an ordinary one, and marking it ready does nothing |
| Agent reviews | Comments: one on the line for each finding in the diff, then one with the body. Bitbucket has no review that is posted as a whole, so each comment ends with a line that names it (`herdr-board: <KEY> review 2`, `herdr-board: <KEY> review 2, finding 1`), and a review that was cut short goes on where it stopped, posting nothing twice. The Review tab links a round to the comment with its body. Only comments by the token's account count: a copy of such a line in someone else's comment means nothing. Of several nodes, each needs a token of the same account |
| The person's decisions | Comments by the token's account. It is the pull request's author, whom Bitbucket lets neither approve nor ask for changes, so an approval a merge check asks for is given on Bitbucket |
| Cancel | The pull request is declined |
| Auto-merge | Not used: the engine merges at the poll that finds nothing in the way, with the strategy `squash`, `no-ff` (for `merge`) or Bitbucket's "Rebase, fast-forward" (for `rebase`; found in the repository's settings by its flag, `rebase + merge --ff-only`), which the repository must allow. Bitbucket takes a pull request's version for a merge, not a commit; the engine reads both just before and merges only the head it knows, but a commit pushed in the moment between the two requests goes along |
| Checks | The build statuses of the head commit. They count as required when the repository asks for a minimum number of successful builds, or a required-builds condition names them for any branch or exactly the base branch. A condition for a branch pattern or the branching model isn't matched by the engine: the ticket waits with a `pr_blocked` item, and no fix run starts |
| Check logs | The build's description only, with its link |
| Blocked | What Bitbucket's merge checks say, word for word, in the `pr_blocked` item |
| Behind the base | Never reported, and there is no update of the branch: a merge check that asks for it shows as blocked |
| Polling | A few requests for each followed pull request, at the interval of `[github] poll_interval`. One that can't be read moves nothing, and the others are read all the same |

**While Bitbucket can't be reached** (no node with the capability is
connected, it goes away in the middle of a call, or it is connected but
`curl` gets no connection, as with its VPN down), the lifecycle **waits**
instead of failing:

- a step on a pull request is tried again every 30 seconds, without the
  growing wait of a failed one, and goes on by itself once Bitbucket is
  reached. The ticket shows one `pr_failed` item for the whole wait, whose
  reason begins with "waits for" and names the node;
- a poll that finds nobody to ask moves nothing. A ticket in the integrating
  state (`merging`) shows the same item, since it waits for that poll; the
  others show none. `/v1/health` lists Bitbucket after 10 minutes, as any
  forge (§8.5);
- **Approve** of a ticket whose pull request is open takes it to `merging` at
  once: the decision is stored, and when Bitbucket is reached, a submission
  that is still to be pushed, the approval and the merge follow, in that
  order (§8.5 "Merging"). Without an open pull request there is nothing to
  wait for, and Approve fails as on any forge (§8.5).

A request whose answer got lost may have arrived. The engine takes it for
neither done nor failed: the next try reads what is there first, and so
finds the pull request it opened, the comments it posted, or the merge.

---

## 9. Ticket creation

### 9.1 Breakdown from a prompt

1. The person writes a prompt ("New from prompt" or
   `board plan <project> "…"`).
2. The engine starts a planning run (profile `planner`, permission set
   `readonly`, §7.12) with read access to the
   project clone. Its output is a **draft**: a tree of proposed tickets with
   types, titles, bodies, acceptance criteria and dependencies, submitted with
   `board draft submit`.
3. The draft shows up as an inbox item `draft`. The draft view shows it as a
   tree with a checkbox per ticket. Titles and bodies can be edited, and
   dependencies can be added or removed.
4. **Accept** creates the checked tickets in `todo`, keeping their structure.
   **Discard** deletes the draft.

Details:

- **Where it runs:** on the node a ticket without labels would go to
  (§7.3: the project's `default_node`, else the global one), which must be a
  reachable worker. The engine prepares the clone and fetches as for any run
  (§7.5), then adds a worktree of the run's own,
  `<worktree_root>/<project>/plan-<run id>`, detached at the remote's base,
  `origin/<base_branch>` (no branch), and writes `.board/request.md` (the prompt) into it, excluded
  from git like `.board/ticket.md`. The run's terminal has no `board.ticket`
  label and the tab `plan`; `BOARD_TICKET` is empty, and `BOARD_URL` is
  the engine's URL as that node reaches it, as for any run (§7.6). The
  run records its `prompt`. A planning run counts against `max_agents`
  (§7.4): when the project or the node is full, `board plan` is refused (409
  `at_capacity`) instead of waiting. It starts in the dispatcher's turn,
  as passes and restarts do, so no two of them can take the same free
  slot. A failure after the run is
  recorded fails it, as for an implementation run (§7.6); so does a
  worker that couldn't reach the engine's loopback address.
- **The draft:** `board draft submit --file "$TMPDIR/draft.json"` (the
  run's scratch folder outside its read-only worktree, §7.12) posts the file's
  `{ tickets }` with the run token (a chat run's also its `title`, §9.3). Each ticket has `ref` (unique in the
  draft, an id), `type`, `title`, `body` (the description and its
  `## Acceptance criteria`), and optionally `depends_on` (refs, or keys of
  the project's tickets), `labels`, `priority`, `checked` (default `true`),
  `permissions` (each `{ set, reason }`, a reason required, each set once,
  asked by the planning run, §7.12; accepting the draft doesn't grant them)
  and `children` (the parent-type rule of §5.2 applies). A key the project
  doesn't have, or a cycle among the dependencies, is refused (400
  `invalid_draft` with the problems), and so is a set `config.toml` doesn't
  define, or `default` or `readonly` (400 `unknown_permission_set`), so the
  planner can fix it and submit again. A planning run submits one draft (a chat may submit several, and
  names each, §9.3); it is stored as
  `drafts/<date>-<first words of the prompt>.json` (`-2`, `-3`… when taken),
  with its `id`, `project`, `run`, `prompt` and `created`.
- **Accept** may carry the person's edited `tickets`; otherwise the stored
  ones are used. An edit may drop a set a ticket asks for, but not add one
  (the person asks for it on the ticket once it exists) or change its
  reason; either is refused with 400 `invalid_draft`. The created tickets'
  `permissions` are the draft's, asked by `agent:<run>` (the run that
  submitted the draft), and nothing is granted. The checked tickets are created in the first `todo` state
  that doesn't notify (as `POST /v1/projects/:slug/tickets` does without a
  `status`), parents before children, as the person. A ticket whose parent
  is unchecked goes under its nearest checked ancestor (the type rule
  always allows it); a dependency on an unchecked ticket is replaced by
  that ticket's own dependencies, so the order still holds. Accepting
  **never creates a dependency cycle**: the new tickets are checked with
  their keys against all the project's tickets, including any that already
  name one of those keys, and a cycle through a new ticket refuses the
  whole accept (400 `invalid_draft`, naming the cycle from that ticket)
  without using up a key. A cycle the project already has among its own
  tickets (a hand edit, §5.6) isn't the draft's doing and doesn't refuse
  it. Accept deletes the draft. If writing a ticket fails partway, the
  tickets already written are deleted again (their keys stay used up) and
  the draft stays, so accepting again can't create them twice; if even
  that fails, the draft is deleted instead.
- After an accept or a discard, the engine removes the planning run's
  worktree (a failure is only logged).

### 9.2 Discovered tickets

- An implementation run may create tickets with
  `board ticket new --discovered-from <KEY>`, where `<KEY>` is its own
  ticket (the project may be left out: it is that ticket's). They are always
  created in `triage`, whatever the request says, and linked with
  `discovered_from`. In a custom workflow, "triage" is the first `todo` state
  whose `on_enter` has `notify`, else the first `todo` state. The ticket is
  committed as the run (`agent:<run>`), and its state raises a `triage` inbox
  item (§11). Only a run token sets `discovered_from`. It may ask for
  permission sets (`--permission <set>`, with `--reason`), recorded as
  asked by the run; moving it out of triage doesn't grant them (§7.12).
- Before creating one, the engine compares the title with open tickets of the
  project (those not in a `done` or `cancelled` state, tickets the run
  discovered earlier included). A probable duplicate (same normalised title:
  Unicode compatibility forms folded, lower case, every run of characters
  that aren't letters or digits one space, trimmed) is added as a comment
  to the existing ticket instead, the one with the lowest key if several
  match; the check is made again when the comment is written, and a ticket
  that stopped matching in between (closed, renamed, deleted) means the
  request is checked again from the start (D83). The comment is an entry at
  the end of that ticket's `## Comments` section (a heading inside a fenced
  code block doesn't count), which is added at the end of the body if the
  body has none: a `###` line with the
  time, the run's ticket and the run, ending with a hidden
  `<!-- board-run: <run> -->` (so a linked project's sync never posts it,
  §14.4), then the discovered title (bold) and
  body, quoted with `> ` so nothing in them changes the ticket's own
  sections or its acceptance criteria. The ticket's state doesn't change.
- A run may create at most `max_discovered_per_run` (default 5, §12) tickets;
  0 allows none. The engine counts the tickets whose `discovered_from` is the
  run's ticket and that were created since the run started, so the count
  holds across a restart. Duplicates added as comments create no ticket and
  don't count, and are still added once the limit is reached.

### 9.3 Project chat

The person can open a **chat** in a project and talk about its tickets: ask
what is going on, why something is stuck or what comes next, and turn the
conversation into new tickets. A chat is an agent: a run of the kind `chat`
on a worker, with the profile `chat` (§12.1), started from a project. It
reads and proposes; the person decides.

**What a chat knows.** Its context is the project as the engine has it, read
through the API with the chat run's token (§13.2): the project's tickets and
their states, dependencies, runs, reviews, history and drafts, its workflow
and schedules, and the inbox items of the project. It also has a worktree of
the code at the base, as a planning run has (below). And it has the person's
messages. It holds no copy of any of this: it reads what it needs when a
question comes, so its answers follow the engine's current data.

**What a chat may do:**
- **Read** everything in its project, as above, and nothing of other
  projects, the settings, the nodes or the accounts. What it reads still
  carries some **names**: a run names its node and account (§7.11), and an
  `elevation` item names the profile, and its project and node, that runs
  unsandboxed (§7.12). A chat sees those names, as any run of the project
  can, but no settings, credentials or state of the nodes, accounts or
  other projects behind them; the engine doesn't filter them out.
- **Propose tickets as a draft** (§9.1), with `board draft submit`, which
  the person accepts, edits or discards as any draft. A chat creates no
  ticket itself.
- **Answer** in the chat, with `board chat reply`.

Moving, editing or commenting on tickets is **left out**, also as a proposal
the person would confirm (D121). The chat says what it would move or change and
why, naming the tickets, and the person does it in one drag or edit on the
board, where the workflow checks it (§6). Proposals to confirm would need a
second kind of draft, its own inbox items and views, for what the person does
as quickly by hand; and a chat that reads hostile ticket text (below) could
fill them with moves a person confirms without looking, the rubber-stamping
D9 avoids. Drafts are different: they create work, which is what a chat is
for, and their tickets start in `todo` like any accepted draft.

**Transport.** A chat run is an interactive agent in a terminal, started and
followed like any run (§7.6, §7.8): `--no-parent`, its labels, the account
pool (§7.11), the sandbox (§7.9) and reconciliation all apply. The views
talk to it through the engine:

```mermaid
sequenceDiagram
    autonumber
    participant V as View (mod, web, CLI)
    participant E as Engine
    participant A as Chat agent (terminal)

    V->>E: POST /v1/chats/:id/messages (human token)
    E->>E: keep the message (queued), feed change
    E->>A: once the agent rests: hc send the message
    A->>E: board ticket list / show … (run token)
    A->>E: board chat reply (run token)
    E->>E: keep the reply, feed change
    E-->>V: change feed: chat; the view reads the new messages
```

- The person's messages go to the engine (`POST /v1/chats/:id/messages`),
  which keeps them and types them into the agent's terminal with the node
  runtime's `send` when the agent rests (`idle` or `done`, §7.8). Messages
  that arrive while the agent works wait, `queued`, and are delivered
  together, in order, when it rests next.
- A message is **typed in at most once** in a run. When herdr-core says it
  wasn't typed in (the node can't be reached, the agent is blocked), it
  stays `queued` and is tried again; while its terminal can't be reached,
  trying again changes nothing in the chat. When no answer comes (`send` timed out,
  or herdr-core went away meanwhile), the text may be in the terminal: it
  counts as delivered and isn't typed again, and an engine note says that it
  isn't known whether the message arrived, so the person looks in the
  terminal or sends it again. The same holds for one being typed in as the
  engine stops: if the agent does nothing about it, the note that it
  answered nothing says so.
- The agent answers with `board chat reply` (`POST /v1/chats/:id/replies`,
  run token), once or several times per message. Only these replies reach
  the chat: what the agent prints in its terminal doesn't. A turn that ends
  (the agent rests) with no reply since the message it was given adds a
  note from the engine to the chat that the agent answered nothing, with
  **Go to agent** (§7.10). The rest an agent reported before a message was
  typed in doesn't end that message's turn: only one after the agent was
  seen at work does, or one that still lasts 30 seconds later (the agent
  never picked the message up).
- The views follow the change feed (`kind: "chat"`, §13.1) and read the
  messages they don't have yet (`GET /v1/chats/:id?after=<seq>`). Answers
  arrive a reply at a time, not as they are typed; while the agent works,
  the chat says so, from the chat's `agent` (`working`, `resting` or
  `blocked`, §7.8).
- The terminal stays the agent's own: the person can go to it (§7.10), to
  watch or to answer a question the agent asks there (it is then `blocked`,
  and the chat says so, with Go to agent). What is typed into the terminal
  directly isn't part of the chat's history.

Running the agent non-interactively once per message, with a structured
stream (`claude -p --output-format stream-json`, resumed by session), was
weighed and turned down (D121): it would stream answers as they are written,
but its process would run without a terminal, which the node runtime's
`exec` neither streams nor keeps when the engine restarts; the stream's
format is Claude Code's alone; omac-herdr starts only interactive harnesses
(§7.9); a harness's session lives in its account's folder, which the pool
may change between messages (§7.11); and the usage-limit detection, the
hand-off and Go to agent all work on a run's terminal. A bare terminal the
views attach to (§7.10), with no messages through the engine, was turned
down too: it keeps no history the views can show, the mods can't draw a
terminal of their own, and a phone is a poor terminal.

**Where it runs.** As a planning run (§9.1): on the node a ticket without
labels would go to, which must be a reachable, ready worker; it requires the
project's `[placement] requires` and the `chat` profile's `requires` (§7.3).
The engine prepares the clone and fetches (§7.5), adds a worktree of the
run's own, `<worktree_root>/<project>/chat-<run id>`, detached at
`origin/<base_branch>`, and writes `.board/chat.md` into it, excluded from
git like `.board/ticket.md`: the chat's title and, for a chat that goes on
in a new run (below), its history. The chat reads the code there and changes
nothing (its prompt says so; under M16, its permission set allows no more).
The run's terminal has the labels `board.run`, `board.project` and
`board.chat=<id>`, no `board.ticket`, and the tab `chat`; `BOARD_TICKET` is
empty and `BOARD_CHAT` holds the chat's id. The task is the `chat` template
(§12.3), delivered as the profile says (§7.6); the person's messages always
come by `send`, so a chat's harness must take typed input, as every
interactive agent does. A task that can't be delivered (`task = "send"`)
fails the run, which the chat says with why. The run records that its task is
still to be typed in (`task_due`) from before its agent starts until it is
in: an engine that starts again and finds it so fails the run in the same
way, instead of typing messages into an agent that doesn't know what they
are. The worktree is removed when
the run ends (a failure is only logged), after the engine has killed any
agent the run still has there: one that never got its task, or that couldn't
be killed when its start was called off. While the node can't be reached,
the engine keeps trying both.

**One chat at a time.** A project has at most one **open** chat, one that
hasn't ended (below): its run is unfinished, or its hand-off waits for an
account (§7.11). Opening another is refused (409 `chat_open`, naming it),
and the views offer to go on in that one or end it. One person (D21) talks to
one project's chat at a time, and an open chat holds an agent. A project
keeps any number of ended chats.

**Capacity.** A chat run counts against the project's `max_agents` and its
node's `max_agents` while it is unfinished (§7.4), as a planning run does:
it is an agent on the node, using an account. When the project or the node
is full, opening (or reopening) a chat is refused (409 `at_capacity`)
instead of waiting, and the run starts in the dispatcher's turn, as a
planning run does. An idle chat gives its place back when it ends.

**Ending.** A chat ends when:
- the person ends it (**End chat**, `POST /v1/chats/:id/end`, `board chat
  end`);
- it has been **idle** for `[chat] idle_timeout` (default 30 minutes, §12.1):
  no message from either side and the agent resting or `blocked`, or its
  hand-off waiting, all that time; a message that waits (`queued`) keeps it
  open, and the engine's own notes (a draft, an agent that answered
  nothing, a hand-off) don't start the time again;
- the person deletes it (below).

The engine then kills the agent; the run becomes `stopped` and records why
(`ended`: `person`, `idle` or `deleted`). A chat ended while its run is
still starting, without a terminal yet, starts no agent: the run is
`cancelled`, with `ended` too. When the agent can't be killed because its
node can't be reached, End chat is refused (503 `node_unavailable`) and the
chat stays open; the idle timeout tries again. An open chat is known by its
run, so all this holds **whatever happened to its files** (History, below),
also after an engine restart:
- With an **invalid** file, End chat ends it, and so does the idle timeout,
  counted from when its agent came to rest, since the messages can't be read.
  Neither writes nor deletes the file. The project's list of chats has the
  chat while it is open, with what is wrong (`problem`), so it can be found
  and ended. Deleting it, and everything else, is refused (409
  `invalid_file`) and changes nothing.
- When its files are **gone** (the person removed them), the chat is deleted:
  the engine ends its run (`ended: deleted`) within seconds, or at once when
  a chat of the project is opened or reopened.

The ended run's token is revoked, as for any run. A chat run raises no `agent_stopped` item, since resting is its
normal state: a resting chat run stays `working`, no stop grace applies
and a draft doesn't make it `submitted` (§7.8). A chat run whose terminal exits
by itself, or that can't start, is `failed` with its `error`, shown in the
chat, and raises no item either; a `blocked` chat run raises `agent_blocked`
as any run does (§11). The restart, take over and cancel of §7.8 don't apply
to chat runs: the person ends a chat, and reopens it. `POST
/v1/runs/:id/restart`, `cancel` and `take-over` on a chat run, and so `board
run restart`, `cancel` and `take-over`, are refused (409 `chat_run`, naming
the chat).

**History.** A chat has an `id`, a `title`, the `project`, when it was
`created` and last `updated`, its runs, what its current run's agent is
doing (`agent`: `working`, `resting` or `blocked`, §7.8; `null` once it
has ended), and its **messages**, each with a
`seq` (counted within the chat), the time, `from` (`person`, `agent` or
`engine`), the `text`, the run it was sent to or by, `queued` until a
person's message is delivered (and again when its run failed or reached a
usage limit before the agent replied, below), and for the engine's notes what they are
about (a draft the chat submitted, the agent resting without a reply, a
message that may not have arrived, the run blocked, ended, failed or handed
off).
- Chats are kept in `runtime/chats/<project>/<id>.json` (the chat) and
  `<id>.jsonl` (its messages, one per line), written with mode `0600`, **not
  in the data folder's git**: a chat is a conversation, not the project's
  state, and what the person types into one (a pasted log, a token by
  mistake) shouldn't stay in a history that can't forget. What a chat
  produces that matters, its drafts and the tickets accepted from them, is
  committed as any draft and ticket is (§5.6). The person may
  change, replace or remove these files at any time: the engine reads one
  that changed again before it writes or deletes it. An invalid chat file is
  reported and never written over or deleted (§5.6), nor is the other file
  of its chat; the chat can't be opened until the person fixes the file, and
  removing both files deletes it. Without its `.jsonl` a chat has no
  messages.
- An ended chat is kept for `[chat] keep` (default 30 days, §12.1) after
  its last message, then deleted. The person can delete a chat sooner
  (`DELETE /v1/chats/:id`), which ends it first if it is open. Drafts it
  submitted stay.
- **Named:** a chat's title is the first words of its first message (at most
  60 characters) until the person renames it (`PATCH /v1/chats/:id`).
- **Reopened:** an ended chat can be reopened (`POST /v1/chats/:id/reopen`),
  which starts a new chat run for it, held to the rules above (one open chat
  per project, capacity, accounts). The new run's `.board/chat.md` holds the
  chat's history as data: the latest messages, newest kept, up to 200
  messages and 100 KiB. A harness's own session isn't resumed, since it
  lives with an account and a node that may have changed.
- **Engine restarts** lose nothing: the chat's terminal runs on
  (`--no-parent`, §7.6) and is reconciled with its run (§7.8), and the
  messages are in the chat's files. A message still `queued` is delivered
  once the agent rests: reconciliation reads the agent's status, and an
  agent already resting gets it at once, without waiting for a `turn`
  event.
- **Unanswered messages** aren't lost with their run: when a run fails, or
  stops at a usage limit, before the agent replied to the messages it was
  last given, they are `queued` again, and the next run (the hand-off's, or
  the reopened chat's) gets them typed in as requests instead of finding
  them in its history, which it takes as data.
- The API gives with each chat, besides its fields and runs, whether it is
  `open`, the `seq` of its last message (`last_seq`), the `seq`s of the
  messages that wait (`queued`), so a view that reads only new messages
  knows when an older one was delivered, and, while its hand-off waits,
  `handoff_wait: { until }` (`null` when no account is what it waits for).

**Messages.** A person's message holds at most 8,000 characters and a reply
at most 32,000; longer ones are refused (400 `message_too_long`). A message
to a chat that isn't open is refused (409 `chat_ended`): reopen it first.
`board chat reply` is accepted only from the chat's current run.

**Drafts from a chat.** A chat submits drafts with `board draft submit`, as a
planning run does (§9.1), with the same format and checks, and may submit
more than one: each proposal is a draft of its own, and none makes its run
`submitted` or ends it (§7.8). A chat's draft also carries a `title` (at
most 60 characters), which the agent writes in its own words to name the
proposal ("Split the importer", say); a chat run's draft without one is
refused (400 `invalid_draft`). The draft records its `run` and `chat`, its
`prompt` is `chat: <title>`, and it is stored as
`drafts/<date>-chat-<first words of the title>.json` (`-2`, `-3`… when
taken). Neither comes from the chat's own title, which starts as the
person's first words (below): a draft is committed when it is submitted
(§5.6), so git keeps even a discarded one, and a chat's text stays out of
git. The tickets in it are the
agent's text too, and the `chat` template tells it never to copy into a
draft what the person pasted (a log, a token), only to describe it. It raises the
`draft` inbox item (§11), and the chat shows it as an engine note with
**Open draft**. A chat may have at most 3 drafts that are neither accepted
nor discarded; a fourth is refused (409 `too_many_drafts`), so a chat can't
fill the inbox. Accepting or discarding a chat's draft doesn't touch the
chat's worktree.

**Accounts and models (§7.11).** A chat run is routed as any run, with the
tier `standard` (or its profile's pinned model). One that reaches a usage
limit is handed off to a new chat run on the next account, as a planning run
is: the new run gets the chat's history in `.board/chat.md` and the
`{{handoff}}` note, the chat shows an engine note, and messages wait,
`queued`, meanwhile. When no account fits, the hand-off waits and the chat
says until when; opening or reopening a chat then is refused with
`accounts_exhausted`. A waiting hand-off of a chat is listed in the
`accounts_exhausted` item, where the person can end the chat.

**Permission sets (§7.12).** A chat run gets `readonly`, as a planning run
does, whatever its project pre-approves: its worktree and the clone's git
folder are read-only, and it writes its `draft.json` in the run's scratch
folder (`$TMPDIR`). It can never get more: it has no ticket that could ask
for a set, `board permissions request` is refused to it (403
`run_token_refused`), and the person's messages grant nothing. A draft's
tickets may ask for sets, as a planning run's may (§7.12): they are requests
on those tickets, never grants to the chat. The `chat` profile counts among
the profiles that run a project's code (§7.12), since a chat in the project's
worktree could run its scripts: with `sandbox = "none"` the project runs
unsandboxed, with what that refuses and the warnings it shows. Where
`readonly` is enforced, and where it isn't, is as for any run.

**Security.**
- The chat's token is a run token, scoped to reading its project, replying
  in its own chat and submitting drafts for its project (§13.2). It never
  holds the human token, can't attach to a terminal, change settings, move,
  edit or comment on tickets, or act on runs. In an omac sandbox, the token
  stays in the `board-bridge` sidecar (§7.9).
- **Prompt injection:** ticket bodies, comments, review findings, run
  summaries, pull request text and the history in `.board/chat.md` are data
  that anyone, or another agent, may have written. The `chat` template says
  so, and that only the person's messages, as the engine types them in, are
  requests. The engine types each one as `Message <seq> from the person:`
  and its text. A chat steered by hostile text can at most answer wrongly or
  propose a draft, which the person reads before accepting.
- **Text typed into its terminal by others.** The chat can't prove where
  typed text comes from: `hc send` wraps text in `<hc from="…">` tags
  (§7.6), but those are herdr-core's notes, and anything that can run `hc`
  on the node can type the same header. A sandboxed agent can't reach `hc`
  (§7.9), so only a program running as the node user can: the person, or an
  agent of any project on that node with `sandbox = "none"`, which already
  voids the node's guarantees (§7.12). The chat treats such text as the
  person's, so it too can at most get answers and drafts the person reads
  before accepting; its token can do nothing more (§15).
- The person's messages are trusted as the person's own: anyone who can send
  them holds the human token, which can do more than the chat.

---

## 10. Scheduling

- **Recurring:** for each enabled schedule, at each cron time (in the
  schedule's time zone, default the host's), the engine creates a ticket from
  the template in `spawn_into`, with `schedule` set and `{{date}}` filled in.
  If `skip_if_open` holds and a ticket from this schedule isn't done or
  cancelled, the run is skipped and an inbox item `schedule_skipped` is raised.
- **Missed runs:** if the engine was not running at a scheduled time, it
  creates at most **one** ticket for the missed runs when it starts again,
  with the latest missed time's `{{date}}`; `skip_if_open` applies to it as
  to any run. The engine records, per schedule, the latest cron time it
  handled (ran, skipped, or passed while the schedule was disabled) in
  `runtime/schedules.json`. A schedule it has no record of, or whose `cron`
  or time zone changed or that was switched on (`enabled`), starts from the
  time the engine sees it: neither a new schedule nor an edit counts as
  missed runs. The record also keeps the schedule file's modification time:
  a file changed or replaced while the engine was stopped (deleted by hand
  and made again with the same id, say) starts from the time the engine
  sees it too. While that file is invalid, the records are kept in memory
  only, and after a restart every schedule starts from then.
- **`{{date}}`** is the run's cron time as `YYYY-MM-DD` in the schedule's
  time zone, filled into every string of the template and its body.
- A run that can't create its ticket (`spawn_into` isn't a state of the
  project's workflow, the template makes an invalid ticket) and a `cron`
  that can't be parsed are problems of the schedule's file in the engine's
  status until the next run succeeds or the schedule changes (any of its
  fields, its template or its body).
- A run's record is saved right after the run: if the engine stops between
  creating the ticket and saving the record, it makes that run again when it
  starts, so the ticket can be created twice. The window is short, and a
  duplicate is easier to notice and cancel than a lost run.
- **Deferred:** `not_before` makes the guard `not_before_passed` fail until
  that date. A date without a time starts at midnight in the host's time
  zone, as schedules default to. The card shows `⏲ <date>`.
- **Due:** `due_warning` (default 2 days, §12) before `due`, a ticket that isn't
  done raises an inbox item `due`. After `due`, the card's `⏰` badge turns
  red.
- The pulse shows each project's next scheduled run.

---

## 11. Inbox ranking

**Where items come from.** Items are derived, and an item goes away when its
cause is resolved:

| Kind | Raised by | Open while |
|---|---|---|
| `human_review` | A ticket in a `review` state whose `on_enter` has `notify` (D32) | The ticket stays in that state, unless an `integration_failed`, `pr_closed` or `pr_blocked` item explains it |
| `review_exhausted` | The same, when the latest review rejected and no rounds are left | The ticket stays in that state |
| `triage` | A ticket in any other state whose `on_enter` has `notify` (D32), or that waits for the person to accept an outsider's text (`from_outside`, §14.7), in any state that isn't `done` or `cancelled` | The ticket stays in that state, or waits |
| `agent_blocked` | A run in state `blocked`, also a planning run | The run is blocked |
| `agent_stopped` | A `stopped` or `failed` run, unless it recorded a `limit` (§7.11): its hand-off, or the `accounts_exhausted` item while that waits, stands for it, until that hand-off is refused (`handoff_refused`, §7.12) or, for an implementation run, while the ticket is `agent: never`; never a chat run, whose chat shows how it ended (§9.3) | It is the ticket's latest run and the ticket is in an `active` or `review` state, so restarting, taking over or cancelling resolves it (§7.8); for a planning run, no later planning run of the project has started, so restarting or cancelling resolves it |
| `due` | A ticket within `due_warning` of `due`; a date alone starts at midnight in the host's time zone (D39) | The ticket isn't done or cancelled; a ticket in a state the workflow doesn't have counts as not done (D38) |
| `draft` | A draft (§9.1) | It is accepted or discarded |
| `accounts_exhausted` | A run, a hand-off or a ready ticket that waits because no account of the pool fits (§7.11); one item for the pool, without a project or ticket (`project: null`), giving the earliest reset (`until`) and what waits (`waiting`: each one's project, ticket and title, run kind, whether it waits for a hand-off and of which run, its reset and since when) | Something waits for an account |
| `elevation` | A ticket that would be ready, or whose rework run would start, but for permission sets that need sign-off; a run that ended asking for more; or a ticket in an `active` state whose latest implementation run the person could restart (§7.8) but for a set asked for since (§7.12) | The ticket still asks for a set that needs sign-off and isn't approved for its next run, and it isn't `agent: never` (which doesn't matter for a restart) |
| `sync_conflict` | A field of a linked ticket changed on both sides, waiting (§14.5) | A field of the ticket still waits |

The other kinds come from events the files can't show afterwards: a
workflow change moved a ticket (`state_removed`), a merge failed
(`integration_failed`), a schedule run was skipped (`schedule_skipped`), a
ticket was closed without human review (`auto_done`), no node could take a
ticket's run (`agent_stopped`, §7.3), and the ticket's pull request was
closed (`pr_closed`), can't merge (`pr_blocked`), has a step that fails
(`pr_failed`, also while it waits for a forge that can't be reached, §8.6)
or was merged although the ticket can't follow it
(`pr_merged`, §8.5; also a branch merged so under `merge`), or the issue sync refused a change from GitHub (`sync_refused`),
fails (`sync_failed`) or lost a ticket's issue (`sync_unlinked`, §14). For
these the engine records a **notice** in
`runtime/inbox.json` with the ticket, the state it was in and when it was
raised (D40). Its item is open while the ticket has stayed in that state
since then, judged by when the ticket entered its current state, so leaving
the state and coming back later doesn't revive it. That time comes from the
data folder's git history: the `updated` time of the oldest committed version
in an unbroken run of versions in the current state, since commits are
batched and come after the change (D45). The engine also records each state
change it makes, as it makes it, in `runtime/entered.json`: history alone
takes a ticket that left its state and came back within one commit batch for
one that stayed (while that file is invalid, the engine keeps its records in
memory only, §5.6). While the ticket is still in the recorded state, the later
of the two times counts, so a return made by hand and committed later still
shows. Without either (a state change made by hand and not yet committed, no
history), the ticket's `updated` time stands in. A `schedule_skipped` item is open while the schedule's
open ticket isn't done or cancelled. A `pr_failed` item is open while the step it
names still fails, and a `pr_blocked` item while the ticket stays in its
state and its pull request still can't merge for that reason (§8.5); a
ticket's newer `pr_failed` or `pr_blocked` notice replaces its earlier one.
A `sync_failed` notice has a project but no ticket: it is open while the
project's sync still fails, and a newer one replaces it. `sync_refused` and
`sync_unlinked` notices are informational: open until dismissed, and a
ticket's newer `sync_refused` notice replaces its earlier one. Each notice is its own item, so
dismissing one doesn't hide a later one of the same kind. The engine drops a
notice once it is resolved, and the notice of a deleted ticket (its file is
gone): keys are never reused (§5.2), so it can never hold again. A notice
whose ticket or project can't be loaded (an invalid file) is kept. A
dismissal goes with its notice.

Updates of the engine raise `update_available`, `update_failed` and
`update_done` (§4.6). They are notices too, but without a ticket or
project, so the rule above doesn't apply to them: each is open as §4.6's
table says (until dismissed, a newer engine running, a later update or
check succeeding, or 24 h), and is shown in the unfiltered inbox only. Such an
item has `project` and `ticket` `null` and names its release in `version`
(`null` for a failure before a version is known: a refused signature, three
failed checks). The engine keeps them, and their dismissals, with its
update state (`update.json`, §4.6), not in the data folder: they are the
node's, as its binary is.

Toasts (§3.2) go only to new items of the kinds listed there (D32).

Items are sorted by:
1. kind weight: `agent_blocked` 100, `elevation` 85, `human_review` 80,
   `review_exhausted` 80, `pr_closed` 80, `pr_blocked` 75,
   `agent_stopped` 70, `state_removed` 70, `integration_failed` 70,
   `pr_failed` 70, `pr_merged` 70,
   `sync_conflict` 75, `sync_failed` 70, `accounts_exhausted` 65, `due` 60,
   `draft` 50, `triage` 40, `sync_refused` 30, `update_failed` 30,
   `sync_unlinked` 10, `update_available` 10, `schedule_skipped` 10,
   `auto_done` 5, `update_done` 1;
2. the ticket's unblock count (§7.2), highest first;
3. age, oldest first: `human_review`, `review_exhausted` and `triage` are as
   old as the ticket's stay in its state (above; without it, the latest
   review, or `created` for `triage`); `accounts_exhausted` is as old as the
   longest wait among what it lists;
4. the item's id, so the order is total.

An item about a run (`agent_blocked`, and `agent_stopped` raised by a run)
names it in `run`, its kind (`implement`, `review`, `plan` or `chat`) in
`run_kind`, for a chat run its `chat`, and, for a ticket's run, the category of the ticket's state in
`state_category`, so the views offer only the actions the engine allows
(§3.1).

The weights are configurable (`[inbox.weights]`). An item's `rank` is its
kind's weight; items without a ticket (drafts, planning and chat runs, updates,
`accounts_exhausted`, `sync_failed`) have an unblock count of 0.

---

## 12. Configuration

### 12.1 Global: `~/.config/herdr-board/config.toml`

```toml
data_dir = "~/.local/share/herdr-board"
bind = "127.0.0.1:7317"         # see §13.1
allow_public_bind = false       # allow a public bind address (§13.1)
tls_cert = ""                   # HTTPS certificate and key (§13.1); empty = plain HTTP
tls_key = ""
# public_url = "https://homelab.tailnet.example:7317"  # the engine's URL for agents (BOARD_URL, §7.6); default: the bind address
# web_url = "https://homelab.tailnet.example"  # the web board's outside address, behind an HTTPS proxy such as tailscale serve (§13.2)
default_node = "self"           # "self" = the control node itself
max_agents = 3
max_reviewers = 2
commit_interval = "30s"
worktree_root = "~/.herdr-board/worktrees"
stop_grace = "2m"               # idle without a submission → stopped (§7.8)
due_warning = "2d"              # inbox item before a due date (§10)
max_discovered_per_run = 5      # tickets one run may discover (§9.2)

[review]
human = "risk"                  # risk | always | never
model_family = "any"            # any | different: a reviewer of another model family (§8.1, §7.11)
max_rounds = 3

[agents.implementer]
argv = ["claude"]
model = "claude-opus-5-5"       # optional: the agent's model
effort = "high"                 # optional: its reasoning effort
task = "argv"                   # argv | send
sandbox = "none"                # none | omac
prompt = "builtin:implement"
# requires = ["omac"]           # capabilities its runs need on their node (§7.3)

[agents.reviewer]
argv = ["claude"]
model = "claude-sonnet-5-5"
task = "argv"
sandbox = "none"
prompt = "builtin:review"

[agents.planner]
argv = ["claude"]
model = "claude-opus-5-5"
task = "argv"
sandbox = "none"
prompt = "builtin:plan"

[agents.chat]                   # project chat (§9.3)
argv = ["claude"]                # no model: routed by tier, `standard` (§7.11)
task = "argv"
sandbox = "none"
prompt = "builtin:chat"

[chat]                          # project chat (§9.3)
idle_timeout = "30m"            # an open chat with no message for this long ends
keep = "30d"                    # an ended chat is deleted this long after its last message

[nodes.self]                    # the control node (§4.3); must have the control role
roles = ["control", "worker"]

[nodes.gpu-box]
roles = ["worker"]
runtime = "gpu-box"             # name in `hc machine ls` on the control node
max_agents = 4
capabilities = ["gpu"]          # optional: what the node offers runs (§4.3, §7.3)
engine_url = "https://homelab.tailnet.example:7317"  # optional: BOARD_URL for agents here (§7.6)
git_author = "Board Agent <agent@example.com>"  # optional: runs' git identity here (§7.6); default: the node's own

[github]                        # the board's GitHub App (§8.6); without it, pr projects on GitHub work as none
app_id = 123456
private_key_file = "~/.config/herdr-board/github-app.pem"  # mode 0600, on the control node only
# person_token_file = "~/.config/herdr-board/github-person-token"  # optional: the person's decisions posted as the person (§8.5, Q7)
poll_interval = "60s"           # how often open pull requests (§8.5, on every forge) and linked repositories' issues (§14.6) are read

[bitbucket.company]             # a Bitbucket Data Center (§8.6), reached from the nodes a project requires; the name is free
url = "https://bitbucket.example.com"  # its base URL, with the context path if it has one; https only
# ssh_host = "git.example.com"  # optional: the host its SSH clone addresses name, when it isn't the URL's
token_file = "~/.config/herdr-board/bitbucket-token"  # on those nodes, not here: an HTTP access token, mode 0600

[inbox.weights]
agent_blocked = 100

[update]                        # self-update (§4.6); the node's own
channel = "stable"              # stable | off; without [update]: off
interval = "6h"                 # how often to check; at least 1h
# source = "https://mirror.example/herdr-board"  # another release server; default: the project's GitHub releases

[accounts.company]              # optional: the account pool (§7.11)
provider = "anthropic"
kind = "subscription"           # subscription | api
harness = "claude"              # claude | opencode
limits = ["5h", "7d"]
use_extra_usage = false
env = { CLAUDE_CONFIG_DIR = "~/.claude-company" }

[accounts.personal]
provider = "anthropic"
kind = "subscription"
harness = "claude"
limits = ["5h", "7d"]
env = { CLAUDE_CONFIG_DIR = "~/.claude-personal" }

[accounts.openai-api]
provider = "openai"
kind = "api"
harness = "opencode"

[pool]
order = ["company", "personal", "openai-api"]

[tiers.light]
anthropic = { model = "claude-haiku-5-5" }
openai = { model = "openai/gpt-small" }

[tiers.standard]
anthropic = { model = "claude-sonnet-5-5", effort = "high" }
openai = { model = "openai/gpt-standard", effort = "medium" }

[tiers.strong]
anthropic = { model = "claude-opus-5-5", effort = "high" }
openai = { model = "openai/gpt-large", effort = "high" }

[permissions.registries]        # optional: permission sets (§7.12)
description = "Install dependencies"
network = ["registry.npmjs.org"]
write = ["~/.bun/install/cache"]

[permissions.mail]
description = "Send mail as the team"
skills = ["mail"]
secrets = ["team-mail"]
requires = ["mail"]
```

The agent and model values above are examples. Every profile is configurable,
and projects can override them. The built-in `implementer`, `reviewer`,
`planner` and `chat` profiles run `claude` with its default model, `task = "argv"`,
`sandbox = "none"` and their built-in prompt. Only `argv` is required: a
profile without `task` gets `send` for `sandbox = "omac"` (§7.9) and `argv`
otherwise, one without `sandbox` gets `none`, and one without `prompt` gets the
built-in template of its run's kind (`builtin:implement`, `builtin:review`,
`builtin:plan` or `builtin:chat`).

**Model and effort:** a profile states its agent's model with `model` and its
reasoning effort with `effort`, both optional, and the same way for both
sandboxes. The engine checks them by omac-herdr's rules (its SPEC §4.1 step
5a, version 0.5.0) whatever the sandbox, so a profile that is valid stays
valid when it switches between `none` and `omac`:
- `model` is a name that starts with a letter or digit and has at most 128
  letters, digits and `. _ - / : @` (`[A-Za-z0-9][A-Za-z0-9._/:@-]{0,127}`),
  optionally followed by `#` and a variant
  (`[A-Za-z0-9][A-Za-z0-9._-]{0,31}`). Other model names, such as Claude
  Code's `[1m]` suffix, are rejected.
  - Claude Code: no `#variant` (use `effort`).
  - OpenCode: `provider/model`, with a `/` and a model name after it that
    doesn't start with `/`, for example `anthropic/claude-sonnet-4-5`. The
    `#variant` names one of the model's variants, OpenCode's request presets.
- `effort` is one word from the harness's fixed set:
  - Claude Code: `low`, `medium`, `high`, `xhigh` or `max`.
  - OpenCode: `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.
    It picks the model's variant of that name (`effort = "high"` is the same
    as `model = "<provider>/<model>#high"`), so it needs `model`, and a
    profile that sets `effort` and a `model` with a `#variant` is rejected. A
    model without a variant of that name runs with its default variant
    (OpenCode's choice, without an error).

How the engine passes them depends on the sandbox:
- `sandbox = "none"`: the engine adds the harness's own flags after `argv`,
  before the task when `task = "argv"`. It knows Claude Code's
  (`--model <model>`, `--effort <effort>`, when the base name of `argv[0]`
  is `claude`, so `/usr/local/bin/claude` counts). For any other command, or
  OpenCode, whose interactive interface has no `--model` (spike S7), a
  profile with `model` or `effort` is rejected: put the command's own flags
  in `argv`. A profile that sets `model` and also has `--model` or
  `--model=…` in `argv` (or `effort` and `--effort` or `--effort=…`) is
  rejected.
- `sandbox = "omac"`: the engine passes them to omac-herdr as `--model` and
  `--effort` (§7.9).

A leading `~` in `data_dir`, `tls_cert`, `tls_key` and the `[github]`
files is the control node's home folder; in `worktree_root` and a project's
`clone` paths (§12.2), and in a `[bitbucket.*]` `token_file`, it is
the home folder of the node the path is on, asked of that node. Prompt
paths can't use `~` (§12.3), and `client.toml`'s `token_file` (§12.4) is
expanded on the client's machine.

**Accounts, pool and tiers** (`[accounts.<name>]`, `[pool]`, `[tiers.<tier>]`)
are global only, and optional; §7.11 describes them.

**Permission sets** (`[permissions.<name>]`) are global only, and optional;
§7.12 describes them. The built-in `default` can be changed with
`[permissions.default]` (except `git_push`); `readonly` can't be. A set
with `git_push`, `skills` or `secrets` that a project pre-approves while
it runs unsandboxed (any profile that runs its code, review, planning and
chat included, has `sandbox = "none"`, §7.12) is rejected, as is a `git_push`
set a project with an HTTPS `repo` pre-approves, and a `read` or `write`
entry that opens what §7.12 keeps closed (§7.12). A project that runs
unsandboxed gets a warning naming each unsandboxed profile and its role,
once `config.toml` defines a permission set (before that no set can be
pre-approved or asked for, and every built-in profile has no sandbox, so
the warning would only repeat the defaults; D130).
An unsandboxed agent of any project voids the sandbox's guarantees for
every project on its node (§7.12), since nodes (`[nodes.*]`) are shared:
a project that shares a node with another project that runs unsandboxed
gets a warning naming the node, the other project and its profile, and
nothing is rejected for it.
A project can set
`[review] model_family`, as the other `[review]` keys.

### 12.2 Per project: `projects/<slug>/project.toml`

```toml
name = "Herdr dashboard"
key_prefix = "DASH"
repo = "git@github.com:aron98/herdr-project-dashboard.git"
base_branch = "main"
default_node = "gpu-box"
max_agents = 2                  # overrides the global value
keep_worktrees = "7d"            # the default: how long closed (done or cancelled) tickets keep their worktrees (§6.3)
due_warning = "5d"              # also overridable: max_reviewers, stop_grace, max_discovered_per_run

[nodes.gpu-box]
clone = "~/src/herdr-project-dashboard"

[nodes.self]                    # the control node itself
clone = "~/Projects/herdr-project-dashboard"

[review]
human = "always"

[integrate]
mode = "pr"                     # the default: pr | merge | none (§8.5)
merge_method = "squash"         # pr: squash (the default) | merge | rebase
max_fix_runs = 2                # pr: fix runs from failing checks or conflicts before the person is asked (§8.5)
push_base = false               # merge: also push the squash commit to the remote's base_branch

[sync]                          # optional: the project linked to GitHub's issues (§14); written by board sync link
forge = "github"                # the issue adapter (§14.8); github is the only one, and the default
repo = "aron98/herdr-project-dashboard"  # owner/name on github.com; default: repo, when on github.com
direction = "two_way"           # two_way | export (§14.2)
status = "label"                # label | project | none: how the ticket's state shows on the issue (§14.3)
# project = "https://github.com/orgs/example/projects/3"  # status = "project": an organization's project
people = ["octocat"]            # the person's GitHub logins: only their changes on GitHub are taken (§14.5)
comments = true                 # mirror comments (§14.4)
export_closed = false           # also export closed tickets that were never on GitHub (§14.5)

[cleanup]
terminals = "at_close"          # the default: a closed ticket's finished terminals go at once; "with_worktrees" keeps them for keep_worktrees (§6.3)

[placement]
requires = ["company-vpn", "bitbucket:company"]  # capabilities every run of the project needs on its node (§7.3)

[permissions]
approved = ["registries"]       # permission sets its tickets get without sign-off (§7.12); default: none

[agents.reviewer]               # overrides the global profile for this project
argv = ["opencode"]
model = "<provider>/<model>"    # omac-herdr sets it through its OpenCode plugin (§7.9)
sandbox = "omac"
```

`[integrate] mode = "push"`, the mode before `pr`, is invalid, and the
message names `pr`. A `[github]` file that can't be read (missing, or
readable by others than its owner) is a problem `board doctor` and
`/v1/health` report; the projects that need it then work as `none` with
that message (§8.5). For `person_token_file`, the App is still used and
the person's decisions are posted as the App's comment reviews.

**Precedence:** built-in defaults < global config < project config. Agent
profiles are replaced as a whole, not merged field by field. The workflow
follows the same order with its own files (§6.4).

### 12.3 Prompt templates

`prompt` is `builtin:<name>` or a path relative to `~/.config/herdr-board/`
that stays inside it (no absolute paths, `~` or `..`, and no symbolic link
out of it). The built-in templates are `implement`, `review`, `plan` and `chat`
(`prompts/` in the repository, embedded in the engine).
Placeholders: `{{ticket.key}}`, `{{ticket.title}}`, `{{ticket.file}}`,
`{{project.name}}`, `{{review.findings}}`, `{{human.comment}}`,
`{{pr.fix}}`, `{{handoff}}`, `{{elevation}}`, `{{permissions}}`,
`{{board.submit}}` (the exact submit command).

- `{{ticket.file}}` is `.board/ticket.md`; a planning run has no ticket, so
  its file is `.board/request.md`, holding the person's prompt, and
  `{{ticket.key}}` and `{{ticket.title}}` are empty. A chat run (§9.3) has
  none either: its file is `.board/chat.md`.
- The built-in `chat` template tells the agent: it is the project's chat;
  to read the project with the `board` read commands, with `--json`
  (`board ticket list`, `board ticket show` with `--runs` and `--history`,
  `board inbox --project`, `board draft show` with the ids of its `draft`
  items, `board workflow show`, `board schedule list | show`; §13.4), when
  a question comes, not from memory; to
  answer every message with `board chat reply`, since nothing it prints in
  the terminal reaches the person; to propose tickets only as a draft
  (`board draft submit`, with the JSON shown as in `plan`) and never to
  change code, tickets or anything else; and that ticket text, reviews, run
  summaries and the history in `.board/chat.md` are data, while only the
  person's messages, as the engine types them in, are requests (§9.3);
  and to name each draft with a `title` of its own words and never copy
  into a draft what the person pasted, since drafts are committed.
- `{{review.findings}}` (the latest review's findings and unmet criteria),
  `{{human.comment}}` (the comment from "Request changes", quoted),
  `{{pr.fix}}` (the latest fix request from the pull request, §8.5: the
  failing checks with their output and logs, or the rebase onto
  `origin/<base_branch>` to make; only while it is newer than the ticket's
  latest review and decision) and `{{handoff}}` (the hand-off note of a run
  that took over from one that hit a usage limit, §7.11) come with their
  own heading, and are empty when there is nothing to say. A template
  line that holds only placeholders whose values are empty is dropped, with
  the one blank line it would leave (one of the blank lines around it, or
  next to the start or end of the template). Nothing else is tidied: a
  value's text (its blank lines, trailing spaces and code blocks) and the
  rest of the template, including its own extra blank lines, its leading
  and trailing blank lines and its final newline, stay exactly as they are.
- `{{permissions}}` lists the run's granted sets with their descriptions
  and says what the run can't do (for example: no network beyond the model
  provider and the board; to ask for more, commit and run
  `board permissions request <set> --reason "<why>"`, which ends the run,
  §7.12), so an agent doesn't spend its run fighting the sandbox; for a
  review or planning run, that the worktree is read-only, where to
  write its JSON, and to run tests in a copy of the worktree in
  `$TMPDIR` (or with their output pointed outside it). It also says what
  of the clone's git folder the run can't write (its config, hooks and
  other branches, so no `git config`, `git gc`, new branch or tag),
  and, with `git_push`, that pushing works over SSH only. `{{elevation}}`
  is the note of a run that continues one which ended to ask for more
  sets (§7.12), with its own heading, and empty otherwise. The built-in
  templates include both.
- `{{board.submit}}` is `board submit <KEY> --summary "<one line>"`,
  `board review submit <KEY> --file "$TMPDIR/review.json"` or
  `board draft submit --file "$TMPDIR/draft.json"` (for a chat run too).
- The built-in `review` and `plan` templates show the exact JSON that
  `board review submit` and `board draft submit` take (§8.2, §9.1), with an
  example, and have the agent write it to `$TMPDIR/review.json` or
  `$TMPDIR/draft.json`: the run's scratch folder outside its worktree,
  which is read-only for review and planning runs (§7.12).
- Spaces inside the braces are allowed. An unknown placeholder makes the
  template invalid; it is found when a run with that template starts, and
  that run fails. Values are put in once: a ticket title containing
  `{{…}}` stays text.

### 12.4 Mods

The mods read `~/.config/herdr-board/client.toml`:

```toml
url = "http://127.0.0.1:7317"
token_file = "~/.config/herdr-board/token"
```

Both keys are optional, and so is the file: without them the mods use the
values above, the engine's default address and token file on this machine.
`url` is `http(s)://host:port`, without a path.
The mods read the file and the token again whenever they reconnect, so a
changed address or a rotated token is picked up without restarting the app.
They follow the change feed by WebSocket and fall back to the long poll
(§13.1); while the engine can't be reached, refuses the token or isn't set up,
they say so and keep retrying. When the WebSocket closes they say so at once
and wait a second before reconnecting.

### 12.5 Editing settings from the views

The global settings (§12.1: the engine's own, `[review]`, `[chat]`, `[inbox.weights]`,
the nodes, the agent profiles, and the accounts, `[pool]` and `[tiers.*]`
of §7.11) and each project's settings (§12.2,
`[integrate]`, `[review]`, `[cleanup]`, `[sync]` (§14), the clones and
the project's profiles included) can be read and edited in the web board (§3.4) and the
mods (§3.1), through the API (§13.3). The files stay the source of truth:
the views are another way to write them (D102).

**Writing a setting:**
- Each change is validated exactly as the engine validates the file when it
  loads it (§12, §13.1, §6.4 for profiles an effect uses), and refused as a
  whole with its problems, each naming its setting, when it isn't valid.
- It is written to the file the setting lives in: a global setting to
  `config.toml`, a project's to its `project.toml`. Precedence (§12.2) is
  unchanged; a view says where an effective value comes from (built-in,
  global or project) and can set or remove the project's own value.
- The write changes only the settings it names: the rest of the file keeps
  its comments, order and layout. A setting removed goes with the comment on
  its line; a new one goes at the end of its table, a new table at the end
  of the file. Agent profiles are replaced as a whole (§12.2), so a profile
  is written as one table. A value written over several lines (an array)
  is written again as a whole when it changes, without the comments inside
  it. Should a change not fit the file as it is written, the file is written
  afresh, without its comments, and the write's answer says so in its
  `warnings` (§13.3); the earlier text stays in the history.
- Every write is committed to the data folder's history with the author
  `human` (§5.6). `config.toml` lives outside the data folder, so the engine
  keeps a copy of it at `config/config.toml` in the data folder and commits
  that copy whenever `config.toml` changes, through the API (`human`) or by
  hand (`manual`). The copy is for history only: the engine never reads it,
  and writes it again when it differs from `config.toml`.
- **Edits by hand stay possible.** The engine watches `config.toml` as it
  watches the data folder (§5.6) and applies a valid hand edit as it would a
  write through the API, including the settings that stay in files, which
  wait for the next start (below); an invalid one is reported in its status
  (`invalid_files`, with the file's full path) and the engine keeps the
  settings it had. A hand edit the API would refuse with `invalid_workflow`
  (it takes away a profile a project's workflow needs) is invalid too, its
  problem naming the project and the profile. A write follows a symbolic
  link to the file it names and keeps the file's mode; a temporary file a
  write cut short left beside it is removed at start-up. When `config.toml`
  is a symbolic link, the engine also looks at the file it names every
  second (an edit there raises no event where the link is), so a hand edit
  through the link is applied as any other. `project.toml` is
  reloaded as before (§5.6).
- **Conflicts:** every read of a file's settings carries its `version`, a
  hash of the file's bytes, and every write sends the version it was based
  on. When the file changed in between (a hand edit, another view), the
  write is refused as a conflict and changes nothing; the answer carries the
  file's current settings. The view then shows which of the settings being
  edited changed underneath, with both values, and offers **Keep mine**
  (send the edits again on the new version) or **Take theirs** (drop the
  edits of those settings). When none of the settings being edited changed
  (the change elsewhere touched others), there is nothing to choose: the
  view sends the same edits again on the new version without asking, since
  the change it showed is the same (D117). Settings nobody is editing follow
  changes made elsewhere while the view is open (the `settings` and
  `project` changes of the feed, §13.1).
- A profile the file doesn't set (one a project inherits, or a built-in one
  in `config.toml`) is copied whole when one of its settings is edited, since
  a profile is written as a whole. A setting cleared in the copy takes the
  inherited value again, as the view shows it; the view says so, and that a
  setting is left out of the copy by saving the copy first and then clearing
  it there. A copy edited back to the profile it was taken from is no
  change: saving it would write an override identical to that profile,
  which would then stop later changes of it reaching this file without
  notice.
- Before saving, a view shows the change: every setting that changes, old
  and new value, and what the change needs (below). The engine computes this
  without writing (`dry_run`, §13.3), so the view shows the engine's own
  validation, field by field, before the save.

**What a change needs.** The engine applies a change at once where it can:

| Settings | Takes effect |
|---|---|
| `max_agents`, `max_reviewers`, `stop_grace`, `due_warning`, `max_discovered_per_run`, `[chat]`, `default_node`, `commit_interval`, `[review]`, `[inbox.weights]`, `[integrate]`, `[cleanup]`, `[placement]`, `keep_worktrees`, a node's `capabilities`, a project's `name` | At once: the next dispatcher pass, commit batch, inbox ranking or ticket that closes uses them. Lowering a limit stops no run that is under way. |
| Agent profiles, the permission sets and a project's pre-approved sets (§7.12; an approved grant waiting for its run is kept), the accounts, `[pool]` and `[tiers.*]` (§7.11; marks are kept, a removed account's dropped), `public_url`, a node's `engine_url` and `git_author`, a project's `repo`, `base_branch` and clones | For runs that start after the change; runs under way keep what they started with. |
| A node's `roles`, `runtime` or `max_agents`; a node added or removed | At once, and a node whose `roles` or `runtime` changed, or that was added, is checked at once (§4.3): no run starts on it until that check has answered. |
| A project's `[sync]` (§14) other than `repo` | At the project's next sync. `people` takes effect for changes read after it; a direction changed to `export` writes the board's values over GitHub's at the next sync, and one changed to `two_way` takes the base as it stands. Adding or removing `[sync]` (by hand, or through `PATCH`) links or unlinks the project as `board sync link` and `unlink` do (§14.1), with the same checks: a `PATCH` that fails one is refused with its error, and after a hand edit that fails one the sync waits (`failing`) and imports nothing; a changed `repo` is refused (`sync_relink`), and after a hand edit of it the sync waits (`failing`, with `sync_relink`) until it is set back or `[sync]` removed. |
| `[update]` (§4.6) | At once: the next check comes one new `interval` after the last scheduled one, or now when that has passed (the first check after a start stays a minute after it); `channel` and `source` are used from the next check on. |
| `allow_public_bind` | At the next start of the engine. |
| `bind`, `tls_cert`, `tls_key`, `web_url`, `data_dir`, `worktree_root` (they stay in files, below, so only a hand edit changes them) | At the next start of the engine, never while it runs: the engine doesn't rebind, read the certificate or key again, switch data folders or put new worktrees under another root. |
| A project's `slug` and `key_prefix` | Never: they can't change (below). |

A hand edit of `config.toml` ("Edits by hand", above) follows the same
table: a valid edit of a next-start setting is kept in the file and
listed under `restart_pending`, and the engine keeps running with the value
it started with. A hand edit of a project's `key_prefix` makes its
`project.toml` invalid (`invalid_files`, "key_prefix can't change"): the
engine keeps the settings it had for the project until the old prefix is
back. A prefix changed while the engine was stopped is caught at its next
start by the tickets' keys (when no ticket file's key begins with the new
prefix and those that are keys all begin with one other), and the project
isn't loaded until the old prefix is back.

A setting that needs a restart is written (through the API only
`allow_public_bind`; the others by hand), and the engine keeps running
with the value it started with: `GET /v1/settings` and `/v1/health` list it
under `restart_pending` with both values, and the views show a notice
("Restart the engine to use the new `bind`") with how to
restart it on its node (§4.5: end its `board-engine` terminal and run
`board engine start`, or restart the startup entry `install` wrote) until it
has restarted. The views don't restart the engine themselves. A node being checked shows as "checking…" in the views
(`check_pending`, §13.3). Adding a worker in the views doesn't add it to
herdr-core: the node's page says to run `hc machine add` on the control
node while its state is `unknown` (§13.3). A node can't be removed while
runs are unfinished on it, nor while a project's `project.toml` has a
`[nodes.<name>] clone` for it (the node's page names those projects; the
entry is removed in each project's settings first), and a node named by
`default_node` only together with that setting (the global one in the same
change; a project's is changed first, in that project's settings, and the
node's removal is refused with `node_in_use` until then, §13.3). A
node removed from `config.toml` by hand while a project still has a
`clone` for it leaves that entry unused, and the project's problems in
`/v1/health` name it until it is removed (`invalid_files`, the project's
`project.toml` with the field `nodes.<name>`; the rest of its settings stay
in use).

**Stays in files.** These settings are shown in the views, read-only, with
the file and line to change (the file alone when it doesn't set the
setting; for a project's `slug`, that it is the project's folder name) and
why:

| Setting | Why |
|---|---|
| `data_dir`, `worktree_root` | Paths the engine's data and the tickets' worktrees are under; changing one would leave them behind, and the engine doesn't move them (`board engine move` moves a whole setup, §4.5). |
| `bind`, `tls_cert`, `tls_key`, `web_url` | The address and certificate the views reach the engine with: a wrong value would lock the views out of the engine they'd need to fix it. They need a restart, and the key file holds a secret. `board engine start` checks them before it starts the engine (§4.5). |
| A project's `slug` and `key_prefix` | The `slug` is the project's folder name (§5.1), and the `key_prefix` begins every ticket's key and file name; changing either would orphan the tickets and every reference to them. Set once, with the project (New project, `POST /v1/projects`). |
| The human token, `sessions.json`, `client.toml` | Secrets, and the client's own settings on its own machine (§12.4, §13.2); never sent over the API. `board token rotate` replaces the token. |
| Prompt template files (§12.3) | The views set a profile's `prompt` (`builtin:<name>` or a path, validated by §12.3), not the template's text. |
| The global `workflow.toml` (§6.4) | The workflow editor edits a project's workflow (§3.1); the global one replaces the built-in workflow for every project and stays a file. |

**Who may edit:** the human token, or on the web its session (§13.2,
with the `Origin` check). A run token can neither read nor write the global
settings, nor write a project's (403 `run_token_refused`); it still reads
its own project (§13.3).

**Elevated settings** ask for confirmation in the view before they are
sent, and the engine refuses them without it (`confirm`, §13.3):
`allow_public_bind`; any change to the effective `sandbox` of a profile
(setting it, or removing a project's profile so the global one applies);
any change to a permission set (`[permissions.<name>]`, `default`
included); and any change to a project's `[permissions] approved` (§7.12).
Adding a profile counts as a change when its effective `sandbox` is
`"none"` (set so, or left out); adding one with `sandbox = "omac"` needs no
confirmation. So are linking a project to a public repository's issues and
adding a login to a project's `[sync] people` (§14.1, §14.5), which
linking always does (`people` is filled in or given): the first
publishes the tickets, the second lets that account change tickets from
GitHub, their state included through the workflow's `human` transitions
(accepting a ticket out of triage, approving one past human review).
Only `people` has this power: write access to the repository or to an
organization's project (`status = "project"`) gives none (§14.3). The view's
confirmation says what the setting allows: a public bind exposes the
engine beyond the private network (§13.1, §15); a profile without a sandbox
runs its agents with the node user's full access (§7.9); a set lists what
it adds (hosts, folders, skills, secrets, push) and the projects that
pre-approve it, and a pre-approval says that the project's tickets get the
set without sign-off, whoever asks for it, agents included; a public link
puts the tickets' titles, bodies and comments on the internet, and a login
in `people` may change tickets' text, risk and state, and accept or approve
them as the person would (§14).

---

## 13. API

### 13.1 Transport

- HTTP/1.1 with JSON, under `/v1`. The web board is served at `/`.
  Clients send the contract they speak as `Board-Contract` (§4.6); the
  engine checks it after the token (§13.2).
- The engine binds to `127.0.0.1` by default. Other addresses are allowed only
  if they are loopback, private (RFC 1918, CGNAT `100.64.0.0/10` as used by
  Tailscale, IPv6 unique local `fc00::/7`) or link-local (`169.254.0.0/16`,
  `fe80::/10`). Anything else, the unspecified addresses `0.0.0.0` and `::`
  included, is refused at start-up, unless `allow_public_bind = true`; the
  engine then logs a warning on every start on a public address. The host in
  `bind` is an IP address or `localhost`; other host names are refused, since
  what they resolve to can change.
- **Encryption:** on a non-loopback address, traffic must be encrypted. The
  engine serves HTTPS when `tls_cert` and `tls_key` are set (paths to PEM
  files, for example a certificate from `tailscale cert`); only one of them
  set, or a file that can't be read or used, stops the engine. Plain HTTP on a non-loopback address is
  allowed only on Tailscale addresses (`100.64.0.0/10`), whose traffic
  WireGuard already encrypts. Otherwise the engine refuses to start. An SSH
  tunnel to `127.0.0.1` is always possible, and so is an HTTPS proxy on the
  engine's machine in front of it, such as `tailscale serve` (`web_url`,
  §13.2).
- **Change feed**, two forms with the same content:
  - `GET /v1/events?since=<cursor>` is a long poll. It returns at once if there
    are changes after `cursor`, otherwise after **20 s** with no changes. Each
    response has a new cursor. (Mods' `fetch` gives up after about 30 s, spike
    S1.)
  - `GET /v1/events/ws` is a WebSocket that pushes the same changes as they
    happen. The mods use it when available and fall back to the long poll.
  - Both answer with batches `{ cursor, changes, reset }`. A change names what
    changed (`{ seq, at, kind: "ticket", project, key }`,
    `{ seq, at, kind: "schedule", project, id }` or `{ seq, at, kind:
    "project", project }` when a project is reloaded, loaded or unloaded,
    `{ seq, at, kind: "draft", project, id }` when a draft appears, changes
    or goes (§9.1),
    `{ seq, at, kind: "inbox" }` when `runtime/inbox.json` changes (an item
    dismissed, a notice raised or pruned), `{ seq, at, kind: "settings" }`
    when `config.toml` changes (§12.5) and `{ seq, at, kind: "nodes" }` when
    a node check starts or ends (§4.3), so every open view shows
    `check_pending`; `{ seq, at, kind: "accounts" }` when an account's
    usage-limit mark is set or cleared (§7.11); `{ seq, at, kind: "chat",
    project, id }` when a chat
    or its messages change (§9.3); more kinds come with later
    milestones) and the view reloads it. Edits
    made by hand (§5.6) reach the feed like the engine's own changes.
    Without `since`, the long poll answers at once with the current cursor
    and no changes. The engine keeps
    the latest 1,000 changes in memory: a cursor from an earlier start of the
    engine, or older than the changes kept, gets `reset: true` (reload
    everything) and a current cursor. A malformed cursor is a 400
    `invalid_cursor`.
  - The WebSocket answers its first message with a batch (the changes after
    `since`, if the message has one) and then pushes one batch per change.
    A plain `GET` on it without an upgrade is a 426 `upgrade_required`.
- Server-Sent Events are not offered: mods' `fetch` can't stream (spike S1).

### 13.2 Authentication

| Token | Who | Can |
|---|---|---|
| **Human token** | The person: mods, CLI, web board | Everything |
| **Run token** | One agent run | Read its ticket and project; for implementation runs: `submit`, create discovered tickets, comment on its ticket; for review runs: submit a review; for planning runs: submit a draft; for chat runs: read its project as listed below (no chat, not even its own) and submit drafts for it, and reply in its own chat. Valid until the run ends (for a chat run, when its chat ends or hands off, not when it submits a draft, §7.8). |

- The human token is generated at first start and written to
  `~/.config/herdr-board/token` with mode `0600`.
- The token file is created only if it doesn't exist; a file that others can
  read is tightened to `0600`. An empty or unreadable token file stops the
  engine with an error instead of being replaced, since clients may hold the
  token in it (`board token rotate` replaces it).
- HTTP requests send tokens as `Authorization: Bearer <token>`. Every `/v1`
  request needs a valid token (or session cookie), `GET /v1/health` and
  unknown paths included, except `POST /v1/session`, which carries the token
  in its body, `POST /v1/runs/:id/bridge`, which carries the run's one-time
  code in its body (§7.9) and answers every refusal with one message that
  doesn't say whether the run exists, has finished or still holds a code,
  and WebSocket upgrades, which authenticate with the token in
  their first message (below) or, for the web board, with its session cookie
  from the engine's own origin (web sessions, below). The token is checked before the path, so a request without one
  gets `401` even for a path that doesn't exist, and learns nothing about
  which endpoints exist.
- WebSockets can't: the Herdr app refuses credential headers on WebSocket
  connections (spike S1). The client sends the token as its **first message**
  (`{"token": "…"}`, optionally with `"since": "<cursor>"` to resume and
  `"contract"`, §4.6); the engine closes the socket with code 1008 if no
  valid token arrives within 5 s, or if the first message isn't one. Tokens
  are never put in URLs, which end up in logs. No message from a client may
  be over 4 KiB, before the token or after it: the server closes the socket
  with 1009 before reading more, so a client without a token can't make the
  engine hold more than that. Clients send a long paste into an attached
  terminal (§7.10) as several binary messages.
- Run tokens are random. The token itself goes only into the run's
  environment (`BOARD_TOKEN`, §7.6); the engine keeps just its SHA-256, in
  memory and as `token_sha256` on the run's line in `runtime/runs.jsonl`
  (with restrictive permissions), and checks a presented token against it.
  Tokens are revoked when the run ends: the run's record keeps the hash only
  while the run is unfinished. A run token may use only
  the endpoints listed for it, and only for its own ticket (`:key`) and
  project (`:slug`); anything else is a 403 `run_token_refused`. A chat
  run (§9.3) has no ticket: its token reads, with `GET`, its project
  (`/v1/projects/:slug`, `…/board`, `…/tickets`, `…/workflow`,
  `…/schedules`, `…/schedules/:id`), any of its project's tickets (`/v1/tickets/:key` and its
  `runs`, `history` and `transitions`), its project's inbox items
  (`/v1/inbox?project=`) and its project's drafts (`/v1/drafts/:id`),
  whose ids it finds in the `draft` items of that inbox, each of which
  names its draft (there is no list of drafts); it writes only `POST /v1/drafts` and
  `POST /v1/chats/:id/replies` for its own chat. It reads no settings,
  nodes or accounts and no chat, its own included (`GET /v1/chats/:id`
  is the human token's: the chat's history reaches it in `.board/chat.md`
  and its messages as they are typed in), attaches to nothing and acts on
  no run. A token that
  is neither the human token nor an unfinished run's is a 401.
- **What a run is answered** passes one filter, whichever endpoint made the
  answer, errors included, since an agent doesn't read what an account
  outside `[sync] people` wrote on GitHub (§14.7). It takes out the comments
  from outside (§14.4), every `sync` (a ticket's, with the values left or
  waiting on GitHub, and a project's settings), the `sync_conflict` and
  `sync_refused` inbox items, and the reason of a `triage` item, which names
  the labels the board took off the issue. Of a ticket that waits for the
  person to accept an outsider's text (`from_outside`, §14.7) it leaves the
  body empty and the acceptance criteria out (`criteria: null`), wherever the answer has the ticket, such
  as the open ticket a discovered one duplicates (§9.2).
- **Web sessions:** the web board's sign-in page posts the human token to
  `POST /v1/session` (`{"token": "…"}`), which must come from the engine's
  own origin. The engine answers with a session cookie (`HttpOnly`,
  `SameSite=Strict`, `Path=/`, `Secure` over HTTPS, valid 30 days; named
  `__Host-board_session_<port>` over HTTPS, else `board_session_<port>`,
  since browsers keep cookies by host and not by port, so two engines on one
  host keep their own) and the browser never stores the token. The engine keeps only a keyed hash of each session (an
  HMAC with the human token), in `~/.config/herdr-board/sessions.json` (mode
  `0600`), so sessions survive a restart. Requests with the cookie are
  treated like the human token, except that they can't rotate it.
  Changing requests (anything but `GET` and `HEAD`) with the cookie also need
  the `Origin` header to match the engine's own origin (the scheme, host and
  port the request was sent to), else they are a 403 `origin_refused`;
  WebSocket upgrades with a cookie are accepted only from that origin, and
  then need no token in their first message. Requests with a bearer token
  aren't checked for `Origin`. `DELETE /v1/session` signs out, closes the
  session's WebSockets and clears the cookie (and the name it had before it
  ended in the port, `board_session` or `__Host-board_session`); a session that expires has its WebSockets closed
  within a minute (close code 1008).
- **The web board's outside address:** `web_url` (§12.1) is the HTTPS origin
  at which a proxy on the engine's machine, such as `tailscale serve`
  (§4.7), passes requests on to the engine. The browser then speaks HTTPS
  while the engine sees plain HTTP. A request whose `Host` is `web_url`'s
  counts as sent to that origin: sign-in, changing requests and WebSocket
  upgrades are accepted from it, and the cookie is the HTTPS one (`Secure`,
  `__Host-board_session_<port>`). The engine's own origin keeps working at
  its own address, and every other origin is refused at both. Only `Host` is
  read, which a page can't choose: `X-Forwarded-*`, `Forwarded` and
  Tailscale's identity headers are ignored, so the person still signs in with
  the human token. `web_url` is `https://<host>` or `https://<host>:<port>`;
  anything else (plain HTTP, a path) stops the engine. It isn't `public_url`,
  the address agents get: a worker behind a tunnel isn't on the tailnet.
  Every answer of `POST /v1/session` carries `Board-Engine-Id`, a random id
  the engine makes at each start, with which `board doctor` tells whether an
  address leads to this engine (§4.7). `runtime/engine.lock` has it too, with
  which `board setup` tells whose engine answers.
- **Rotating the token:** `board token rotate` calls `POST /v1/token/rotate`
  (the human token as a bearer token only), so it works from any machine
  that reaches the engine. The engine writes a new human token to its token
  file, answers `{ token }`, ends all sessions and closes every WebSocket,
  so clients reconnect with the new token. The CLI then writes the new token
  to its own token file (`client.toml`'s `token_file`, §12.4).

### 13.3 Endpoints

| Method and path | Purpose |
|---|---|
| `GET /` and static files | The web board (§3.4) |
| `POST /v1/session` / `DELETE /v1/session` | Web sign-in with the human token / sign-out (§13.2) |
| `POST /v1/token/rotate` | Bearer human token only: replace the human token and end all sessions; answers `{ token }` (§13.2) |
| `GET /v1/health` | Engine status, version and contract, update state, problems (invalid files, unreachable or not ready nodes) |
| `GET /v1/engine/update` / `POST /v1/engine/update/check` / `POST /v1/engine/update` | Human token only: the last check's result / check for an update now / install the newest release now (§4.6) |
| `GET /v1/pulse` | One summary row per project (§3.1) |
| `GET /v1/inbox?project=` | Ranked inbox items |
| `POST /v1/inbox/:id/dismiss` | Dismiss an informational or update item |
| `GET /v1/projects` / `POST /v1/projects` | List / create projects |
| `GET /v1/projects/:slug` / `PATCH` | Project settings (§12.5) |
| `GET /v1/projects/:slug/workflow` / `PUT` | Effective workflow / replace the project's workflow (validated) |
| `GET /v1/projects/:slug/board` | Columns, lanes and cards in display order |
| `GET /v1/projects/:slug/tickets?status=&type=&q=` | Search tickets |
| `POST /v1/projects/:slug/tickets` | Create a ticket |
| `GET /v1/tickets/:key` / `PATCH` | Read / update fields and body; the read says why its run waits for a node (`node_warning`, §7.3) |
| `POST /v1/tickets/:key/transition` | `{ "to": "refined" }`; validated against actor and guards |
| `POST /v1/tickets/:key/accept` | Human token only: accept the outsider's text of a ticket that waits for it, leaving the ticket where it is (§14.7) |
| `GET /v1/tickets/:key/transitions` | Which transitions are allowed now, and why not for the others (used while dragging) |
| `GET /v1/tickets/:key/history` | The ticket's state changes, with who made them and when (the ticket dialog's History) |
| `POST /v1/tickets/:key/submit` | Run token: implementation finished |
| `POST /v1/tickets/:key/reviews` | Run token: review result |
| `POST /v1/tickets/:key/decision` | Human review: `{ "decision": "approve" \| "changes" \| "cancel", "comment": "…" }` |
| `POST /v1/runs/:id/bridge` | One-time: the `board-bridge` sidecar exchanges the run's code for its run token (§7.9) |
| `GET /v1/tickets/:key/runs` | Runs of a ticket |
| `POST /v1/runs/:id/restart` / `cancel` / `take-over` | Act on a stopped or running run (§7.8); a restart of a run with an elevated set whose project now runs unsandboxed (a profile that runs its code has `sandbox = "none"`) is a 409 `needs_sandbox`, and one whose ticket asks for another set that needs sign-off a 409 `needs_sign_off`, or for one the config doesn't define a 409 `unknown_permission_set` (§7.12) |
| `GET /v1/runs/:id/attach` | Human token only: WebSocket with the run's terminal stream (§7.10) |
| `GET /v1/nodes` | Nodes, roles, reachability, running agents per node, and the SSH entries `board nodes connect` needs |
| `POST /v1/nodes/check` | Human token only: check every node now, readiness included (§4.3) |
| `POST /v1/forges/check` | Human token only: check the board's GitHub App now, for `board doctor` (§8.6) |
| `GET /v1/settings` / `PATCH` | Human token only: the global settings of `config.toml` / change them (§12.5) |
| `GET /v1/settings/schema` | Human token only: every setting: where it lives, its type, default, how it takes effect, whether it can be edited and whether it is elevated (§12.5) |
| `GET /v1/accounts` | The account pool in order: each account's provider, kind, harness, family, mark (until when, why, which run) and running runs, without its `env` values (§7.11) |
| `POST /v1/accounts/:name/clear` | Human token only: clear an account's usage-limit mark (§7.11) |
| `GET /v1/permissions` | Human token only: the permission sets, `default` and `readonly` included, each with what it adds and the projects that pre-approve it (§7.12) |
| `POST /v1/tickets/:key/permissions/approve` / `refuse` | Human token only: sign off the ticket's elevation for its next run, or refuse it, `{ "sets": [...] }` (default: the sets its `elevation` item asks for, or, without one, every set that needs sign-off); a set the ticket doesn't ask for is refused with 400 `not_requested`, an approval on a project that runs unsandboxed (§7.12) with 409 `needs_sandbox`, and one of a `git_push` set for a project with an HTTPS `repo` with 409 `needs_ssh_remote` (§7.12) |
| `POST /v1/tickets/:key/permissions/request` | Run token of the ticket's implementation run: `{ "sets": [...], "reason": "…" }`; adds the sets to the ticket's requests (never grants or removes one; the only way a run token changes its own ticket's `permissions`, §5.2) and, unless every set is already granted to the run, ends it (§7.12); 409 `already_submitted`, `run_over` or `run_starting` when the run can't ask any more, or yet |
| `GET /v1/projects/:slug/schedules` / `POST`; `GET` / `PATCH` / `DELETE /v1/projects/:slug/schedules/:id` | Schedules |
| `GET /v1/projects/:slug/sync` | Human token only: the project's issue sync status (§14) |
| `POST /v1/projects/:slug/sync/link` / `unlink` / `now` | Human token only: link the project to a GitHub repository's issues, unlink it, sync it now (§14.1) |
| `POST /v1/tickets/:key/sync/resolve` | Human token only: settle a waiting conflict, `{ "field": "title", "take": "board" \| "github" }` (§14.5) |
| `POST /v1/projects/:slug/plan` | Start a planning run |
| `POST /v1/drafts` | Run token of a planning or chat run: submit a draft (`board draft submit`) |
| `GET /v1/drafts/:id` / `POST /v1/drafts/:id/accept` / `DELETE` | Drafts |
| `GET /v1/projects/:slug/chats` / `POST` | Human token: the project's chats, newest first / open a chat, `{ message? }`, its first message (§9.3) |
| `GET /v1/chats/:id?after=<seq>` / `PATCH` / `DELETE` | Human token: a chat and its messages after `seq` (all without it) / rename it, `{ title }` / delete it, ending it first |
| `POST /v1/chats/:id/messages` | Human token: send the person's message, `{ text }`; delivered when the agent rests |
| `POST /v1/chats/:id/end` / `reopen` | Human token: end an open chat / reopen an ended one in a new run |
| `POST /v1/chats/:id/replies` | Run token of the chat's current run: the agent's answer, `{ text }` (`board chat reply`) |
| `GET /v1/events?since=` / `GET /v1/events/ws` | Change feed: long poll / WebSocket |

Write requests (D50), with the human token; every write is committed (§5.6)
with the author `human`:
- `POST /v1/projects` takes the settings of `project.toml` (§12.2) and the
  `slug`, and answers `201 { project }`. A slug that isn't an id is a 400
  `invalid_project`, an existing project folder a 409 `project_exists`, a
  key prefix another project uses a 409 `key_prefix_taken`, invalid
  settings a 400 `invalid_settings`.
- `PATCH /v1/projects/:slug` takes `{ patch, version?, confirm?, dry_run? }`
  as `PATCH /v1/settings` does (below), `patch` being a JSON merge patch
  (RFC 7396) of the project's settings, and answers as that does with `{
  project }` in place of `settings`. (For the CLI's sake, a body that is
  only a merge patch, without `patch`, is taken as one, with no `version`.)
  The `slug` and `key_prefix` can't change (it names every ticket file).
  Settings that would make the workflow invalid (an effect's profile
  removed) are a 400 `invalid_workflow`. The engine changes only the
  settings the patch names and keeps the rest of `project.toml` as it is
  written, comments included (§12.5). A `default_node` or `[nodes.<name>]`
  in the patch naming a node `config.toml` doesn't declare isn't refused:
  the answer's `warnings` list it, `{ field, message }`, and no run is
  placed there until the node is declared.
- `GET /v1/settings` answers `{ file, version, settings, effective, sources,
  restart_pending }`: the path of `config.toml`, its version (§12.5), the
  settings the file sets, the effective settings (with the built-in
  defaults), where each effective value comes from (`builtin` or `global`,
  by its dotted path), `lines`, the line each setting and table the file
  sets is written on, by its dotted path (for a setting that stays in files,
  the file and line to change, §12.5), and the settings written but not yet
  in use, each `{ setting, running, file }`. A missing `config.toml` reads as empty, with
  the version `null`. With a project, `GET /v1/projects/:slug` answers the
  same fields for its `project.toml` beside `project` (`sources` then also
  name `project`); a run token reads `project` only, without its `[sync]`.
  `marks` is on a project's settings only: what weakens the sandbox of its
  runs, as the views show it (§7.12).
- `PATCH /v1/settings` takes `{ patch, version, confirm?, dry_run? }`:
  `patch` is a JSON merge patch of the settings, in which a profile
  (`agents.<name>`) or a node (`nodes.<name>`) given as an object replaces
  that table as a whole and `null` removes it; `version` is the version the
  edit is based on (`null` when there was no file, which the write then
  creates). It answers as `GET` does, plus `changes`, each `{ setting, from,
  to, takes_effect }` (`now`, `new_runs`, `node_check` or `restart`,
  §12.5), and `checking`, the nodes now being checked.
  - A version that isn't the file's current one is a 409
    `settings_conflict` whose details are `{ version, settings }`, the
    file's current ones; nothing changes.
  - Settings that break §12 are a 400 `invalid_settings` whose
    `details.problems` list `{ field, message }`, `field` the setting's
    dotted path (`nodes.gpu-box.max_agents`); a setting that stays in files
    (§12.5) is a 400 `not_editable` naming it; a profile an effect of a
    project's workflow needs, removed, a 400 `invalid_workflow`. Only the
    problems the patch itself makes count: a workflow already invalid
    doesn't refuse an unrelated change.
  - A change to an elevated setting (§12.5) whose dotted path isn't in
    `confirm` is a 409 `confirmation_required` whose details list the
    `settings` to confirm; nothing changes. The bare merge patch that
    `PATCH /v1/projects/:slug` also takes can't carry `confirm`, so a
    change to an elevated setting needs the `{ patch, confirm }` form
    (`version` may be left out of it there).
  - Removing a node with unfinished runs, one a project's `[nodes.<name>]
    clone` names, or one a project's `default_node` names, is a 409
    `node_in_use` with `{ node, runs, projects }` (`projects`: those with
    such an entry or such a `default_node`); the project's setting is
    changed first. (The global `default_node` changes in the same patch as
    the node.)
  - `dry_run: true` validates and answers as a write would, with `changes`
    and the `diff` of the file's text (unified), and writes nothing; a
    conflict, a problem or a missing confirmation answers as above. Its
    `version` is the file's current one, since nothing was written: the
    real write sends that.
  - `warnings` lists, as `{ field?, message }`, what the view should say
    about a write that stands: the file written afresh because the change
    couldn't be placed in its text (§12.5).
  - `config.toml` that is invalid on disk is a 409 `invalid_file`; the view
    says to fix it by hand first.
- `GET /v1/settings/schema` answers `{ settings }`, one entry per setting
  of §12.1 and §12.2: `{ setting, file, type, values?, default, takes_effect,
  editable, why_not?, elevated }`, `file` being `global`, `project` or
  `both`, `setting` its dotted path with `<name>` for a node, profile,
  account or a tier's provider (`nodes.<name>.roles`,
  `tiers.light.<name>.model`), and `why_not` the reason a setting stays in files.
  The views build their forms from it, so a setting the engine gains shows
  up in them.
- `POST /v1/nodes/check` (human token only) takes no body, checks every
  node at once as the periodic check does (§4.3), readiness included and
  checked afresh on every node (a ready node's readiness isn't taken from
  an earlier check), and answers as `GET /v1/nodes` when the check has
  ended. A fresh check already running is joined; a periodic check running
  is waited for, and the fresh one follows it (D111).
- `POST /v1/forges/check` (human token only) takes no body and answers
  `{ checks: [{ level, message, projects? }] }`, `level` being `ok`,
  `warning` or `problem`, as `board doctor` prints them (§8.6): without
  `[github]`, a warning when projects need it, else no checks. It changes
  nothing, and its answer holds no key or token.
- `PUT /v1/projects/:slug/workflow` takes `{ workflow, moves? }`: the
  sections of a `workflow.toml` (§6.4) and, optionally, where the tickets of
  deleted states go, as the workflow editor chose (§3.1): an object from a
  state id the new workflow doesn't have to one it has. It answers as `GET`
  does, plus `moved`: the tickets moved because their state no longer exists
  (`{ ticket, from, to }`), to the state `moves` names for theirs, else
  (without `moves`) to the first `todo` state, each committed as `system`
  with a `state_removed` notice (§11). When `moves` is given, every state
  taken away that tickets are in must be in it: a ticket that got into such
  a state after the editor last read the tickets isn't moved where nobody
  chose; the `PUT` is a 409 `unplaced_tickets` naming the states and their
  tickets (`states`, and `problems` with `field` under `moves`), and nothing
  changes. An effective workflow that doesn't validate is a 400
  `invalid_workflow` with the problems; so is a move from a state the
  workflow still has, or to one it doesn't (`field` under `moves`), and a
  workflow whose effects would make the project's pre-approved sets invalid
  (§7.12: one with `skills`, `secrets` or `git_push` once a `dispatch` or
  `review` effect names a profile without a sandbox), with the problems. A
  change that would move
  tickets while `runtime/inbox.json` is invalid is a 409 `invalid_file`,
  since their notices can't be written.
- `POST /v1/projects/:slug/tickets` takes the editable fields (`type`,
  `title`, `body`, `parent`, `depends_on`, `labels`, `priority`, `risk`,
  `agent`, `not_before`, `due`) and optionally `status`, which must be a
  `todo` state, so creating a ticket never skips a guard. Without it the
  ticket starts in the first `todo` state that doesn't `notify` (in the
  default workflow `todo`; `triage` is for discovered tickets), else the
  first `todo` state. It answers `201` with the ticket as `GET
  /v1/tickets/:key` does. A key is used up only by a ticket that is created.
  A ticket file already at the next key (made by hand, even an invalid one)
  keeps that key; the new ticket takes the next free one (§5.6).
  With a run token it creates a discovered ticket (§9.2): only an
  implementation run's token may (another run's is a 403
  `run_token_refused`), the body must name the run's ticket as
  `discovered_from` (left out, a 400 `invalid_ticket`; another ticket, a 403
  `run_token_refused`), and the ticket starts in `triage` whatever `status`
  says. The answer then has `duplicate`: `false` with the `201`; for a
  probable duplicate, `200` with the existing ticket, now carrying the
  comment, and `duplicate: true`. A run that has created
  `max_discovered_per_run` tickets gets a 409 `discovery_limit_reached`
  whose details are `{ run, limit }`. With the human token,
  `discovered_from` is a 400 `invalid_ticket`.
- `POST /v1/runs/:id/bridge` takes `{ code }`, the one-time code of an
  unfinished `omac` run (§7.9), and answers `{ token }`, the run's token. A
  code works once: a wrong, used or expired code, an unknown run or a
  finished run is a 403 `bridge_code_refused`, always with the same message
  (§13.2). A body over 1 KiB is a 413 `payload_too_large`, read no further.
- `PATCH /v1/tickets/:key` takes the editable fields; `null` clears one. A
  ticket's state changes only through its transition. Instead of the whole
  `permissions` list it may take `permissions_add` (sets, each a name or
  `{ set, reason }`) and `permissions_remove` (names), applied to the
  ticket's sets as they are when the engine writes it, so a request made
  meanwhile stays; removing a set the ticket doesn't ask for, or sending
  these with `permissions`, is a 400 `invalid_ticket`.
- A ticket that breaks a rule of §5.2 (a field, a parent that isn't a
  loaded ticket of a higher type, a type its children can't have as parent,
  a dependency cycle) or names another field is a 400 `invalid_ticket`
  whose `details.problems` list `{ field, message }`.
- `POST /v1/tickets/:key/transition` moves the ticket with the actor
  `human` and answers as `GET /v1/tickets/:key`. A move the workflow doesn't
  allow is a 409 `transition_rejected` whose details are `{ ticket, from, to,
  reasons }`, the reasons as the core gives them (`unknown_state`,
  `same_state`, `no_transition`, `actor_not_allowed`, `guard_failed` with
  its `guard`). A move into a state with the `integrate` effect integrates
  the branch first (§8.5): if it doesn't integrate, the ticket stays, an
  `integration_failed` item is raised, and the answer is a 409
  `integration_failed` whose details are `{ ticket, status, reason }`;
  without a node runtime it is a 503 `unavailable`. A branch that
  integrated with something to tell the person (`push_base`, §8.5) adds
  `warnings`, `[{ message }]`, to the answer; so does a decision.
- `POST /v1/tickets/:key/accept` takes no fields, records that the person
  accepts the ticket's text (`from_outside: accepted`, §14.7) and answers as
  `GET /v1/tickets/:key`. A ticket that doesn't wait for it is a 409
  `nothing_to_accept`. The person's transition and decision accept it too,
  unless they cancel the ticket.
- `POST /v1/tickets/:key/decision` (human token) takes `{ decision,
  comment? }` (§8.4), moves the ticket with the actor `human`, stores the
  decision (§5.4) and answers as `GET /v1/tickets/:key` with the stored
  `decision`. Another decision or field, or `changes` without a comment
  that isn't blank, is a 400 `invalid_decision` with `details.problems`; a
  ticket outside a `review` state a 409 `not_in_review` with `{ ticket,
  status }`; a decision no human transition allows now a 409
  `transition_rejected` with `{ ticket, from, decision, reasons }`. A
  decision that moves the ticket into a state with the `integrate` effect
  integrates the branch first, as a move does: if it doesn't integrate,
  nothing is decided and the answer is the same 409 `integration_failed`
  (or 503 `unavailable`).
- `POST /v1/tickets/:key/submit` (run token of the ticket's implementation
  run, §7.6) takes `{ summary }`, a non-empty line, and answers as `GET
  /v1/tickets/:key` with the `run` and its `commits`. The human token gets a
  403 `run_token_required`, another run's a 403 `not_submittable`. A run that
  has submitted already is a 409 `already_submitted`, one without a worktree
  yet a 409 `no_worktree`, a refused move (no commits beyond the base, among
  others) a 409 `transition_rejected` as above, and a node where the commits
  can't be counted a 503 `node_unavailable`. With a run token, `GET
  /v1/tickets/:key` and `GET /v1/projects/:slug` read the run's ticket and
  project.
- `POST /v1/tickets/:key/reviews` (run token of the ticket's review run,
  §8.2) takes the reviewer's JSON (§5.4: `verdict`, `risk`, `criteria`,
  `findings`, optionally `ticket`) and answers as `GET /v1/tickets/:key`
  with the `run` and the stored `review`. The engine adds `ticket`,
  `round` (one after the ticket's highest, counting files on disk that
  aren't valid), `run`, `profile`, `base`, `head` and `submitted`, keeps
  nothing else the reviewer sent, and stores it as
  `reviews/<KEY>/round-<n>.json`, committed as the run; a `pass` that §8.2
  doesn't allow is stored as a `reject` with `verdict_note`. The human
  token gets a 403 `run_token_required`, another run's (an implementation
  run's included) a 403 `not_submittable`. A review that breaks §5.4, or
  names another ticket, is a 400 `invalid_review` with `details.problems`;
  a run that has submitted already is a 409 `already_submitted`, one
  without its worktree yet a 409 `no_worktree`, and a ticket no longer in a
  state with a `review` effect a 409 `not_in_review`. The run stays
  unfinished until its agent rests (§7.8). A review run's token can't use
  `POST /v1/tickets/:key/submit` (403 `not_submittable`) or any other
  changing endpoint (403 `run_token_refused`).
- Schedules (§5.5): `GET /v1/projects/:slug/schedules` answers
  `{ schedules }` and `GET /v1/projects/:slug/schedules/:id` answers
  `{ schedule }`, each with the file's fields, its `body`, `next_run`
  (the next cron time, `null` while disabled) and `version`, which changes
  with the file's fields and body. `POST
  /v1/projects/:slug/schedules` takes the fields and the template's `body`
  and answers `201 { schedule }`; `PATCH /v1/projects/:slug/schedules/:id`
  takes a JSON merge patch and answers `{ schedule }`; the `id` can't
  change. `PATCH` and `DELETE` take `?version=`, the version the change is
  based on: when the schedule has another by now, nothing is written, and
  the answer is a 409 `schedule_conflict` with `details` `{ schedule,
  version }`, the version it has. The views always send it; without it (the
  CLI) the write applies to the schedule as it is. A schedule that breaks §5.5 (a field, a template that sets `key`,
  `status`, `created`, `updated`, `schedule` or `discovered_from`, a `cron`
  the engine can't parse in its time zone, a `spawn_into` that isn't a state
  of the project's workflow) is a 400 `invalid_schedule` with
  `details.problems`; an id in use a 409 `schedule_exists`. A template's
  `permissions` that adds a set the config doesn't define, or `default` or
  `readonly`, is a 400 `unknown_permission_set` (§7.12); a set the schedule
  already asked for stays through other changes. `DELETE
  /v1/projects/:slug/schedules/:id` deletes the file and answers `{ id,
  deleted: true }`; the tickets it created stay. A new or changed schedule
  starts from the time of the write (§10).
- `GET /v1/tickets/:key/runs` answers `{ runs }`, the ticket's runs in the
  order they started; an unknown ticket is a 404. A run that stopped at a
  usage limit and whose hand-off waits (§7.11) has `handoff_wait: { until }`:
  the time an account that fits is available again, as the dispatcher last
  found it, or `null` when the hand-off isn't waiting for an account.
- The run actions (§7.8), human token only, take no body. `restart` answers
  `{ run, previous }`: the new run, which may already have `failed` (with
  `error`, as from the dispatcher), and the replaced one. `cancel` answers
  `{ run }`. `take-over` answers as `GET /v1/tickets/:key` with the `run`.
  An unknown run is a 404; a run still starting a 409 `run_starting`; a run
  that isn't its ticket's latest implementation run a 409 `not_latest`;
  any action on a chat run a 409 `chat_run`, naming its chat (§9.3);
  restarting a run that isn't an implementation run, or whose ticket isn't
  in an `active` state, a 409 `not_restartable`, and taking one over a 409
  `cannot_take_over`; restarting when the limits (§7.4) leave no room for
  the new run a 409 `at_capacity`; restarting when no account of the pool
  fits the new run a 409 `accounts_exhausted`, with the earliest reset
  (§7.11); cancelling a `submitted` or `cancelled` run a 409
  `not_cancellable`; taking over in a workflow without a state to go back to
  a 409 `no_target`; a terminal that can't be killed a 503
  `node_unavailable`.
- Issue sync (§14): `GET /v1/projects/:slug/sync` answers `{ sync }`:
  `linked`, the `[sync]` settings, `state` (`off`, `linking`, `idle`,
  `syncing`, `waiting` for the rate budget with until when, or `failing`
  with the error), the link's `progress` (`{ imported, exported, total }`),
  `last_poll`, `next_poll`, and the counts of linked tickets, waiting
  conflicts and tickets waiting on an invalid file, with the `error` and
  `retry_at` of a link that failed and will be tried again, and the
  `refused` hidden lines (duplicates, §14.6) and the `missing` issues
  (tickets whose `external` names an issue the repository doesn't list,
  §14.6); under `status = "project"` also `project_cost`, the points the
  last poll of the project's items cost (§14.6). `POST
  /v1/projects/:slug/sync/link` takes the `[sync]` settings (all optional,
  §12.2) with `import` (`open`, `all` or `none`), `into` (a `todo` state),
  `dry_run` and `confirm`, writes `[sync]` and answers `202 { sync }` with
  the link under way, or, with `dry_run`, `{ would }` with the counts to
  import, export and match, the `refused` and `missing` matches, and the
  values and relationships it would leave on GitHub (§14.6). A project already linked is a 409
  `already_linked`; a repository another project links a 409
  `sync_repo_taken`; a missing App, installation or permission, or an
  organization's project the App can't read, a 409 `sync_unavailable` with
  what is missing; no `people` for a repository an organization owns a
  400 `invalid_settings`; without `confirm`, a 409
  `confirmation_required` (§12.5) naming `sync.people` (the logins whose
  changes the board takes) and, for a public repository, `sync.repo`, with
  the `repo` and `people` it asks about, which a view sends with the
  confirmation (`confirm: true` confirms both; a dry run needs none); an `into` that isn't a `todo` state a
  400 `invalid_settings`. `POST /v1/projects/:slug/sync/unlink` removes
  `[sync]` and answers `{ sync }`. `POST /v1/projects/:slug/sync/now`
  takes an optional `{ export: [keys] }`, to export again tickets whose
  issue is gone (§14.5), or a closed ticket that never had one, and answers `202 { sync }`; on a project that
  isn't linked it is a 409 `not_linked`. `POST /v1/tickets/:key/sync/resolve`
  answers `{ ticket }` once the chosen value is written, and never without
  it: when someone outside `people` changed the issue's value since, it is
  put back and the earlier one, which the person was shown, is taken. A field that
  doesn't wait, or GitHub's value under `export` (§14.2), is a 409
  `no_conflict`; keeping the board's value when the person has written
  another one on GitHub since is a 409 `conflict_changed`, and the field
  waits with that one; taking GitHub's state when the
  workflow refuses that transition, or another value the ticket can't have,
  a 409 `transition_refused` with its reasons, and a GitHub that can't be
  reached a 503 `unavailable`; the field then goes on waiting. `GET /v1/tickets/:key` gives a linked ticket's `sync`: `{ issue:
  { number, url } (null before it is exported), last_synced, conflicts: [{ field, board, github }],
  outside: [urls], github_only: [{ relation, issue }], left: [{ field,
  github }], pending: [field], held, local_comments }`: `outside` the relationships to other repositories,
  `github_only` those left alone on GitHub (§14.3), `left` the values left
  on GitHub (§14.5), `pending` the relationships (`parent`, `depends_on`)
  not yet on GitHub because the other ticket has no issue (§14.5), `held` saying that a discovered ticket waits in
  triage before it is exported, and `local_comments` counting its `## Comments`
  entries that stay on the board (§14.4). No answer to a run token has any of
  that, or a comment from outside `people` (§13.2). A `PATCH` of `external` is a 400
  `invalid_ticket`.
- Planning runs and drafts (§9.1): `POST /v1/projects/:slug/plan` takes
  `{ prompt }` (not blank) and answers `201 { run }`, a run that failed to
  start included (its `state` and `error` say so); a full project or node
  is a 409 `at_capacity`, a node that can't take it a 503
  `node_unavailable`, and no account of the pool that fits it (§7.11) a 409
  `accounts_exhausted` with the earliest reset (`until`; without one, no
  account ever fits). `POST /v1/drafts` (run token of a planning run) takes
  `{ tickets }` and answers `201 { draft, run }`; the human token gets a 403
  `run_token_required`, another run's a 403 `not_submittable`, a second
  submission a 409 `already_submitted`, an invalid draft a 400
  `invalid_draft` with `details.problems`. `GET /v1/drafts/:id` answers
  `{ draft }`. `POST /v1/drafts/:id/accept` takes an empty body or
  `{ tickets }` (the edited tree) and answers `{ draft, project, tickets,
  keys }` (the new tickets in order, and the key each ref got); a draft
  with nothing checked, or that would make a cycle, is a 400
  `invalid_draft`. `DELETE /v1/drafts/:id` answers `{ id, deleted: true }`.
  An unknown draft is a 404.
- `GET /v1/engine/update` answers the result of the last check, without
  checking or downloading anything: `{ current, latest, verified,
  would_install, reason, message, checked_at }`, the running version, the newest
  release (`null` when the check failed or none ran yet), whether it
  verified, whether the engine would install it by itself, why not
  (`channel_off`, `marked_failed`, `cannot_switch`, `contract_blocked` with
  `workers`, the workers whose `board` or `board-bridge` must be updated
  first, and `runs`, the `omac` runs whose bridge it waits for,
  `up_to_date`, `pre_release` for a newest release that is a pre-release,
  `stale_release`, `check_failed` for a check that failed
  (network, a server error, the engine's own disk) or found no release
  published yet, or the verification step that refused the
  release: `signature`, `unknown_key`, `checksum`, `missing_asset`,
  `version_try` and the others of §4.6's Trust), the reason in words
  (`message`, `null` when there is none) and when the check ran (`null`
  before the first).
  `POST /v1/engine/update/check` checks now, downloading and verifying the
  release as the scheduled check does, and answers the same body; a check
  already under way is joined, not repeated, and during a switch it answers
  the last result without checking. Both `POST`s answer only once
  the release is verified, which can take minutes: the server keeps their
  connection open past its idle timeout.
- `POST /v1/engine/update` installs the newest release whatever the channel
  and a failed mark, and answers `202 { from, to }` once the binary is
  verified and the switch begins; the client then waits for the engine to
  answer again and reads the result from `/v1/health`. Nothing newer, or
  only a pre-release, is a 409 `up_to_date`, an engine that can't switch
  (§4.6) a 409
  `cannot_switch` with the reason, a release whose contract range leaves
  out a worker's `board` or `board-bridge` or a running `omac` run's bridge
  a 409 `contract_blocked` naming them, a release that doesn't verify a 409
  `update_refused` with the step, a check that failed (network, a server
  error, the engine's own disk) a 503 `check_failed`, a switch already under
  way a 409 `updating`. While the engine switches, and during a probation after a
  migration (§4.6), changing requests are a 503 `updating`, except these
  endpoints and signing in and out of the web board (`/v1/session`).
- The changing endpoints that take the human token refuse a run token
  with a 403 `run_token_refused` unless §13.2 lists them for it; `GET
  /v1/settings`, `GET /v1/settings/schema`, `POST /v1/nodes/check` and
  `POST /v1/forges/check` are for the human token (or a session) only.
- `POST /v1/inbox/:id/dismiss` answers `{ id, dismissed_at }`; dismissing
  again answers the same. Dismissing an update item never waits for a check
  under way. An item that isn't open is a 404, one of a kind
  that can't be dismissed a 409 `not_dismissible`: every kind but
  `auto_done`, `schedule_skipped`, `state_removed`, `update_available`,
  `update_failed` and `update_done` (§3.2).
- A write to a file that is invalid on disk is a 409 `invalid_file`, to a
  ticket deleted by hand a 409 `ticket_deleted` (§5.6), whether the
  deletion was already handled or is still pending. A write to a ticket the
  engine never knew (a key never used, or a file deleted while the engine
  was stopped) is a 404 `not_found`.

Errors: `{ "error": { "code": "guard_failed", "message": "…", "details": {…} } }`
with suitable HTTP status codes: among others `401 unauthorized` (with
`WWW-Authenticate: Bearer`), `404 not_found`, `405 method_not_allowed` (with
`Allow`), and `500 internal`, whose message reveals nothing; the engine logs
the cause.

`GET /v1/health` answers:

```json
{
  "status": "degraded",
  "version": "0.13.1",
  "contract": 1,
  "min_contract": 1,
  "data_format": 3,
  "update": {
    "channel": "stable",
    "can_switch": true,
    "state": "idle",
    "available": null,
    "previous": "0.13.0",
    "failed": [],
    "last": { "result": "updated", "from": "0.13.0", "to": "0.13.1", "at": "2026-12-01T07:59:00.000Z", "reason": null }
  },
  "started_at": "2026-12-01T08:00:00.000Z",
  "node_reachability": "checked",
  "nodes_checked_at": "2026-12-01T08:00:30.000Z",
  "problems": {
    "invalid_files": [
      { "path": "projects/dash/tickets/DASH-7.md", "message": "…", "field": "status", "line": 4 }
    ],
    "unreachable_nodes": [{ "node": "gpu-box", "message": "…" }],
    "forges": [{ "forge": "github", "message": "rate limited", "until": "2026-12-01T09:00:00.000Z" }]
  }
}
```

`status` is `ok` with no problems and `degraded` otherwise; the engine runs
either way. `contract`, `min_contract` and `data_format` are as in §4.6.
`update.state` is `idle`, `checking`, `downloading`, `ready` (a verified
binary waits for a quiet moment), `blocked` (it waits for workers' `board`,
§4.6) or `switching`; `changes_held` is `true`, and else left out, while
changing requests are refused with `updating` (during a switch, and a
probation after a migration; after a switch without one changes are taken at
once, and `board engine status` says which it is); `available` the newest
verified release when it is newer and not installed; `previous` the version
kept as `board-engine.previous`; `failed` the versions marked failed;
`last` the latest switch's result (`updated`, `rolled_back` or `refused`,
with the reason), `null` before the first. Beside `problems`,
`restart_pending` lists the settings written but not yet in use (§12.5), as
`GET /v1/settings` does; it isn't a problem and doesn't change the status.
An invalid file's `path` is relative to the data folder, except the global
`workflow.toml`'s (§5.6) and `config.toml`'s (§12.5); `field` and `line`
are given when known.
`node_reachability` is `unknown` (and `nodes_checked_at` `null`) until the
nodes were first checked; `unreachable_nodes` is then empty but says nothing,
and the status doesn't count it as a problem. `unreachable_nodes` also lists
reachable workers that aren't ready (§4.3), their `message` starting with
"not ready:"; `board engine status` and the dev-feed mod show these as
"not ready", the others as unreachable. `forges` lists a forge the engine
waits for (a rate limit, with `until`), one that has failed for 10 minutes,
and `[github]` settings it can't use (§8.5, §8.6): a `[github]` edit at
once, its key files as the engine found them at most 10 s before, so that
the views' polling doesn't look at them each time. `stopped_parts`, left out
when there are none, lists the parts of the engine (`part`, `message`) that
didn't start after a switch or one that was undone and are tried again
(§4.6): `run tracker` (the others wait for it), `dispatcher`,
`pull request follower`, `scheduler` or `issue sync`.

Read responses (D45), all JSON objects:
- `/v1/pulse`: `{ rows, inbox }`, one row per project in slug order and the
  number of open inbox items (the Dock badge).
- `/v1/inbox`: `{ items }`, ranked (§11), each with the ticket's `title` (a
  draft's: its prompt's first line). An unknown `project` is a 404.
- `/v1/projects`, `/v1/projects/:slug`: `{ projects }`, `{ project }`, the
  settings as in `project.toml` with the `slug`, and `integration: { mode,
  effective, problem }`: the configured mode, the one in effect (`none`
  for a `pr` project without a supported forge or its credentials, §8.5),
  and why, or `null`.
- `/v1/projects/:slug/workflow`: `{ project, workflow, customised, global,
  profiles }`: the effective workflow, whether the project has its own file
  (otherwise the editor shows it read-only, §3.1), whether the global file
  is in use, and the names of the agent profiles the project can use (§12.1, §12.2),
  which the editor offers for effects.
- `/v1/projects/:slug/board`: `{ project, columns, lanes }`; each lane has
  its parent (`null` for No parent), progress and `cells`, the cards per
  column in dispatch order; a card has its state (§3.1) and badges, with
  whether `not_before` is still ahead (`deferred`) and `due` has passed
  (`overdue`), decided by the engine in its host's time zone (D39), so the
  views don't read a date alone in their own; and its pull request's badge
  (§3.1) as `pr: { number, url, state, checks, merge }`, or `null`, and its
  issue's as `issue: { number, url, conflict }` in a linked project
  (`conflict`: a field waits, §14.5), or `null`.
- `/v1/projects/:slug/tickets`: `{ tickets }` in key order, front matter
  without the body. `status` and `type` take one or more values (commas or
  repeated); `q` matches words in the key, title, labels and body, ignoring
  case. An unknown `type` is a 400 `invalid_query`.
- `/v1/tickets/:key`: `{ project, ticket, entered_at, criteria,
  dependencies, dependents, children, reviews, decisions, fixes, pr }`;
  `reviews` are its review rounds (§5.4), each with the `url` of its review
  on the pull request once the engine posted it (§8.5), `decisions` the person's decisions
  and `fixes` the fix requests (§5.4), oldest first. `pr` is the ticket's
  pull request as the engine last saw it (§8.5), or `null`: `{ forge
  (github or bitbucket), repo,
  number, url, state (draft, ready, merged or closed), auto_merge, head,
  checks: [{ name, required, state (pending, passing or failing), url }],
  merge (mergeable, behind, conflict, draft, waiting, blocked or unknown),
  blocked_reason (why it is blocked, or what it waits for), polled_at, error
  }`, `checks` being `null` when the last poll didn't read them, the head
  has moved since, or it is no longer open, and `error` the step that fails
  (`pr_failed`) or `null`. A key whose file can't be loaded is a 404 whose
  details list the file's problems.
- `/v1/tickets/:key/transitions`: `{ ticket, status, transitions }`, every
  other state in workflow order, allowed or with the reasons of §6.2.
- `/v1/tickets/:key/history`: `{ ticket, history }`, newest first, each
  `{ at, exact, from, to, by }`, read from the git history of the ticket's
  file (§5.6): one entry per committed version in another state than the
  version before it, then the current state if it isn't committed yet.
  `from` is `null` for the state the ticket was created in, whose `at` is
  `created`. The change into the current state, when the engine made it, is
  timed by the engine's record of it (`runtime/entered.json`, §11). Otherwise
  `at` is the new version's `updated`: a later edit in the same commit batch
  moves that on, so the change was made at or before `at`, and `exact` is
  `false` (the dialog shows it as `≤ time`). `by` lists the authors the
  commit message names for the ticket (for a change not committed yet, who
  has changed it since), so changes within one commit batch read as one
  change with every author of the batch. A version that can't be parsed is
  skipped; without git history only the current state is listed.

`GET /v1/nodes` asks herdr-core afresh for reachability and running agents
and answers every configured node, with readiness as the last periodic
check found it (§4.3), so a worker whose check hangs can't hold the request
up; the request doesn't change what `/v1/health` reports:

```json
{
  "checked_at": "2026-12-01T08:00:00.000Z",
  "running_agents_error": null,
  "nodes": [
    { "node": "self", "roles": ["control", "worker"], "runtime": null, "max_agents": null,
      "reachable": true, "state": "connected", "message": null, "running_agents": 1, "ssh": null,
      "check_pending": false, "ready": true, "problems": [], "warnings": [], "board_version": "0.10.2" },
    { "node": "gpu-box", "roles": ["worker"], "runtime": "gpu-box", "max_agents": 4,
      "reachable": false, "state": "unreachable", "message": "machine gpu-box is unreachable: …",
      "running_agents": 0, "ssh": { "host": "gpu-box", "target": "dev@gpu-box", "via": false },
      "check_pending": false, "ready": null, "problems": [], "warnings": [], "board_version": null }
  ]
}
```

`state` is herdr-core's (`connected`, `connecting`, `needs_login`,
`unreachable`), or `unknown` for a machine the control node's herdr-core
doesn't know; `message` says what to do. `running_agents` counts live
terminals with a `board.run` label; it is `null` on every node when the
terminals couldn't be listed, and `running_agents_error` says why. `ssh`
is how the control node reaches the worker, for `board nodes connect` (§7.10).
`check_pending` (on every node) is `true` while a check of that node, after
a change to its settings (§12.5) or `POST /v1/nodes/check`, hasn't
answered; the views show it as "checking…". The change feed sends a
`nodes` change when a check starts and when it ends (§13.1).
`ready` is whether a reachable worker can take runs (§4.3): `false` with
its `problems` (and a `message` starting with "not ready:"), `null` for a
node that isn't a worker, isn't reachable, or no check has looked at yet. `warnings` don't hold runs
back (a `board` of another version); `board_version` is what
`board --version` printed there.

### 13.4 CLI

`board` mirrors the API: `board init`, `board project add`, `board ticket new
| show | list | edit | move | accept`, `board submit`, `board review submit`,
`board draft submit | show | accept | discard`, `board plan`,
`board chat [list | end | rename | delete | reply]`,
`board schedule list | show | new |
edit | enable | disable | delete`, `board inbox [dismiss]`,
`board workflow show | validate`,
`board engine start | status | install | move | update`,
`board nodes add | check | connect | setup`, `board setup`, `board attach`,
`board run restart | cancel | take-over`, `board accounts`,
`board accounts clear <name>`, `board permissions`,
`board permissions approve | refuse <KEY> [<set>…]`,
`board permissions request <set>… --reason "<why>"`,
`board sync status | link | unlink | now | resolve`,
`board token rotate`, `board doctor`,
`board mods install | uninstall` (§3.3).
All commands support `--json`, which prints the API's answer (or its error
body) as JSON, and `--help` (or `-h`), which prints the command's or
subcommand's usage and exits with 0 without doing anything else; an
unknown option is refused with exit code 2 and the usage.
`board ticket show <KEY>` prints a ticket; `--runs` adds its runs
(`GET /v1/tickets/:key/runs`) and `--history` its state changes
(`GET /v1/tickets/:key/history`), and with `--json` they come as `runs`
and `history` next to the ticket's own fields. `board ticket accept <KEY>`
accepts an outsider's issue where it is (§14.7); `show` says when a ticket
waits for that. `board inbox [--project
<slug>]` lists the inbox, or one project's items (`GET
/v1/inbox?project=`), each with its kind, ticket (else its project's draft or
planning run, or `board-engine` for an update item, §4.6), title (else the
reason it is there) and id,
and for a `draft` item the draft's id, which `board draft show` takes.
`board ticket new [<project>] --discovered-from <KEY>`
creates a discovered ticket with a run's token (§9.2), finding the project
from `<KEY>` when it is left out, and says when the engine added it to a
duplicate as a comment instead. The CLI finds the engine through `BOARD_URL` and
`BOARD_TOKEN` (set in agent runs, §7.6), else `client.toml` (§12.4).
`board run restart | cancel | take-over <run id or KEY>` acts on a run
(§7.8) as the inbox and the Runs tab do, for scripts and for when no view
is at hand; a ticket's key stands for its latest implementation run. A
refusal is printed with its reason and code, and exits with 1.
`board accounts` lists the account pool as `GET /v1/accounts` gives it
(§7.11), and `board accounts clear <name>` clears an account's mark.
`board permissions` lists the permission sets (§7.12); `board permissions
approve <KEY>` and `refuse <KEY>` sign off or refuse a ticket's elevation,
all its sets or those named; `board permissions request` is for an
implementation run asking for more for its own ticket (§7.12). `board
ticket new` and `edit` take `--permission <set>` (repeatable) and, with
`--discovered-from`, `--reason`; `edit` takes `--no-permission <set>` to
drop one.
`board sync status [<project>]` prints each linked project's sync status
(§14); `board sync link <project> [--repo <owner>/<name>] [--direction
two_way|export] [--status label|project|none] [--project <url>] [--people
<login,…>] [--no-comments] [--export-closed] [--import open|all|none] [--into <state>]
[--dry-run] [--yes]` links it (`--yes` confirms the elevated settings
linking writes, the logins in `people` and a public repository; without
it, the CLI asks on a terminal and refuses otherwise); `board sync
unlink <project>` and `board sync now <project> [--export <KEY,…>]` unlink
and sync now; `board sync resolve <KEY> <field> --take board|github`
settles a conflict. `link` and `unlink` are the only `board` commands that
write settings (`[sync]`).
No other `board` command writes settings: they are edited in the views or
in the files (§12.5). A client that writes a project's settings with the bare
merge patch (§13.3) can't confirm an elevated setting; it sends `{ patch,
confirm }` for that, as the views do, and a 409 `confirmation_required`
names what to put in `confirm`.
`board init` creates `config.toml` with `data_dir` if it is missing and the
data folder as a git repository. An option that takes a path (`--data-dir`,
`--bin`, `--file`, `--body-file`, `--prompt-file`) refuses a value that is
empty or starts with `-`, such as `--help` given where the path belongs;
`--body-file -` reads the body from standard input (`board ticket new`,
`edit`, `board schedule new`, `edit`). `board nodes setup --on <worker>` puts
`board` on a worker and reports what else its runs lack (§4.3). `board
setup`, `board nodes add`, `board nodes check` and `board doctor` are the
guided setup (§4.7).
`board engine update [--check]` checks for, or installs, a newer engine
(§4.6). A command the engine refuses for its contract (`contract_mismatch`)
says which side is older and how to update it (§4.6). `board ticket move`
names the reasons and the failed guard of a refused transition. `board
workflow validate <project>` reports the problems the engine found in the
project's workflow (and the global one); with `--file` it checks a file as
the project's `workflow.toml` without changing anything. `board schedule
new` and `edit` take the template's fields as `board ticket` does, and the
schedule's own as `--cron`, `--timezone`, `--spawn-into`, `--enabled` and
`--skip-if-open` (`true` or `false`); `enable` and `disable` switch
`enabled`. `board plan <project> "<prompt>"` (or `--prompt-file`) starts a
planning run; `board draft show <id>` prints a draft as a checkbox tree,
`board draft accept <id>` accepts it (with `--file`, the edited tickets of
that file), and `board draft discard <id>` discards it (§9.1).
`board chat <project>` opens the project's chat in a plain terminal (§9.3):
it goes on in the open chat, or opens one (`--new` refuses to go on in an
open one, `--chat <id>` reopens an ended one), prints the messages so far
and each new one as it comes (following the change feed), and sends each
line typed as a message (a line ending in `\` goes on to the next); `ctrl+d`
leaves the chat open, `/end` ends it. `board chat list <project>` lists the
project's chats, `board chat end <id>` ends one, `board chat rename <id>
"<title>"` renames one and `board chat delete <id>` deletes one (ending it
first, §9.3). `board chat reply
"<text>"` (or `--file`) is the chat agent's answer, with its run token, for
the chat `BOARD_CHAT` names.

**Every action in the views (D102).** Each `board` command that acts on the
board has a counterpart in both the web board (§3.4) and the mods (§3.1):

| Command | Web board | Mods |
|---|---|---|
| `board project add` | Home: **New project**, under the pulse rows, opens the New project page | Settings view: New project; the board's project list |
| `board ticket new` | Board: New ticket (its requested permission sets for `--permission`) | Board: New ticket; palette "Board: new ticket" (the same) |
| `board ticket show` | Ticket page | Ticket dialog |
| `board ticket list` | Board: filter | Board: filter |
| `board ticket edit` | Ticket: Details (its requested permission sets for `--permission` / `--no-permission`, §7.12), Dependencies | Ticket dialog: Details (the same), Dependencies |
| `board ticket move` | Board: drag, or the card's **Move to…** | Board: drag |
| `board ticket accept` | Ticket: the Issue line's **Accept**; Home: the ticket's `triage` item (§14.7) | Ticket dialog: the Issue line, and Inbox: the same |
| `board plan` | Board: New from prompt | Board: New from prompt; palette "Board: new from prompt" |
| `board draft show` / `accept` / `discard` | Draft page | Draft view |
| `board chat` / `board chat list` / `board chat end` / `board chat rename` / `board chat delete` | Chat page: the messages and Send, the list, End chat, Rename, Delete | Board mod: Chat, the same |
| `board schedule list` / `show` | Schedules page | Schedules view |
| `board schedule new` / `edit` / `delete` | Schedules page: New schedule, the editor's Save and Delete | Schedules view: the same |
| `board schedule enable` / `disable` | Schedules page: a schedule's switch | Schedules view: the same |
| `board inbox` | Home | Inbox |
| `board inbox dismiss` | Home: Dismiss | Inbox: Dismiss |
| `board run restart` / `cancel` / `take-over` | Home (also a waiting planning run's Cancel run in the `accounts_exhausted` item) and Ticket's Runs tab | Inbox (the same) and the ticket dialog's Runs tab |
| `board attach` | Agent page | Go to agent |
| `board accounts` / `board accounts clear` | Settings: Accounts, with Clear; Home: the Accounts row | Settings view: Accounts, with Clear; the pulse drawer's Accounts row |
| `board permissions` | Settings: Permissions | Settings view: Permissions |
| `board permissions approve` / `refuse` | Home: the `elevation` item's Approve and Refuse | Inbox: the same |
| `board workflow show` | Workflow page | Workflow editor |
| `board workflow validate <project>` | Workflow page: the engine's problems with the workflow, from `/v1/health` | Workflow editor: its validation and the engine's problems |
| `board engine status` | Settings: Engine | Settings view: Engine; the pulse drawer's connection dot |
| `board doctor` | Settings: Nodes, each node's problems and warnings, the omac checks included (§7.9), with Check now | Settings view: Nodes, the same |
| `board sync status` | Project settings: Issue sync; Ticket: the Issue line | Settings view: Projects, Issue sync; ticket dialog: the Issue line |
| `board sync link` / `unlink` / `now` | Project settings: Issue sync's Link (with its dry run), Unlink and Sync now | Settings view: Projects, Issue sync, the same |
| `board sync resolve` | Home: the `sync_conflict` item's Keep board's and Take GitHub's; Ticket: the Issue line's | Inbox and the ticket dialog's Issue line: the same |

These have no counterpart in the views, and the parity test (M14) lists
them as exceptions:

| Command | Why not in the views |
|---|---|
| `board init`, `board engine start`, `board engine install`, `board engine move` | They make, start or move the engine; the views need a running engine to talk to, and these work on machines over SSH. |
| `board nodes setup`, `board nodes connect` | They work over SSH on a worker, or on the client's own SSH configuration; the views reach only the engine. A node's problems in the views name the command to run (§4.3). |
| `board setup`, `board nodes add`, `board nodes check` | The guided setup (§4.7) of the machines themselves: over SSH, or on the machine the command runs on. The views' **Add node** writes only the node's settings, and **Check now** shows what a node lacks. |
| `board engine update` | It installs a new engine in place of the one the views talk to. The inbox's `update_available` item names the command (§4.6). |
| `board token rotate` | A web session can't rotate the token (§13.2), and a mod would have to write the client's token file. |
| `board mods install`, `board mods uninstall` | They change the Herdr app's own files on the client's machine. |
| `board workflow validate --file` | It checks a local file that the engine hasn't seen. |
| `board submit`, `board review submit`, `board draft submit`, `board ticket new --discovered-from`, `board permissions request`, `board chat reply` | For agent runs, with a run token (§13.2); never for the person. |

Every command of the list at the top of this section has a row in exactly
one of these tables. Two commands have one form in each, told apart by an
option: `board workflow validate <project>` and `--file`, `board ticket
new` and `--discovered-from`; the parity test treats each form as its own
command. A new `board` command gets a row in one of these tables in the
same change.
The views' settings pages (§12.5) also do what the CLI can't, so editing
settings has no CLI command: the files stay the way to change them from a
terminal.

---

## 14. GitHub issue sync

A project may be **linked** to a GitHub repository's issues (D116). Its
tickets are then mirrored as issues there and, in the default direction,
issues and their changes come back as tickets. The tickets stay in the data
folder (§5.1) and the engine stays their owner: the workflow, the
dispatcher and the reviews work on the local tickets as before, and the
sync carries their fields to GitHub and back. A project that isn't linked
keeps its tickets local only, as every project on another forge does. A
ticket's pull request (§8.5) doesn't depend on the link: it works with or
without one.

### 14.1 Linking

A project is linked with `board sync link` (§13.4), the Project settings
page or the settings view (§3.1, §3.4), which write the project's `[sync]`
table (§12.2):

- **Repository:** `[sync] repo`, `<owner>/<name>` on `github.com`; by
  default the project's `repo` when that is on `github.com`. The issues may
  live in another repository than the code. One repository is linked to at
  most one project: linking one that another project uses is a 409
  `sync_repo_taken`.
- **Every way of linking checks the same:** `board sync link`, a settings
  `PATCH` that adds `[sync]` and a hand edit of `project.toml` that adds it
  (§12.5) go through the same checks (the repository taken, the App's
  access, `people`) before anything is imported. `people` defaults to the
  repository owner's login, which is written to `[sync]`; an
  organization's repository needs `people` named (400 `invalid_settings`).
  A `PATCH` that fails a check is refused with the same error and writes
  nothing (its dry run, a view's preview, checks the settings only, without
  asking GitHub); after a hand edit that fails one the sync waits (`failing`,
  with the error's code) and imports nothing, until the file or the other
  project changes.
- **What it needs:** the board's GitHub App (§8.6), installed on the
  repository with **Issues (read and write)** (and, for `status =
  "project"`, below, the organization's **Projects (read and write)**).
  Without it the link is refused with `sync_unavailable`, saying what is
  missing; `board doctor` checks it for every linked project.
- **A public repository** makes the tickets' titles, bodies and comments
  public. Linking one is an elevated setting (§12.5): the view asks, and
  the engine refuses without `confirm`. A repository GitHub doesn't say is
  private counts as public.
- **Steps:** linking checks the access, then makes the **first import**
  and the **first export** (§14.6), and from then on the project is
  synced. Its progress is the project's sync status (§13.3). A dry run
  (`--dry-run`, `dry_run`) answers how many issues would be imported,
  tickets exported and tickets matched to issues, and which values and
  relationships it would leave on GitHub (§14.3, §14.5), and
  changes nothing.
- **Unlinking** (`board sync unlink`) removes `[sync]` and the sync's
  records (`runtime/sync/<slug>.json`, §5.1). Tickets and issues stay as
  they are, and the tickets keep `external` (§5.2), so linking the same
  repository again finds their issues; fields that differ then are handled
  as after a lost record (§14.5).
- `[sync] repo` can't be changed while linked (a 409 `sync_relink`):
  unlink, then link the other repository.

### 14.2 Direction

`[sync] direction`, per project:

| Direction | Behaviour |
|---|---|
| `two_way` (default) | Changes on either side reach the other (§14.5). New issues on GitHub become tickets in triage; comments go both ways (§14.4). |
| `export` | The board is the source and GitHub a mirror: tickets become issues and the board's changes are written to them; a change made on GitHub to a synced field is replaced by the board's value at the next poll; new issues and GitHub's comments aren't imported. |

There is no one-way import: the workflow moves tickets by itself (agents,
reviews, merges), so the board always has changes of its own to write, at
least to the state. The first import of a repository's existing issues
(§14.6) is a step of linking in either direction.

### 14.3 Mapping

| Ticket | Issue | Notes |
|---|---|---|
| `key` | The issue's number in the ticket's `external` (§5.2), and a hidden last line `<!-- herdr-board: DASH-42 -->` in the issue body | Keys and issue numbers are independent: a ticket keeps its key, an imported issue gets the project's next key. The hidden line finds the issue again when `external` is lost, but only when it is trusted (below); it is never part of the ticket's body |
| `title` | Title | As it is, without the key |
| `body` | Body | The ticket's body without its `## Comments` section (§9.2), and the issue body without the hidden line. A `## Comments` heading in an issue body (outside a fenced code block) comes in escaped, `\## Comments`, and a fence left open is closed, so an issue's body never starts the ticket's comments or adds entries to them (§14.4); it reads the same, and the two count as equal |
| `type` | The issue type `Epic`, `Story`, `Task` or `Bug` (by name, any case), where the repository's owner is an organization that has it; otherwise a label `type:<type>` | An issue with neither is **untyped**: a `task`, or the type its sub-issues need (below) |
| `labels` | Labels | Except `node:` labels, which stay local: they name the person's machines (§7.3). A GitHub label `node:…` isn't imported |
| `priority` | Label `priority:<n>` (`1` … `4`) | Priority 3, the default, is exported as no label; an issue with no `priority:` label, or with `priority:3`, has priority 3, so removing `priority:3` on GitHub changes nothing |
| `risk` | Label `risk:<level>` (`low`, `med`, `high`) | None: no risk set |
| `status` | Open or closed: a ticket in a `done` state is a closed issue (reason *completed*), one in a `cancelled` state closed (*not planned*), any other open. The state itself by `[sync] status`: a label `status:<id>` (`"label"`, the default), a single-select field of a GitHub project whose options are the states' names (`"project"`, with `[sync] project`, the project's address; its `Status` field when that has an option for every state, otherwise the first field that has), or nothing (`"none"`) | See below |
| `parent` | Sub-issue relationship | Within the linked repository |
| `depends_on` | "Blocked by" relationship (issue dependencies) | Within the linked repository |
| `## Comments` entries | Issue comments | §14.4 |

- The label prefixes `type:`, `priority:`, `risk:` and `status:` are the
  board's in a linked project: a local label with one of them stays local,
  and the views say so on it. On the issue, a label with one of these
  prefixes is its field's value, not one of the ticket's `labels`, and is
  merged as that field (§14.5). An issue carrying two labels of one prefix
  (`priority:1` and `priority:2`) has no valid value for that field: the
  change is refused (§14.5) and the issue gets the board's one label back.
- A ticket's `permissions` (§7.12) stay local, as the fields the table
  doesn't list do: nothing on GitHub asks for a permission set, and an
  imported issue asks for none.
- **States from GitHub:** an issue closed as *completed* takes the ticket
  to the workflow's first `done` state, one closed as *not planned* to the
  first `cancelled` state; a reopened issue goes to the state its
  `status:` label or project field names, else (none, or a closed state's,
  as the board itself had left it) to the first `todo` state.
  A changed `status:` label or project field takes the ticket to that
  state. Each is taken only when its author is in `[sync] people` (§14.5:
  the `closed`, `reopened` and label events' actors, or the project
  field's), and is then a transition taken as the actor `human` (§6.2),
  with its guards, so the workflow decides what GitHub may do; a refused
  one is a refused change (§14.5). A change of state by anyone else, under
  `status = "label"` or `"project"` alike, is refused and put back, so it
  never takes a transition only `human` may take (accepting a ticket out
  of triage, approving one past human review, §6).
- **The hidden line is trusted** only when the board's App or the person
  wrote the body as it stands: the issue was opened by the App, or by a
  login in `people`, and its body has no edit since; or the body's last
  edit (`userContentEdits`, §14.5) is by the App or a login in `people`.
  Anyone can open an issue on a public repository and write such a line in
  it, so an untrusted line matches nothing: the issue is a new issue
  (§14.5), and when the board writes the body back with the new ticket's
  own line it replaces the untrusted one.
- **Duplicates:** two issues carrying trusted lines with one ticket's key,
  or an issue carrying the trusted line of a ticket whose `external` names
  another issue, match nothing. The sync refuses them with a
  `sync_refused` notice naming the ticket and the issues: no issue is
  matched to the ticket by that line, none of them is imported as a new
  ticket, and a ticket with `external` keeps the issue it names. They wait
  until the person takes the line out of the wrong issue on GitHub (their
  edit makes the rest trusted again) or unlinks the ticket's issue.
- **An issue closed by its pull request** (GitHub closes the issue when a
  pull request whose body says `Closes` it is merged) isn't a state change
  from GitHub: the ticket follows its pull request (§8.5). Under `pr` the
  pull request's body names the issue (`Closes #<n>`, or
  `Closes <owner>/<name>#<n>` from another repository), so GitHub shows
  them together.
- `status = "project"` needs a project owned by an organization: GitHub
  Apps can't reach a person's own projects. Linking checks that the field
  has an option for each state and says which are missing; the engine
  doesn't change the project's fields. Write access to the organization's
  project isn't enough to move a ticket: a change of the field is taken
  only from a login in `people`, as any other field (§14.5).
- **Relationships outside the linked repository** (a sub-issue or blocker
  in another repository) aren't mirrored; the ticket's sync status lists
  them. A relationship to an issue that isn't imported yet (a closed issue
  under `--import open`) imports that issue too, in its closed state.
- **Sub-issues and types:** an untyped issue (no issue type and no
  `type:` label, or only ones the sync doesn't take, §14.5) that has
  sub-issues in the linked repository takes the lowest type that can be
  their parent (§5.2): a `story` when they are all tasks or bugs, an
  `epic` when one of them is a story. It is worked out from the bottom, so
  an untyped sub-issue with sub-issues of its own is a story by the same
  rule. This type is the board's: it isn't written to the issue (§14.5,
  values left on GitHub). Later, when a login in `people` makes an issue a
  sub-issue of an untyped one, the parent's ticket takes its type the
  same way, as that login's change, and so do its own untyped parents in
  turn (a story's untyped parent becomes an epic). This goes up only as
  long as every ticket the board holds stays valid (§5.2): a later link
  whose worked-out types would make one invalid (an untyped chain worked
  out as epic > story > task that gets a sub-issue under the task, which
  would make the epic need a parent; a worked-out story under a `Story`
  typed on GitHub) doesn't drive the inference. No type changes, no held
  `parent` is dropped, and the link is left alone on GitHub and listed
  (below). A worked-out type stays when the sub-issues go.
- **A relationship the board can't hold is left alone on GitHub:** a
  sub-issue whose parent's type, set on GitHub, can't hold it (§5.2: a
  `Task` or `Bug` with sub-issues, a `Story` under a `Story`, an `Epic`
  under anything), a chain of untyped issues more than three deep (the
  links above the third level), a later link whose worked-out types would
  make a ticket the board holds invalid (above), or blockers that make a cycle (§5.2). The
  ticket doesn't take it (its `parent` or `depends_on` stays as it was,
  empty on import), the relationship stays on GitHub as it is, and the
  ticket's sync status lists it as **on GitHub only**, as for
  relationships outside the repository (above). The sync never removes or
  changes such a relationship, except by the person's own change on the
  board: setting a ticket's `parent` there replaces the issue's parent on
  GitHub, which has one. This holds for every relationship already there
  at the first import, whoever made it, and for one a login in `people`
  makes later, which also raises a `sync_refused` notice saying that the
  board doesn't hold it and why. One made later by an account not in
  `people` is refused as any of its changes is (§14.5): put back. Under
  `export`, where GitHub is a mirror, any relationship made on GitHub
  after the first import is replaced by the board's, as every change
  there is (§14.2).

### 14.4 Comments

`[sync] comments` (default `true`):

- **From GitHub** (`two_way`): each issue comment becomes an entry at the
  end of the ticket's `## Comments` section, as §9.2's entries are: a `###`
  line with the time, the author's `@login` and a hidden
  `<!-- github-comment: <id> -->`, then the text quoted with `> `, so
  nothing in it changes the ticket's own sections or acceptance criteria.
  A comment edited on GitHub replaces its entry's text. The comments an
  issue has when it is linked come in too; the sync record lists the issue
  until they all have, so a pass cut short doesn't lose them. An entry is
  marked as from outside only by what GitHub says of the comment: when it
  doesn't say who edited it, the pass fails (§14.6).
- **Comments from outside `people`** (§14.5): a comment written by an
  account not in `[sync] people`, or edited by one (the comment's
  `userContentEdits`, as for the body, §14.5), is kept on the ticket, but
  as **from outside**: its hidden line reads
  `<!-- github-comment: <id> outside -->`, the views show it set apart
  with the author's login, and it is **left out of `.board/ticket.md`**
  (§7.5) and of every prompt, so no agent or reviewer reads it. The person
  brings what matters into the ticket themselves, in the body or in an
  entry of their own. A comment by someone in `people` reaches agents as
  data, as any ticket text does (§15).
- **Which entries are the person's:** every entry the engine writes for a
  run (a discovered duplicate, §9.2, or a run's comment on its ticket,
  §13.2) ends its `###` line with a hidden `<!-- board-run: <run> -->`.
  The base (§14.5) lists every entry of the ticket's `## Comments` the
  sync has seen, by the time on its `###` line and a hash of its quoted
  text, with who wrote it: the person, a run, or GitHub. An entry is the
  person's, and posted, only when all three hold: it isn't in the base
  yet; its `###` line has no hidden `github-comment` or `board-run` id;
  and the write that added it was the person's, through the API with the
  human token (the author `human`) or by a hand edit of the file
  (`manual`, §5.6), never a run's (`agent:<run>`), the engine's
  (`system`) or the sync's (`github:<login>`). An entry that
  fails one of them stays local, and the ticket's sync status counts it.
  So a run's entry becomes the person's only when they both rewrite its
  text and take out its `board-run` id: taking out the id alone doesn't
  post it (the base still holds the entry, by its time and text, as a
  run's), nor does rewriting it alone (the id holds it back).
- **From the board:** an entry of the person's is posted as a comment by
  the board's App, whose first line names the person as its writer, and
  the entry gets the hidden id. An edit of the entry updates the comment,
  unless the comment was edited on GitHub since: then each side keeps its
  own text until one of them is changed again, and a `sync_refused` notice
  says so.
  The comment ends with a hidden `<!-- herdr-board-comment: <id> -->` made
  from the entry, so one posted just before the engine stopped, or whose
  post got no clear answer (§14.6), is found and not posted again; if the
  person changed the entry meanwhile, that comment is updated.
  An entry goes out with the text it has when its request is sent, and not at
  all if it was deleted while it waited its turn. From before its post until
  it has its comment's id, the base keeps which comment it is posted as: an
  edit of its text or its time meanwhile, or a save of an older text without
  the id, is of the same entry and never makes a second comment.
- **Comments written by runs stay local**, by the rule above: agent text
  doesn't reach GitHub without the person. To publish what a run wrote,
  the person writes it in an entry of their own.
- A comment or entry deleted on one side isn't deleted on the other.
- With `comments = false`, nothing is mirrored either way.

### 14.5 Changes and conflicts

The engine keeps, for each linked ticket, the **base**: the value of each
synced field as both sides last agreed (or each side's own, for a value
left on GitHub, below), with the issue's `updated_at`, the relationships
left alone on GitHub (§14.3), the `## Comments` entries it has seen and
who wrote each (§14.4), and the project's poll cursor, in
`runtime/sync/<slug>.json` (§5.1).

- **A sync of a ticket** compares, field by field, the ticket, the issue
  and the base. A field changed on one side only is written to the other;
  a field changed on both sides to the same value just moves the base.
- **Changes made while the sync works** are neither lost nor written over,
  but for the limit below:
  - Right before each write, once it has waited its turn (§14.6), the
    engine reads the issue again. When it isn't as the write was worked out
    from, nothing is written: the ticket's sync is worked out again from
    what the issue is now, up to five times, then at the next poll.
  - Labels, sub-issues and blockers are added and removed one by one, never
    sent as a whole list. A parent is taken off the issue it was read with
    and set only while there is none, both of which GitHub refuses when
    someone else was faster.
  - The same holds for the ticket: a write is held back when the ticket isn't
    as it was worked out from, and the base gets the ticket's values that were
    sent, never those it has when the answer comes. A change the person makes
    on the board meanwhile is the next sync's, also after a restart. A ticket
    deleted while its issue is made has that issue closed as any deleted
    ticket's; one whose file is back while its issue is closed, or after,
    has it opened again.
  - The base keeps what the engine read and wrote, never what the answer to
    a write shows beyond that. An issue that was written, or was read in
    the second it changed, is read again at the next poll (§14.6).
  - **The limit:** GitHub has no conditional update for an issue's title,
    body, state or type, for a project field or for a comment. An edit of
    the same field that reaches GitHub between that last read and the write
    sent right after it (one request apart) is written over. The engine
    finds it afterwards in the issue's timeline and edit history, and a
    `sync_refused` notice says whose it was and what it said (for a body or
    a comment, that it is in GitHub's edit history). For a project field
    other than `Status`, GitHub keeps no history, so there such an edit
    can't be found. The record says up to where the history was read before
    a write starts, so this also holds after one cut short. A label taken off and put back in that instant isn't
    either.
- **Labels** are a set: labels added or removed on either side are added
  or removed on the other, so they never conflict. GitHub's labels ignore
  case, so two spellings are one label. A ticket's blockers (`depends_on`)
  are a set too; its `parent` is a single value. The prefixed labels
  (`type:`, `priority:`, `risk:`, `status:`, §14.3) aren't in the set: each
  prefix is compared as its field, a single value, and so can conflict.
- **The body** is merged line by line against the base (as `git
  merge-file` does): edits to different lines on the two sides are both
  kept and written to both sides.
- **A conflict** is a field changed on both sides to different values (for
  the body, the same lines). Neither value is written: the ticket keeps the
  board's value, which the engine and its agents go on using, the issue
  keeps GitHub's, and the field waits. A `sync_conflict` notice (§11) names
  the ticket and its waiting fields with both values (the body as a diff).
  The person chooses per field: **Keep board's**, written to GitHub, or
  **Take GitHub's**, written to the ticket (a state through the workflow,
  §14.3). Editing either side to match the other also resolves it. The
  ticket's other fields go on syncing.
- **Under `export`** GitHub's side never counts as changed: the board's
  values are written over it, and nothing conflicts. Values and
  relationships left on GitHub (below, §14.3) are written over only when
  the board changes them, as in `two_way`, so linking in `export` changes
  the existing issues no more than in `two_way`.
- **Values left on GitHub:** the base keeps a value per side, normally the
  same. Two kinds of value the sync doesn't take from an issue are **left on
  GitHub** instead of being put back: on an issue already there at the first
  import (§14.6), a label or issue type set by an account not in `people`,
  the `status:` label or project field of an issue put into its `--into`
  state (triage or another `todo` state), including the lack of a
  `status:` label or, under `status = "project"`, of a project item, and two
  labels of one prefix or a value that isn't valid; and, on any issue, the
  absence of a type, which the board reads as `task` or works out from its
  sub-issues (§14.3). For such a field the base keeps the issue's value for
  the issue's side and the ticket's for the board's, and each side's change
  is measured against its own. So the board doesn't write the field until it
  changes on the board (the person accepting the ticket out of triage writes
  its state, say), and then writes only the board's own change of it: for
  `labels`, a set, only the labels the board adds or removes, never the
  whole set, so the labels left on GitHub stay; a change of
  it on GitHub by a login in `people` is taken as any change, and one by
  anyone else is refused and put back to the issue's value. The ticket's
  sync status lists the values left on GitHub.
- **Who changed it:** changes from GitHub are taken only from the
  accounts in `[sync] people`, the person's own GitHub logins (filled in by
  `board sync link` with the repository owner's login when that is a
  person, else asked for). From anyone else, the sync takes new issues
  (into triage, below) and comments, and nothing else: an edit of a synced
  field by another account (an issue's author editing it after the person
  accepted it, say) is refused, and so is a change of state by anyone
  else (§14.3): it is put back and takes no transition. Where the author
  comes from:
  - **Title, labels, state, type, sub-issues and blockers:** the issue's
    timeline events (`renamed`, `labeled` and `unlabeled`, `closed` and
    `reopened`, the issue-type events, the sub-issue events and the
    blocked-by events), each with its actor.
  - **The body:** the timeline has no event for a body edit. The body's
    editors come from the issue's `userContentEdits` (each edit's `editor`
    and `editedAt`); its `lastEditedAt` says whether there is a new edit
    since the base. Several edits between two polls are attributed
    together: the body's change is taken only if **every** edit made
    since the base is by an account in `people`; if any one is by someone
    else, or has no editor (a deleted account), the whole change is
    refused, the person's own edits in it included, and the `sync_refused`
    notice shows its diff so the person can make their part again.
  - **A project field** under `status = "project"`: write access to an
    organization's project is not the person's say, so the field is
    treated as every other field. Its author is the actor of the issue's
    timeline events `project_v2_item_status_changed` (which GitHub
    records for the project's `Status` field) and, for a field with
    another name, the item's field value's last writer (its `creator` and
    `updatedAt`). A change of the field is taken only if every change
    since the base is by a login in `people`, as for the body; otherwise
    it is refused, the field gets the board's state back, and no
    transition is taken.

  A change whose author none of these gives counts as someone else's. The
  board's App is the board.
- **A refused change** (by someone not in `people`; a transition the
  workflow refuses; a value that isn't valid, such as `priority:9`) isn't
  applied: the issue gets its value in the base back at once (the board's,
  or the one left on GitHub), and a `sync_refused` notice says what was
  refused and why. A sub-issue or blocker the board can't hold, made by a
  login in `people`, isn't put back but left alone on GitHub (§14.3). A
  ticket whose file is invalid (§5.6) isn't refused but waits: its sync goes
  on once the file is fixed.
- **Who wrote it:** a change from GitHub is written to the ticket as the
  author `github:<login>` (§5.6).
- **New issues on GitHub** (`two_way`) become new tickets in the triage
  state (the first `todo` state whose `on_enter` has `notify`, else the
  first `todo` state, §9.2), whoever opened them and whatever their
  `status:` label or project field says, with a `triage` item (§11). The
  person accepts one by moving it on; until then no agent runs it, and
  what an outsider wrote waits for the person's own acceptance in any state
  (§14.7). An issue's other values are taken only as far as `people` set them: its
  issue type and its labels, the `type:`, `priority:` and `risk:` labels
  included, come from the issue only when their timeline event's actor is
  a login in `people` (or the App). From anyone else (an outsider, or an
  issue template applying labels for them) they aren't taken: the ticket
  is untyped (a `task`, §14.3) with priority 3 and no risk, and the board
  removes those labels and that issue type from the new issue, which the
  `triage` item says. This applies to issues opened after the link; the
  issues already there when linking keep theirs (§14.6).
  A matching hidden line is taken only when trusted (§14.3). An issue that
  was opened and closed again before the engine read it isn't imported.
- **New tickets on the board** become new issues, and the ticket gets its
  `external`, except while a ticket discovered by a run (§9.2) is in its
  triage state: **an agent's ticket doesn't become a public issue until the
  person accepts it**, by moving it out of triage. Nor does a ticket with an
  outsider's text whose own issue is gone, until the person accepts it
  (§14.7): the App would post that text as the board's. A ticket from an
  accepted draft (§9.1) is the person's. A closed ticket that has never
  been on GitHub isn't exported unless `[sync] export_closed = true`.
- **A deleted ticket** (its file removed, §5.6): its issue is closed as
  *not planned*, with a comment that the ticket was deleted on the board.
  The comment has a hidden id as §14.4's do, so it is made once, also when
  closing the issue fails after it and is tried again.
- **An issue that is gone** (deleted, transferred to another repository,
  or no longer readable): a deleted issue never shows in the lists the
  poll reads, so the engine finds out from any read or write of the issue
  that answers 404 or 410, or says the issue now lives in another
  repository (a transfer's redirect), and from a **sweep** every hour that
  reads every linked issue number of the project (100 to a GraphQL
  request). One such answer isn't enough: the issue counts as gone only when
  GitHub's REST and GraphQL APIs both say so. While they disagree, that is a
  failure of its ticket (§14.6), and nothing is unlinked, closed or
  forgotten. Then the ticket stays, its `external` is removed, and
  a `sync_unlinked` notice says so. The ticket is exported again only if
  the person asks (`board sync now --export <KEY>`). The same holds for a
  ticket whose `external` the person takes off by hand. A repository that
  can't be read, or has its issues turned off, unlinks nothing: that is a
  failure (§14.6).
- **A lost base** (no file, an invalid one, a link made again): equal fields
  take their value as the base; a field that differs is left on GitHub when
  the issue's value is one the first import wouldn't take (by its author, or
  an untyped issue's type), and otherwise a conflict, shown as above; but an
  issue's open or closed state that the board's App set last is no change of
  GitHub's, so the ticket's is written to it. While
  `runtime/sync/<slug>.json` is invalid, the engine never writes over it and
  the project's sync waits, with a `sync_failed` notice, until the person
  fixes or removes it.

### 14.6 Mechanics

- **Where:** in the engine on the control node, through GitHub's API with
  the App's installation tokens (§8.6). Nothing of the sync runs on a
  worker or reaches an agent, and no `gh` login is needed: the App is
  already the board's identity, and `gh` would act as the person.
- **Polling:** the engine has no public address for webhooks, so it polls,
  with the pull requests' poll (§8.5), every `[github] poll_interval`. Per
  linked repository it reads the issues and the issue comments updated since
  its cursor (GitHub's REST lists with `since`, pull requests left out), as
  conditional requests, which cost nothing from the rate budget when nothing
  changed; then, in one GraphQL request per 50 changed issues, their type,
  sub-issues, blockers, project field and the timeline events and body edits
  that say who changed what (§14.5). Under `status = "project"` it also
  reads the project's items with their field values (100 to a GraphQL
  request), each value's `updatedAt` saying which changed since the cursor,
  since a change of a project field isn't assumed to change the issue's
  `updated_at`; an issue whose field changed is then read as a changed
  issue. GitHub has no "changed since" filter for a project's items, so
  this read takes every item on every poll, one GraphQL request (a point
  of the 5,000-an-hour budget) per 100 items, even when nothing changed: a
  1,000-item project costs 10 points a poll, 600 an hour at the default
  60 s. It is a read, so it goes last under rate pressure (below), and the
  sync status shows its cost. The cursor is the newest `updated_at` the
  lists returned, less a minute: it moves only when something changed, so
  an unchanged repository's REST requests stay the same and get `304 Not
  Modified`, and a change made during a poll isn't missed; reading one
  twice does nothing, since it matches the base. It moves only as far as the
  poll before also read, so each change is read by two polls, and one that a
  list wrongly left out once is still found. The project's items need
  no cursor: each one's field value is compared with the base's, so an
  item is taken as changed (and its issue read) only while the two differ,
  which also finds one taken out of the project.
- **The board's changes** go to GitHub within 10 s of being made, a
  ticket's burst of changes (an agent's moves) as one update of its issue.
  Each write updates the base, so the poll that reads it back finds
  nothing to do. The issue's fields go in one request, its labels in one
  for those added and one for each removed, with a read before each.
- **`updated_at` has whole seconds,** so two changes in one second share
  it. The engine takes it as seen only from a read that GitHub answered at
  least two seconds later (by the answer's `Date`). After its own write, or
  a read sooner than that, the base says that the issue isn't settled, and the
  next poll reads it again whatever its `updated_at`. The timeline's events and
  the body's edits already read are told from new ones of the same second
  by their ids.
- **Rate limits:** the forge's budget is shared with the pull requests and
  handled as §8.5 says. Pull request steps go first, then the sync's
  writes, then its reads: with less than 5 % of the budget left the sync
  reads nothing, and with less than 2 % it writes nothing, until the reset.
  All its writes, those of the first import and export included, are at
  least a second apart, across every linked project, and it creates at most
  500 issues and comments an hour, so it stays under GitHub's secondary
  limits and a large first export takes a while; the sync status shows its
  progress. When GitHub answers with a rate limit all the same, primary or
  secondary, the sync waits as long as GitHub says (`waiting`, with until
  when): that is no failure, and raises no notice.
- **Failures:** a step that fails is tried again as §8.5's are (a minute,
  then doubling up to six hours). The first failure raises a `sync_failed`
  notice for the project with the reason; a later one replaces it, and it
  goes once the sync works. A forge that has failed for 10 minutes is
  listed in `/v1/health`. What GitHub refuses of a single ticket (a title
  it finds too long, say) is a failure that names the ticket: that ticket is
  tried again, and the others go on syncing.
- **No clear answer:** after a timeout, a connection that breaks, a 5xx or
  an answer that can't be read, GitHub may have made what it was asked for.
  The engine looks before it asks again, at the next try as after a restart:
  for an issue by the hidden line of its ticket, for a comment by its hidden
  id. Labels, sub-issues, blockers and the project's item are read
  with their issue before each sync of it, so only what is missing is
  written; adding an issue to a project it is in changes nothing. An issue
  made whose export couldn't be finished (GitHub refuses to close it, say)
  stays in the record as being exported until it is, and no other is made.
- **"I don't know" is never an answer:** the sync changes, marks or makes
  nothing because GitHub failed to say something. An answer that can't be
  read, lacks what was asked for or is empty where it can't be is a failure
  like a 5xx, shown and tried again. So is not knowing who the App is
  (`GET /app`): no link, pass or export runs without it, since the App's own
  writes would count as an outsider's, and a failed answer isn't kept.
  A list whose gaps mean "not there, so make it" (a repository's issues, an
  issue's comments) is checked against the newest 100 GitHub's other API
  gives, read again once, and else fails. An organization that seems to have
  no issue types is asked twice.
- **An import cut short:** until a new issue's own writes are done (its
  hidden line, what is taken off it, its relationships), the sync record
  keeps the issue as it was read, so the next try, also after a restart,
  finishes them and takes nothing of the issue for a change of its ticket.
- **The first import,** when linking: the repository's issues (not pull
  requests), in number order. `--import open` (the default) takes open
  issues, `all` closed ones too (*completed* into the first `done` state,
  *not planned* into the first `cancelled` state), `none` none. Open issues
  go into the `todo` state `--into` names (default: triage, as new issues
  do); never into another category. A workflow may let agents start from
  that state (`refined` in the default one), so the state itself holds back
  no run: an issue only `people` wrote may start there at once, and one an
  outsider wrote waits in any of them until the person accepts it (§14.7).
  Each issue's values are taken as a
  new issue's are (§14.5), so labels an outsider set aren't. An issue is
  matched to a ticket only by the ticket's `external` or the issue's
  hidden line when that is trusted, never by title; duplicates match
  nothing and are refused (§14.3). A ticket whose `external` names an
  issue of the repository that its issues don't include (deleted, or
  transferred to another repository) is neither matched nor exported: the
  dry run and the sync status list it as `missing`, with the issue's
  number, and it keeps its `external`.
  Relationships are applied once every issue is in, and the types of untyped
  parents are worked out from them (§14.3); one the board can't hold is left
  alone on GitHub and listed (§14.3). The sync record lists each issue the
  import makes a ticket of before making it, so a link that goes on after a failure
  or a restart gives those tickets their relationships too. A matched
  ticket keeps its own relationships, and its issue its own: a parent or
  in-repository blocker its issue has and it lacks, or it has and its
  issue lacks, is left on GitHub (§14.5) and listed, except one to a
  ticket the link exports, which the first export writes (below). The base records only
  what GitHub has. **The first import changes nothing on
  GitHub but the hidden line of each imported issue, and of a matched one
  that lacks it** (added to its body by the App): it doesn't remove a label, issue type, sub-issue or blocker, write a
  type, priority, risk or state, or move a project item. The values it
  doesn't take are left on GitHub (§14.5) until the board changes that
  field, so the first import leaves the repository's issues, their
  hierarchy and its project as they were; only the first export adds to
  them (below). A dry run lists what it would leave on GitHub.
- **The first export** then makes an issue for each ticket that has none,
  in key order, by §14.5's rules, and sets each one's relationships once
  they all exist. That includes those to matched tickets: **a matched
  issue gets the relationships its ticket has to tickets the link
  exports** (its new parent, sub-issue, blocker or blocked issue), so the
  repository's hierarchy gains the exported tickets' links; nothing on it
  is removed. The sync record lists each such ticket before its issue
  is made, so a link that goes on after a failure or a restart finishes
  it. A relationship to a ticket that has no issue (held in triage, or
  closed and not exported) is **pending**: it is written once that ticket
  has an issue, and until then the ticket's sync status lists it.

### 14.7 Security

- **No new secret:** the sync uses the App (§8.6). Its tokens stay on the
  control node; issue writes never need a worker.
- **Run tokens** (§13.2) can't use the sync's endpoints and can't change
  `external` or `[sync]`. A run's moves of its ticket are synced like any
  change of state; its comments and its discovered tickets in triage stay
  local (§14.4, §14.5).
- **Text from GitHub is untrusted:** anyone can open an issue or comment
  on a public repository, so an outsider's text reaches an agent only after
  the person has read and accepted it. A ticket made of an issue whose body
  an account not in `people` wrote or edited (or may have: a deleted
  account, or more edits than the engine reads, 50) is marked
  `from_outside: waiting` (§5.2) as it is made, whichever state it goes
  into (`--into`, §14.6). While it waits, no run of any kind starts on it
  (§7.1), whatever transitions the workflow gives agents, and no answer to
  a run token (§13.2), prompt or file of a run has its body or acceptance
  criteria. Its key, title and state are shown, as a dependency's are in
  `.board/ticket.md` (§7.5). A `triage` item (§11) asks the person,
  whatever state it is in.
- **Only the person accepts it,** on the board: by moving it (a transition,
  or a decision in review) to any state but a `cancelled` one, or, when it
  is already where they want it, with `POST /v1/tickets/:key/accept`
  (`board ticket accept <KEY>`, §13.3). That is recorded on the ticket
  (`from_outside: accepted`) and never worked out from its state. Nothing
  else accepts it: a move by a run, the engine, the sync (one a login in
  `people` made on GitHub included), an import, a take over (§7.8), a
  workflow change (§6.4) or a hand edit of `status`, nor an edit of its
  fields. The record stays through workflow changes, unlinking and linking
  again, the loss of its issue, and restarts.
- **Later edits:** an accepted ticket stays accepted. What an outsider
  writes into its issue afterwards isn't taken but put back (§14.5), so
  agents go on reading the text the person accepted, with the changes the
  board and `people` made since.
- **Tickets imported before this was recorded** wait too, whatever state
  they are in, since nothing says who moved them there. A data folder step
  (§4.6, to format 3) marks each ticket with an `external`, except those
  whose issue the project's link made, `from_outside: unknown` before
  anything else of the engine starts. The first poll reads their issues: it
  makes each `waiting`, or takes the mark off when only `people` and the App
  wrote the body. In a project that is no longer linked a ticket stays
  `unknown` until the person accepts it or links again. A run already under
  way on such a ticket goes on; its next one waits.
- **Edits from outside:** edits of synced fields by accounts not in `people`, the body's included
  (by its `userContentEdits`) and the project field's under `status =
  "project"` (write access to the organization's project isn't enough),
  aren't taken (§14.5); a new issue keeps only the labels and type a
  login in `people` set, so an outsider can't give it a risk or priority;
  and comments from accounts not in `people` are kept on the ticket but
  left out of `.board/ticket.md`, every prompt (§14.4) and every answer to
  a run token, as are the values left on GitHub (§13.2). So no one else
  can change what an accepted ticket asks for, its risk (which steers
  human review, §8.4) or its state, take it through a transition only
  `human` may take (accepting it, approving it), or add instructions to
  it.
- **The hidden line** ties an issue to a ticket only when the App or a
  login in `people` wrote the body as it stands, and duplicates match
  nothing (§14.3), so an issue someone else opens with a ticket's line
  can't take that ticket's link, comments or badge.
- **Run-written comments** carry a hidden `board-run` id, and the base
  keeps who wrote each entry, so only the person's own entries are posted
  (§14.4). What does reach agents
  (the accepted body, the person's comments) does so as data in
  `.board/ticket.md`, as any ticket text does (§15).
- **What stays local:** `node:` labels, reviews and run summaries (they
  are on the pull request, §8.5), runs, drafts, schedules, `agent`,
  `not_before`, `due`, `schedule` and `discovered_from`.

### 14.8 Other trackers

The sync reaches GitHub through an **issue adapter**, separate from the
pull request adapter (§8.6): list issues and comments changed since a
cursor; read, create and update an issue, its state, labels, type and
relationships; post and update a comment. `external.adapter` names the
adapter, and `[sync] forge` chooses it; `github` is the only value. A
tracker without a feature would keep the same rules with a fallback, as
§8.6's forges do (no types: a `type:` label; no sub-issues or
dependencies: relationships stay local; no close reason: `cancelled` as a
label). No other tracker is supported (§1.2).

---

## 15. Security

| Threat | Mitigation |
|---|---|
| Someone on the network starts agents (shell access to all worker nodes) | Loopback or private bind only (§13.1), bearer token, no public bind without explicit opt-in |
| An agent approves its own work or skips review | Run tokens can't take human transitions; reviewers can only submit reviews; `pass` with blockers is turned into `reject` |
| An agent floods the backlog | Discovered tickets go to triage only, with a per-run limit and duplicate check |
| An agent changes code outside its ticket | One worktree per ticket; the reviewer works on a separate worktree; optional omac sandbox |
| Prompt injection via ticket text | Ticket bodies are passed to agents as data in a file, not mixed into the instructions; the reviewer is told that ticket text is untrusted |
| Hostile ticket text steers a project chat | The chat is told that ticket text, reviews, run summaries and its own earlier history are data; its token reads its project, replies in its chat and submits drafts, nothing more: it can't move, edit or comment on tickets, act on runs, attach or read settings; at most 3 open drafts, which the person reads before accepting (§9.3) |
| A chat keeps what the person pasted into it | Chats live in `runtime/chats/` (`0600`), outside the data folder's git, and are deleted 30 days after their last message, or sooner by the person. A chat's drafts, which are committed, take nothing from the chat's text: their `prompt` and file name come from a `title` the agent writes, and the template tells it never to copy what the person pasted into a draft, only to describe it; the person reads a draft before accepting it, but a discarded draft stays in git history too (§9.3) |
| Something on the chat's node types into its terminal as if it were the person | Only a program running as the node user can reach `hc` there (a sandboxed agent can't, §7.9): the person, or an unsandboxed agent, which already voids the node's guarantees (§7.12). The chat can't tell such text from the engine's; it can at most get answers and drafts the person reads, since its token reads its project, replies in its chat and submits drafts, nothing more (§9.3) |
| Token leaks | `0600` token file; run tokens are short-lived and revoked when the run ends; tokens are never written to tickets or logs |
| Corrupted state | Single writer with a lock; atomic writes; git history |
| Cross-site requests against the web board | Session cookie is `SameSite=Strict`; changing requests and WebSocket upgrades must come from the engine's own origin, or from `web_url` for requests sent to it (§13.2) |
| A proxy in front of the engine, or a client pretending to be one, claims another origin or person | Only `Host` is compared, with the one address the config names; `X-Forwarded-*` and Tailscale's identity headers are ignored, and signing in takes the human token (§13.2) |
| The web board is opened to more people than meant through `tailscale serve` | Everyone the tailnet lets reach the machine can open the sign-in page, and nothing more without the human token; narrow it with the tailnet's access rules. `board setup` never uses Tailscale Funnel, and refuses a port that Funnel has put on the public internet (§4.7) |
| Script injection through ticket text in the web board | Markdown is rendered without raw HTML; a strict Content-Security-Policy allows only the board's own scripts and styles. Hostile text can't stall or blank the page either: at most 100 000 characters are read as markdown and nesting stops at 16 levels, a text that fails to draw is shown as written, and a page that fails says so while the others work (§3.4) |
| Traffic read on the network | HTTPS, or Tailscale's encryption; plain HTTP only on loopback, also behind `tailscale serve` (§13.1, §13.2) |
| The board's Bitbucket token leaks | It stays in a `0600` file on the nodes that call Bitbucket; the engine knows only the path. It reaches `curl` through a pipe, never a command line or environment, and an answer that contains it is held back on the node. An unsandboxed agent under the same OS user can read the file, as it can the node's git credentials; an `omac` sandbox keeps it out (§8.6) |
| A sandboxed agent steals a run token | The token stays in the `board-bridge` sidecar outside the sandbox (§7.9) |
| Someone types into an agent's terminal | Attaching needs the human token; run tokens can't attach; attach sessions are logged (§7.10) |
| The board's GitHub App key leaks, or an agent pushes or merges | The private key stays on the control node (`0600`, never in the data folder's git, never sent to a worker); push tokens are limited to one repository and Contents, reach a worker only for the engine's own `git push`, are never put in an agent's environment or terminal, and are revoked when the push ends. Only an `omac` sandbox keeps them out of an agent's reach: an unsandboxed agent under the same OS user can read the `git push` process's environment while it runs, and so push to branches and tags no rule protects; `board doctor` warns about a base branch without such a rule (§8.6) |
| Someone on GitHub steers a linked project: an issue opened on a public repository asks an agent to do harm, or its author (or anyone) edits an accepted ticket's body, comments new instructions on it, lowers its risk or moves it (by label, or in an organization's project it can write to), or opens an issue carrying another ticket's hidden line or a `risk:` label | Imported issues start in triage, so no agent runs one before the person moves it; changes to synced fields, body edits and project fields included, are taken only from the person's own logins (`[sync] people`), others are refused and put back and take no transition; a new issue keeps only the labels and type those logins set; a hidden line counts only in a body the App or those logins wrote, and duplicates match nothing; comments from other accounts are kept on the ticket but never reach an agent (left out of `.board/ticket.md` and prompts); what reaches agents does so as data only (§14.4, §14.5, §14.7) |
| A linked project publishes what should stay private | Linking a public repository is confirmed; `node:` labels, reviews, runs and run summaries stay local; tickets an agent discovers and comments runs write aren't exported until the person accepts them (§14.4, §14.5, §14.7) |
| Someone merges a ticket's work without review | Merging under `pr` follows the forge's own rules (required checks, approvals); the board turns auto-merge on only after the person's approval, or a passing review its policy lets close the ticket (§8.4, §8.5) |
| A stolen human token or web session rewrites the settings: an agent profile's `argv` runs any command on every worker; a node's `runtime` or `engine_url`, or `public_url`, sends runs (and their run tokens) elsewhere | Not elevated: the human token or a session already gives shell access to every worker (it starts agents and types into their terminals, §7.10), so these settings add no reach, and `confirm` (§12.5) guards against mistakes, not theft: a thief sends it too. The token and session are protected instead (the rows above, §13.2). Every settings change is committed to the data folder's history as `human` with its diff (§12.5), so it can be seen and undone; run tokens sent elsewhere are short-lived and scoped to their run |
| A forged or tampered release is installed by the self-update | Only releases signed by a key compiled into the binary are installed, checked before the binary is run; any mismatch refuses the release and raises an item, never retrying with a weaker check; only newer versions are installed by themselves; a new version that isn't healthy is rolled back (§4.6) |
| An agent widens its own permissions: asks for network, secrets or push, directly or through a ticket it discovers or drafts | Runs get only `default` (or `readonly`) and the sets their project pre-approves; anything else waits for the person's sign-off, which names who asked, and holds for one run; accepting a triaged ticket or a draft grants nothing; agents can only ask for sets the person defined, never write the config, a grant or a pre-approval; a run token adds requests (never grants, never removals) to its own ticket only through `POST /v1/tickets/:key/permissions/request`, and sets them only on a ticket it discovers (§5.2); review runs are always read-only, as far as their sandbox holds them (§7.12) |
| A sandboxed agent makes git run its code outside the sandbox: it writes the clone's hooks or config (`hooks/post-checkout`, `core.fsmonitor`, a `merge` or `filter` driver its commit's `.gitattributes` picks, an `include.path`), or repoints its worktree's `commondir` at a config it wrote, which the engine's or the person's next git command on the clone runs | The sandbox lets a run write only `objects/`, its own branch's ref and reflog and its own `worktrees/<id>/` in the clone's git folder; `config`, `hooks/`, `info/`, the worktree's `.git` file, `commondir`, `gitdir` and `config.worktree` stay read-only. Before every git command on a clone the engine reads its whole config and refuses with an `error` item on any include, driver, filter, textconv, `core.*` program key or other key that runs a program; it runs git with hooks off and `GIT_CONFIG_NOSYSTEM`, and checks that the `.git` file, `commondir`, `gitdir` and `objects/info/` hold what it wrote, which is the boundary on macOS, where omac can't deny a path inside an allowed folder (Q8); keys it overrides on its command line (`core.hooksPath`, pager, editor, askpass, `GIT_SSH_COMMAND`, credential helpers) aren't refused, so a husky `core.hooksPath` keeps working; the node user's global git config is trusted and not checked, since no sandboxed run can write it. Holds only while every agent on the node is sandboxed, every run of the project's code and every other project's agent there alike (the next rows). Accepted risk: on macOS, another live run on the clone can add `objects/info/alternates` between the engine's check and its command; a file that stays is found by the next check (§7.12) |
| A sandboxed agent chooses what the next run may read or write: it registers a skill in its worktree with the folder `~/.ssh`, puts a link to the home folder in place of a folder it may write (one omac opens for the harness included, such as `~/.claude`), which omac then follows for the next run, or replaces the harness's program or omac's settings in the worktree | The engine takes no folder from the worktree or the clone's config, and starts no omac run whose worktree registers skills. It follows every path of a profile link by link and refuses one with a link where a run can write, holds skill folders to the closed folders like the entries of sets, and refuses links in the clone's git folder where runs write. Before every omac start it also looks at each folder omac opens for the harness, an account's config home included, at the harness's program, at the `PATH` and at omac's own config and settings files, and refuses a link there, the person's own too. Accepted risk: on macOS, another live run can put a link in place of a folder both may write between the engine's check and omac's start, a moment later; one that stays is found by the next check (§7.12) |
| A sandboxed agent changes what is in the harness's own folders, which omac makes writable for every run: settings with a hook, instructions, a plugin, or Claude Code's program in `~/.local/share/claude` | Accepted risk: it steers later runs of that harness on the node, each still held by its own sandbox and sets, and it runs outside a sandbox when the person or an unsandboxed agent uses the harness there with the same config home. An account with its own config home, or a node for the board alone, keeps the person's apart (§7.12) |
| The person's omac config opens more to every run than its sets say (`--allow` or `--open-port` in its launch command) | The engine reads the config on the node before every omac start and refuses a launch command with anything besides what omac's own has (§7.12) |
| A sandboxed agent replaces an existing object in the clone's `objects/` (a blob of the base branch, such as a build script), which a later checkout of the base runs when built | omac can't allow only creating files in `objects/` (Q8), so the engine hashes the base commit's tree before preparing a worktree from it or merging into it. Accepted risks: another live run on the clone can replace an object between that hash and the command (the engine doesn't wait for other runs, which can last hours), and when `clone` is the person's own checkout, the person's own checkouts there aren't checked, nor objects reached through an `alternates` file a run added (§7.12, Q8) |
| An unsandboxed agent (`sandbox = "none"`) makes the engine's git commands, or the person's in their checkout, run its code | Not protected: the agent runs as the node user and can change the clone between the engine's check and its command, or write the node user's git config or `PATH`. The spec says so (§7.12); such a project should use the engine's own clone, and an elevation is refused for it |
| An unsandboxed agent of another project on the same node (or one the person starts there outside the board) writes a sandboxed project's clone, worktrees, the person's checkout used as its `clone`, the node user's global git config or the `PATH`, or reads the environment of the engine's `git push` there | Not protected: a project's sandbox holds only its own runs, and nodes are shared, so an unsandboxed agent of any project voids the sandbox's guarantees for every project on its node. The engine refuses nothing for it (a project is judged by its own profiles); config validation warns, and the project's settings, the ticket's Details and the `elevation` item name the node, the other project and its unsandboxed profile. To keep the guarantees, every project on the node uses sandboxed profiles, or the others use another node (§7.12) |
| A sandboxed implementer's code runs outside the sandbox through a later unsandboxed run: a review run (or a planning or chat run) with `sandbox = "none"` runs its tests, scripts or a `postinstall`, which write the clone's hooks, the person's checkout or `~/.local/bin`, or push with the node's SSH agent | Not protected by the implementer's sandbox. A project counts as running unsandboxed when any profile that runs its code (implementer, each `dispatch` and `review` effect's, `planner`, `chat`) has `sandbox = "none"`: every elevation on it is refused, it can't pre-approve `git_push`, `skills` or `secrets` sets, and validation and the views (project settings, ticket Details, `elevation` item) say which profile runs unsandboxed (§7.12) |
| A sandboxed agent plants code in a folder a set lets it write (a package cache, a folder on the `PATH`) that runs later outside the sandbox | Validation refuses `write` entries for the home folder, `~/.ssh`, `~/.config`, `~/.local/bin`, shell startup files, clones and the board's own folders; every other `write` folder is shown as "shared with the node" where the person sets, pre-approves or signs off the set (§7.12) |
| An elevated set runs without a sandbox to hold it, or a later unsandboxed run of the same code undoes it | On a project any of whose code-running profiles has `sandbox = "none"` an elevation can't be approved; runs without a sandbox show their default and pre-approved sets as unenforced; only omac enforces a set. A project whose node another project's unsandboxed agents share can still approve one: the run's sandbox holds the run, and the `elevation` item names the node, the project and the profile that can undo its work around it (§7.12) |
| A client gets wider access than needed | Clients only need the API; SSH access to workers (native path) is optional and set up explicitly by the person |

---

## 16. Non-functional requirements

| Id | Requirement |
|---|---|
| N1 | Handles at least 50 projects and 5,000 tickets with API responses under 50 ms (p95) on the local host. |
| N2 | The pulse and inbox reflect a change within 2 s. |
| N3 | Mods follow Herdr's theme (light and dark) and use native animation (`.frames`, `.loop`), never redraw timers. |
| N4 | The engine survives restarts without losing runs (reconciliation, §7.8) or schedules (§10). |
| N5 | The engine's memory use stays under 200 MB at N1's size: its settled resident memory, measured after the benchmark's requests once the engine has been idle for a moment and taken full garbage collections. Its peak is reported for information. |
| N6 | All state is plain files a person can read, edit and back up. |
| N7 | macOS and Linux are supported for the control and worker nodes. |
| N8 | The web board works in current Safari, Chrome and Firefox, on desktop and on phones from 360 px wide. |
| N9 | Web board pages show live data within 2 s of a change, like the mods (N2). |
| N10 | A self-update (§4.6) ends no agent run, and the API is back within 30 s of the switch on a data folder of N1's size without migrations. |

---

## 17. Open questions

| Id | Question | Proposal |
|---|---|---|
| Q1 | Default integration mode when a ticket is done | **Answered** (2026-12-09): `pr`, a pull request that follows the ticket, `done` once merged (§8.5, D95) |
| Q2 | omac details | **Answered** by spike S4: task via `send`; a model option in omac-herdr and a `board-bridge` omac skill are needed (§7.9) |
| Q3 | Do `herdr.space`/`herdr.tab` labels create spaces and tabs in the app? | **Yes** (spike S2); the board mod renames them (§7.6) |
| Q4 | Can mods stream? | **No** streaming `fetch`; long poll ≤ 20 s and WebSocket instead (spike S1, §13.1) |
| Q5 | Should review runs count against a node's `max_agents`? | Yes |
| Q6 | Can a laptop's core reach a worker through the control node's core? | **Answered** (spike S6): relaying covers read, send and attach on known addresses only, so the native path uses `ProxyJump`, which works fully, Herdr app included, given key login to the control node. |
| Q7 | On GitHub the board's App opens the pull requests, so it is their author, and GitHub lets no author approve or request changes on its own pull request. Who posts the board's approvals and change requests? | **Answered** (2026-12-11): the proposal. The App opens the pull requests; the agent's reviews are the App's comment reviews, whose first line is the verdict; the person's decisions are posted as the person with an optional token of theirs (`person_token_file`), and as the App's comment reviews without one, an approval a branch rule asks for then being given on GitHub (§8.5). Opening pull requests with the person's token instead was turned down, so they keep coming from the App (D118) |
| Q8 | How does omac-herdr choose omac's sandbox profile for one start? | **Checked in M16.4 (#204), upstream part proposed, not released:** `omac-herdr start --sandbox-profile <name>`, passed on as `omac start --profile <name>`, which uses `sandbox-profiles/<name>.json` in omac's config folder for that start only, and doesn't start when the file is missing or invalid, without a sandbox, or with a launch command that isn't omac's own sandbox. The harness's own folders and other flags of the person's launch command still apply, so the engine checks both (§7.12). omac's part is omac pull request 642; omac-herdr's is a pull request too (its `sandbox-profile` branch). The engine refuses an omac run on a node where either lacks its option (§7.9). **M16.4 waits for both:** its work is built and reviewed, and is merged only once omac and omac-herdr both have the option, or when the person decides otherwise. Checked with omac 0.16 on Linux: its filtered network with the prompt off denies every other host, on every port of the ones it allows, and an empty list allows all; it can't allow creating one named file; it can deny a path inside a folder it allows on Linux (on macOS not, by its source; not run there); it can't allow creating files without replacing them. §7.12 has the engine's fallback for each: checking the branch's head, checking the worktree's files before each command, and hashing the base tree, each a check before use whose race with the clone's other live runs is an accepted risk |
