# Herdr Project Dashboard: End-to-end checklist

| | |
|---|---|
| Status | Draft |
| Date | 2026-11-30 |
| Specification | [spec.md](spec.md) |
| Plan | [implementation-plan.md](implementation-plan.md) §3, §4 |

Automated tests (`bun test`, Playwright) cover the rules. This checklist
covers what they can't: real herdr-core, real agents, the Herdr app, other
nodes and a real phone. It is run by hand before a milestone's tag
(plan §6), on a scratch project, never on a real one.

Every item comes from the milestone's **Done when** in the plan and checks
behaviour the spec defines. The reference in brackets after an item (for
example `[M5-c]`) names the clause it checks; the [coverage
table](#coverage) at the end maps every clause to its items.
[`test/docs/e2e.test.ts`](../test/docs/e2e.test.ts) checks that mapping
against plan §3.

---

## 1. How to run it

1. Build the commit to be tagged and install it on every node the milestone
   needs (§2).
2. Set up a fresh scratch data folder and project (§3). Don't reuse one from
   an earlier run.
3. Copy the milestone's section into the pull request that closes the
   milestone and tick the items as they pass. Note the date, the commit, the
   nodes and the agents used.
4. A failed item blocks the tag. Open an issue, link it in that pull
   request, and run the whole section again after the fix.
5. Visual items (`herdr-app shot`, phone screenshots) attach the pictures to
   that pull request.

Milestones are cumulative: a later milestone's run doesn't repeat earlier
sections, but a change that touches an earlier area runs that section too.
Every section sets the configuration its items depend on, so it gives the
same result when re-run after later milestones.

## 2. Setups

The checklists use these setups. Host names are neutral examples (D30);
use your own nodes.

| Setup | Nodes and roles | Needs |
|---|---|---|
| **S: single node** | `laptop`: control, worker, client. Engine on `127.0.0.1:7317`. | herdr-core, `git`, the `board` CLI |
| **A: single node with the app** | As S | plus the Herdr app with the mods installed (`board mods install`, plan M3) |
| **W: control and worker** | `laptop`: control and client. `gpu-box`: worker, added on the laptop with `hc machine add gpu-box`. The engine binds to the laptop's Tailscale address, so `gpu-box` reaches the API for `board submit` (spec §4.3, §13.1). | As A, plus herdr-core on `gpu-box`, SSH with a key from `laptop` to `gpu-box`, and Tailscale on both |
| **C: separate control** | `homelab`: control and worker; the engine started there by hand with `board engine start`, bound to `homelab`'s Tailscale address (spec §13.1). `gpu-box`: worker, added on `homelab` with `hc machine add gpu-box`; it reaches the API for `board submit`. `laptop`: client only, with the Herdr app and the mods; its `client.toml` points at the engine (spec §12.4), and it has a copy of the human token. At the start, `laptop` knows neither `gpu-box` as a herdr-core machine nor an SSH entry for it. | herdr-core on all three; SSH with a key from `laptop` to `homelab` and from `homelab` to `gpu-box`; the person's key accepted on `gpu-box` (for the native path, spec §7.10); Tailscale on all three |
| **R: remote control** | `homelab`: control and worker, always on. `gpu-box`: worker, reachable from `homelab` only. `laptop`: client only. `phone`: client only (M11). | herdr-core on `homelab` and `gpu-box`; SSH with a key from `laptop` to `homelab` and from `homelab` to `gpu-box`; lingering on `homelab` (Linux); a private network between all of them (Tailscale, or a LAN with a TLS certificate, spec §13.1) |
| **O: omac** | As W, with omac and omac-herdr on the worker | `board-bridge` installed on the worker; an omac model for each profile |

**Workers:** every node that runs agents (the `worker` role, the control
node too when it has it) needs, besides herdr-core (spec §4.3):

- `hc` on the non-interactive SSH `PATH` (herdr-core puts it in
  `~/.local/bin`, which Ubuntu adds for login shells only: put
  `export PATH="$HOME/.local/bin:$PATH"` at the top of `~/.bashrc`);

- the `board` CLI on the **non-interactive** `PATH` that herdr-core runs
  agents with (`board nodes setup --on <worker>` installs it to
  `~/.local/bin/board` and says whether that folder is on it);
- a git identity (`git config --global user.name` and `user.email`), or
  `[nodes.<name>] git_author = "Name <email>"` in the engine's config;
- the coding agent logged in, and trusting the folders under
  `worktree_root` (or the agent stops at its trust question);
- the clock in sync (NTP), for agents on AWS-signed connections (Amazon
  Bedrock);
- a way to the engine's API (`public_url` or the node's `engine_url`).

`board nodes add <worker>` checks and fixes these with your yes, and
`board doctor` reports what is still missing (spec §4.7).
`board engine status` lists workers that aren't ready, and the engine
starts no run on them until they are.

The control node's herdr-core can list, read and type into every terminal
of the worker's user, not only agent runs; on a personal computer, the
agents run under a dedicated user (spec §4.3). On setup R, the engine on
`homelab` is restarted after a config change with
`~/.local/bin/board-engine-start` there (spec §4.5).

**Agents:** a real coding agent CLI (for example `claude`) for each profile
the milestone uses (implementer, reviewer, planner), configured in
`~/.config/herdr-board/config.toml` (spec §12.1). Where the checklist asks
for two different models, the implementer and reviewer profiles use
different ones. M6 also uses a scripted implementer (§5).

**Phone:** a phone on the same private network as the control node, with a
current mobile browser (M11 only).

## 3. Scratch project

Unless a section says otherwise, each run starts with:

```sh
board init                        # fresh data folder
board engine start                # first start: writes the human token
board project add scratch --name "Scratch" --key-prefix SCR \
  --repo <a throwaway git repository> --base-branch main
```

The throwaway repository has a small program and a test command, so agents
have something to change and reviewers something to run. Keep a tag of its
initial state to reset it between runs.

Then set in `projects/scratch/project.toml` (spec §12.2), so that no step
depends on a default:

```toml
[integrate]
mode = "none"                     # sections that test integration change it

[review]
human = "always"                  # sections that test the policy change it
max_rounds = 3
```

Each section's **Setup** line lists any other setting its items depend on.

The spec names the commands (§13.4) but not all their options; the options
above and in the checklists are illustrative. Use the ones the CLI has when
the milestone is run.

## 4. Seeded data

Some states can't be reached by a person alone. A person creates tickets in
`todo` only; `triage` is entered when an agent discovers a ticket, and
`agent_review`, `human_review` and `done` (from review) through agent and
system transitions (spec §6.4). Before agents exist (M5), items that need
tickets in those states use a **seeded data folder**: ticket files written
in advance with the wanted `status`, and so the matching inbox items, which
the engine derives from ticket state (plan M1, `core/inbox`).

A seed is put in place in one of two ways, both allowed by the spec:
- **Before start:** copy the seeded `projects/scratch/` into a fresh data
  folder, then `board engine start`.
- **While running:** copy a seeded ticket file into
  `projects/scratch/tickets/`. That is a hand edit (spec §5.6): the engine
  picks it up, validates it and commits it with the author `manual`.

The seed used by M2 and M3 holds four tickets of the scratch project. All
of them have `agent: never`, so no run starts for them when the section is
re-run after M5 (spec §7.1):

| Ticket | `status` | Gives | M2 | M3 |
|---|---|---|---|---|
| `SCR-90` | `triage` | a `triage` inbox item | copied in while running | in place before start |
| `SCR-91` | `human_review` | a `human_review` inbox item | copied in while running | in place before start |
| `SCR-92` | `human_review` | a `human_review` inbox item | copied in while running | copied in while running |
| `SCR-93` | `triage` | a `triage` inbox item | copied in while running | copied in while running |

Where the seed files live (for example under `test/fixtures/`) is up to the
pull request that needs them first; the names here are illustrative.

**Inbox items and toasts.** Entering a state with the `notify` effect
(`triage`, `human_review` in the default workflow) always raises an inbox
item. A toast is shown only for new items of the kinds listed in spec §3.2
(`human_review`, `agent_blocked`, `agent_stopped`, `review_exhausted`,
`due`, `pr_closed`, `pr_blocked`); the others, such as `triage` and `draft`, are only counted (D32).

## 5. Scripted implementer

A real agent may not make the mistake a check needs. Where a section needs a
**seeded faulty change**, it uses a scripted implementer: a small script set
as the implementer profile's `argv` in `project.toml` (spec §12.1, §12.2),
with `task = "argv"`. It ignores the task argument and uses the run's
environment (`BOARD_TICKET`, `BOARD_TOKEN`, `BOARD_URL`, spec §7.6):

- **First run** (the branch `board/<KEY>` has no commit beyond the base):
  apply a prepared patch that breaks the repository's test, commit it, and
  run `board submit "$BOARD_TICKET" --summary "seeded fault"`.
- **Rework run** (the branch already has that commit; a rework run reuses
  the worktree and branch, spec §7.5): apply the fixing patch, commit, and
  submit again.
- With `FAULT_ONLY=1` set through its `argv` (for example
  `["env", "FAULT_ONLY=1", "seeded-implementer"]`), it applies the breaking
  patch every time.

Where the script lives is up to the M6 pull request; the name
`seeded-implementer` is illustrative.

---

## M2: Engine (read/write), API and CLI

> **Done when:** (a) a test project can be created and its tickets moved
> through the default workflow with the CLI; (b) editing a ticket file by
> hand is picked up and committed; (c) API p95 under 50 ms with a
> 5,000-ticket fixture.

**Setup:** S. No agents. Every ticket created here gets `agent: never`, so
no run starts when the section is re-run after M5 (spec §7.1). For the items
marked *seed*, `SCR-90` to `SCR-93` from §4 are copied into the running
engine's tickets folder after `SCR-1` to `SCR-5` exist (a hand edit, §4), so
the seed doesn't disturb the key counter.

- [ ] `board init` creates the data folder as a git repository (spec §5.1).
      `[M2-a]`
- [ ] `board engine start` runs the engine as a kept herdr-core terminal
      named `board-engine` (visible in `hc ls`) and, on this first start,
      writes `~/.config/herdr-board/token` with mode `0600` (spec §13.2);
      `board engine status` reports it running; `GET /v1/health` answers
      with the version and no problems. `[M2-a]`
- [ ] `board project add` creates `projects/scratch/` with `project.toml`;
      `board workflow show scratch` prints the default workflow and
      `board workflow validate scratch` passes. `[M2-a]`
- [ ] `board ticket new` creates `SCR-1`, `SCR-2` and `SCR-3` in `todo`
      with consecutive keys; `board ticket list` and `board ticket show SCR-1`
      show them, also with `--json`. `[M2-a]`
- [ ] `board ticket move` takes `SCR-1` along the human path of the default
      workflow: `todo` → `refined` → `in_progress`. No run starts (the
      `dispatch` effect applies only when an agent or the dispatcher enters
      `in_progress`, spec §6.4). `[M2-a]`
- [ ] `board ticket move SCR-2 cancelled` from `todo` works; `SCR-3` is moved
      to `refined` and then to `cancelled`. `[M2-a]`
- [ ] With a new `SCR-4` that depends on the open `SCR-5`, moving `SCR-4`
      from `refined` to `in_progress` is refused with `guard_failed` naming
      `deps_done` (spec §13.3). `[M2-a]`
- [ ] Moves the default workflow forbids for a person are refused with the
      reason, and the ticket file is unchanged: `SCR-5` `todo` → `done` (no
      such transition), `SCR-1` `in_progress` → `agent_review` (agent only,
      `has_submission`), and `SCR-1` `in_progress` → `cancelled` (no such
      transition). `[M2-a]`
- [ ] *Seed:* right after the copy, `board inbox` lists `human_review`
      items for `SCR-91` and `SCR-92` above `triage` items for `SCR-90` and
      `SCR-93` (spec §11). `[M2-a]`
- [ ] *Seed:* these human moves work: `SCR-90` `triage` → `todo` (accept),
      `SCR-93` `triage` → `cancelled`, `SCR-91` `human_review` → `done`
      (approve; with `mode = "none"` the integration leaves everything as
      it is), `SCR-92` `human_review` → `in_progress` (request changes), and
      `SCR-91` `done` → `in_progress` (reopen). Together with the items
      above, every human transition of the default workflow has been taken,
      and `board inbox` is empty. `[M2-a]`
- [ ] `board ticket edit` changes the title and body of `SCR-5`;
      `board ticket show SCR-5` and the file show the new values. `[M2-a]`
- [ ] The data folder's `git log` has the changes above, at most one commit
      per `commit_interval`, each message listing the tickets and who
      changed them (`human`, spec §5.6). `[M2-a]` `[M2-b]`
- [ ] Editing `SCR-2`'s file in a text editor (title and body) is picked up:
      `board ticket show SCR-2` shows the new values without restarting the
      engine, and a commit with the author `manual` follows within
      `commit_interval` (spec §5.6). `[M2-b]`
- [ ] A hand edit that breaks the front matter is reported in
      `GET /v1/health` as an invalid file, the engine keeps running, and
      fixing the file clears the problem. `[M2-b]`
- [ ] With a data folder of 5,000 tickets, a load run against the API
      reports p95 under 50 ms for the read endpoints the views use (pulse,
      inbox, board, ticket, transitions) and for a transition. Note the
      machine, the tool and the numbers in the pull request. The fixture and
      the load tool are whatever the M2 pull request for this clause adds;
      none is specified yet, so their names are left open here. `[M2-c]`

## M3: Pulse and inbox mods

> **Done when:** (a) `herdr-app check` passes for both mods; (b) changing a
> ticket with the CLI updates pulse and inbox within 2 s; (c) the drawer
> looks right in light and dark themes (checked with `herdr-app shot`).

**Setup:** A. No agents. The seed from §4 in place before start
(`SCR-90` and `SCR-91`; `SCR-92` and `SCR-93` kept back), and a second
scratch project with a few `todo` tickets with `agent: never`, so the pulse
has two rows.

- [ ] `herdr-app check` passes on the `board-pulse` and `board-inbox` mod
      folders. `[M3-a]`
- [ ] The pulse drawer peeks from the tab area with one row per project;
      clicking `⚑` opens the inbox filtered to the project (spec §3.1).
      Clicking a row opens the project's board, which arrives in M4, so
      that click is checked there. `[M3-b]`
- [ ] The inbox shows `SCR-91` (`human_review`) above `SCR-90` (`triage`);
      the Dock badge and the scratch project's `⚑` show 2. `[M3-b]`
- [ ] With a stopwatch: `board ticket move SCR-91 done` with the CLI
      removes its inbox item and updates the pulse row (progress, `⚑`) and
      the Dock badge within 2 s. `[M3-b]`
- [ ] With a stopwatch: `board ticket move SCR-90 todo` removes its inbox
      item within 2 s; `board ticket move` of a `todo` ticket to `refined`
      and then to `cancelled` updates its pulse row within 2 s each time.
      `[M3-b]`
- [ ] *Seed, while running:* copying `SCR-92` (`human_review`) into the
      tickets folder adds a `human_review` inbox item within 2 s, at the top,
      **with** a toast; clicking the toast opens the ticket (spec §3.2).
      `[M3-b]`
- [ ] *Seed, while running:* copying `SCR-93` (`triage`) adds a `triage`
      inbox item within 2 s and raises the counts, **without** a toast
      (spec §3.2, D32). `[M3-b]`
- [ ] **Open** on an inbox item opens the ticket (read-only until M4,
      plan M3). `[M3-b]`
- [ ] `herdr-app shot` of the open and the peeking drawer in the light theme
      and in the dark theme: text readable, colours from the theme, nothing
      clipped. Screenshots attached. `[M3-c]`

## M4: Board and ticket mods

> **Done when:** (a) a 300-ticket project scrolls smoothly; (b) every card
> move is validated by the engine; (c) editing in the dialog round-trips to
> the file.

**Setup:** A. No agents. A project of 300 tickets (epics with child tickets
and dependencies, all with `agent: never`) plus the small scratch project.
Like the M2 fixture, the 300-ticket data folder is whatever the M4 pull
request adds; the spec doesn't name one.

- [ ] `herdr-app check` passes on the `board-view` and `board-ticket` mod
      folders. `[M4-a]`
- [ ] Clicking the 300-ticket project's row in the pulse drawer opens its
      board (spec §3.1). `[M4-a]`
- [ ] The board for the 300-ticket project opens as a tab, shows columns
      from the effective workflow (`triage` collapsed, `cancelled` left out)
      and a swimlane per parent, and scrolls columns and lanes without
      visible stutter; collapsing lanes and the filter work. `[M4-a]`
- [ ] While dragging a card, the drop targets the engine doesn't allow
      (`GET /v1/tickets/:key/transitions`) are dimmed (spec §3.1). `[M4-b]`
- [ ] Dropping a card on an allowed column moves it; `board ticket show`
      confirms the new status. `[M4-b]`
- [ ] Adding an open dependency to a `refined` ticket with
      `board ticket edit` while the board is open, then dropping that card
      on In progress, makes the card spring back with a toast giving the
      engine's reason (`deps_done`). `[M4-b]`
- [ ] Blocked cards are dimmed and the cards inside a cell are in dispatch
      order (spec §7.2). `[M4-b]`
- [ ] In the ticket dialog's Details tab, editing the title, labels, risk
      and `due` and, in the markdown body, a line under `## Acceptance
      criteria`, then saving, changes the ticket file to exactly those
      values; a commit follows. `[M4-c]`
- [ ] After `board ticket edit` adds a dependency to the ticket, the
      Dependencies tab shows it in the graph with its state (the tab only
      shows dependencies, spec §3.1). `[M4-c]`
- [ ] After moving the card twice, the History tab lists both status
      changes with who made them and when. `[M4-c]`

## M5: Agent dispatch

> **Done when:** (a) with the fake hc, a ticket goes from Refined to Agent
> review end to end; (b) with real hc, an agent on the control node and one
> on a worker node each complete a small ticket; (c) from the laptop, "Go to
> agent" reaches the worker's agent natively after `board nodes connect`,
> and through `board attach` without it; (d) killing the engine during a run
> and starting it again recovers the run.

**Setup:** C for the real-hc items: control and worker `homelab`, worker
`gpu-box`, client `laptop`, with an implementer profile on `homelab`. The
scratch project has a clone on both workers (`[nodes.self]` and
`[nodes.gpu-box]` in `project.toml`), no `default_node`, and
`max_agents = 3`. M5-c is about a client that is not the control node
(spec §7.10). Before the `[M5-c]` items, check that `laptop` doesn't know
`gpu-box` (`hc machine ls`, `~/.ssh/config`); remove it if it does.

- [ ] The integration test for (a) passes in CI on the commit being tagged
      (link the run). `[M5-a]`
- [ ] `GET /v1/nodes` and the pulse show both nodes reachable; stopping
      `gpu-box`'s SSH makes it unreachable in `/v1/health`, the pulse and on
      affected cards (spec §4.3), and it is reachable again when SSH is
      back. `[M5-b]`
- [ ] A small ticket without a `node:` label, moved to Refined, starts an
      agent on the control node `homelab` (the global `default_node` is
      `self`, spec §7.3): a worktree on `board/SCR-n` is prepared, the
      terminal carries the `board.*` and `herdr.*` labels (spec §7.6), and
      the board on `laptop` shows `●`. `[M5-b]`
- [ ] The agent finishes and calls `board submit`; the ticket moves from
      `in_progress` to `agent_review` with actor `agent`. `[M5-b]`
- [ ] A second small ticket with `node:gpu-box` runs on the worker and
      reaches `agent_review` the same way. `[M5-b]`
- [ ] With `max_agents = 1` in `project.toml`, a refined ticket stays in
      Refined while another implementation run of the project is working,
      and starts once that run has ended (spec §7.4). `[M5-b]`
- [ ] While the worker's agent runs, double-clicking its `●` card ("Go to
      agent") opens a pane with `board attach SCR-n --run <id>` and suggests
      `board nodes connect`; typing into the pane reaches the agent,
      `ctrl+\` detaches. `[M5-c]`
- [ ] `board attach SCR-n` in a plain terminal on the laptop shows the
      recent history, then the live screen, and accepts input. `[M5-c]`
- [ ] On `laptop`, `board nodes connect` checks key login to `homelab`,
      prints the SSH entry for `gpu-box` with `ProxyJump homelab`, asks
      before changing anything, and runs `hc machine add gpu-box` after
      confirmation. `[M5-c]`
- [ ] After that, "Go to agent" focuses the agent's terminal natively in the
      Herdr app (`agent.focus`: sidebar, live status, keyboard input).
      `[M5-c]`
- [ ] Each attach session appears in the engine's log (client, run, when,
      how long), without terminal content. `[M5-c]`
- [ ] During a run, kill the engine's terminal (`hc kill`). The agent keeps
      running. `board engine start` again: the run is reconciled, the card
      still shows `●`, and the agent's later `board submit` is accepted.
      `[M5-d]`
- [ ] Kill the engine, end the agent's terminal while it is down, start the
      engine: the run becomes `failed`, the ticket stays in `in_progress`,
      and an `agent_stopped` inbox item offers **restart**, which starts a
      new run (spec §7.8). `[M5-d]`
- [ ] Let an agent end its turn with a question in plain text and wait for
      the stop grace: its `agent_stopped` item says it may have asked
      something and has **Go to agent**. Answer it there: the run is
      `working` again, the item goes, and its `board submit` is accepted.
      Do it once from `laptop` without `board nodes connect`, where Go to
      agent attaches through the engine. `[M5-d]`

## M6: Review loop

> **Done when:** (a) a seeded faulty change is rejected and fixed in a second
> round; (b) a low-risk change closes by itself under policy `risk`; (c)
> approving merges as configured; (d) on a real GitHub repository, a
> ticket's pull request goes from draft to merged with the reviews on it,
> and the ticket reaches `done` only once it merged; (e) a failing required
> check and a pull request closed by hand are followed.

**Setup:** A, with a real reviewer profile. The scratch repository has a
test, and every ticket here has the acceptance criterion "the test command
passes". Settings per part, in `project.toml`:

| Items | `[agents.implementer]` | `[review]` | `[integrate] mode` |
|---|---|---|---|
| M6-a | scripted (§5), `task = "argv"` | `human = "always"`, `max_rounds = 3`, then `max_rounds = 1` | `"none"` |
| M6-b | real agent, on a different model from the reviewer | `human = "risk"`, `max_rounds = 3` | `"none"` |
| M6-c | real agent, on a different model from the reviewer | `human = "always"`, `max_rounds = 3` | `"merge"`, then `"merge"` with `push_base = true`, then `"none"` |
| M6-d, M6-e | real agent, on a different model from the reviewer | `human = "always"`, `max_rounds = 3` | `"pr"`, `merge_method = "squash"`, `max_fix_runs = 1` (see [Pull request lifecycle](#pull-request-lifecycle)) |

- [ ] A ticket implemented by the scripted implementer is submitted with
      the seeded fault; a review run starts in a separate worktree at the
      submitted commit. `[M6-a]`
- [ ] End a reviewer's terminal during a review (`hc kill`): its
      `agent_stopped` item offers **Restart**, also with `board run restart
      <KEY>`, and the new run's review moves the ticket on. `[M6-a]`
- [ ] The reviewer rejects with findings (or passes with the criterion
      unmet, which the engine turns into `reject`, spec §8.2);
      `round-1.json` is stored; the ticket goes back to `in_progress` and a
      rework run starts in the same worktree, its `.board/ticket.md`
      containing the findings. `[M6-a]`
- [ ] The rework run applies the fix and submits; round 2 passes;
      `round-2.json` is stored and the ticket goes to `human_review`.
      `[M6-a]`
- [ ] With `max_rounds = 1` and the scripted implementer with
      `FAULT_ONLY=1`, a second ticket is rejected in round 1 and goes to
      `human_review` with a `review_exhausted` inbox item and a toast.
      `[M6-a]`
- [ ] Under `human = "risk"`, a ticket with `risk: low` that fixes a typo in
      a comment passes review with risk `low` and goes to `done` with an
      `auto_done` inbox item; moving it back to `in_progress` (reopen)
      works. `[M6-b]`
- [ ] Under `human = "risk"`, a ticket with `risk: high` that passes review
      goes to `human_review` (`low_risk` needs the ticket's own risk to be
      no higher than `low`, spec §6.3). `[M6-b]`
- [ ] For a ticket in `human_review`, the Review tab shows the latest round
      first: verdict, risk, findings by severity, the criteria checklist,
      then a button that opens the diff (spec §3.1). `[M6-c]`
- [ ] **Request changes** with a comment moves the ticket to `in_progress`
      and starts a rework run whose task includes the comment. `[M6-c]`
- [ ] With `mode = "merge"`, **Approve** squash-merges `board/SCR-n` into
      `main` in the project clone on the run's node, with the ticket key and
      title as the commit message; the ticket passes through `merging` to
      `done` at once. `[M6-c]`
- [ ] With `mode = "merge"`, a ticket whose change conflicts with a commit
      made on `main` in that clone while it waited stays in `human_review`
      after **Approve**, with an inbox item. `[M6-c]`
- [ ] With `mode = "merge"` and `push_base = true`, **Approve** also pushes
      the squash commit to `main` on the remote. With `mode = "none"`,
      **Approve** leaves the branch as it is. `[M6-c]`
- [ ] A project whose `project.toml` still says `mode = "push"` is
      reported invalid, the message naming `pr`; one in `pr` mode whose
      remote isn't on GitHub shows that it works as `none`, and why, on
      the board's toolbar and in `board doctor`. `[M6-c]`

### Pull request lifecycle

**Setup:** W, so pushes come from a worker. The scratch repository is a
throwaway repository on GitHub, with a branch rule on `main` that requires
one check (a CI job running the test command) and allows auto-merge and
squash merging. The CI job fails while the repository variable `FAIL_CI`
is set, so a check can fail whatever the change. The board's GitHub App (spec §8.6) is created, installed on
that repository only, with Contents, Pull requests and Checks (read and
write), Metadata and Actions (read); `[github]` in the engine's
`config.toml` has its `app_id` and `private_key_file`, and no
`person_token_file` unless an item says so. `project.toml` as in the table
above, `repo` the repository's address.

- [ ] Before the first run, `board doctor` confirms the App's key reads
      (mode `0600`) and the App is installed on the scratch repository with
      the permissions it needs; removing Pull requests (write) makes it say
      which permission is missing. `[M6-d]`
- [ ] With `main` in the project clone on the worker reset one commit
      behind GitHub's `main`, a new ticket's worktree starts at
      `origin/main` (its first commit's parent is GitHub's head of `main`).
      With the worker's network to GitHub cut, the next new ticket's run
      fails its preparation, its `agent_stopped` item naming the remote.
      `[M6-d]`
- [ ] At the first submission, `board/SCR-n` appears on GitHub and a
      **draft** pull request opens, authored by the App, titled
      `SCR-n: <title>`, its body holding the ticket, the acceptance
      criteria and the run's summary. No token appears in the agent's
      environment (`env` in its terminal), in the worktree's git config or
      in the clone's files. `[M6-d]`
- [ ] The agent review is posted on the pull request at the submitted
      commit: its verdict first, the criteria and findings in the body, and
      an inline comment on the line a finding names. After a rejected round
      and a rework run, the same pull request has the new commit and a
      second review. `[M6-d]`
- [ ] When the ticket enters `human_review`, the pull request turns
      **ready for review**. The card, the ticket dialog's Details and the
      web Ticket page show its link, `ready`, its check's state and its
      merge state, and follow a change within the poll interval.
      `[M6-d]`
- [ ] **Approve** moves the ticket to `merging` (card `⧗`), posts the
      decision on the pull request and turns on auto-merge with squash.
      The ticket stays in `merging` until GitHub merges the pull request
      once the check passes, then moves to `done` by itself; `main` on
      GitHub has one squash commit `SCR-n: <title>`. With a
      `person_token_file`, the decision is an approval by the person's
      account. `[M6-d]`
- [ ] A ticket whose pull request is merged by hand on GitHub while it is
      in `human_review` moves to `done` at the next poll. `[M6-e]`
- [ ] With `FAIL_CI` set, a ticket is approved; when the check fails, auto-merge
      is turned off, the ticket goes back to `in_progress` with
      `fix-1.json` stored, and a rework run starts whose `.board/ticket.md`
      holds the failing check's log. Unset `FAIL_CI` while it works: its
      push goes to the same pull request, which goes through review and
      approval again and merges. `[M6-e]`
- [ ] With `FAIL_CI` left set and `max_fix_runs = 1`, the second failing
      check sends the ticket to `human_review` with a `pr_blocked` item
      naming the check, and a toast. `[M6-e]`
- [ ] A ticket approved while its pull request conflicts with a commit
      pushed to `main` on GitHub meanwhile gets a fix run asked to rebase
      onto `origin/main`; its forced push updates the pull request, which
      merges after review and approval. `[M6-e]`
- [ ] A pull request closed on GitHub without merging while its ticket is
      in `merging` sends the ticket to `human_review` with a `pr_closed`
      item and a toast; **Approve** reopens it. **Cancel** on another
      ticket closes its pull request with the comment. A ticket cancelled
      while the engine can't reach GitHub (closing fails, `pr_failed`) whose
      pull request is then merged on GitHub stays `cancelled` once GitHub
      is reachable again, with a `pr_merged` item. `[M6-e]`

## M7: Scheduling

> **Done when:** (a) tests with a fake clock cover each rule; (b) a weekly
> schedule runs end to end with a real agent.

**Setup:** A, with implementer and reviewer profiles. `project.toml` as in
§3 (`human = "always"`, `mode = "none"`). `due_warning` left at its default
of 2 days. The schedule file's front matter (spec §5.5) for the
end-to-end items:

```yaml
cron: "<minute> <hour> * * <today>"   # a few minutes from now
timezone: <a zone other than the host's>
spawn_into: refined
enabled: true
skip_if_open: true
template:
  type: task
  title: "Scheduled check ({{date}})"   # body: a small change
```

- [ ] The fake-clock tests (cron with time zones, `skip_if_open`, one
      catch-up run, `not_before`, `due` warning) pass in CI on the commit
      being tagged (link the run). `[M7-a]`
- [ ] `board schedule` creates the schedule above; the pulse shows it as the
      project's next scheduled run, at the right local time. `[M7-b]`
- [ ] At that time a ticket is created in `refined` from the template, with
      `{{date}}` filled in and `schedule` set; an agent implements it, it is
      reviewed, and it waits in `human_review`. `[M7-b]`
- [ ] While that ticket is still in `human_review`, changing `cron` to the
      next minute skips the run and raises `schedule_skipped`. `[M7-b]`
- [ ] Missed runs: approve the open ticket (so none is open), set
      `cron = "* * * * *"` and `spawn_into = "todo"` (no agent run), stop the
      engine for at least three minutes, and start it. Exactly one ticket is
      created for the missed times; at the following minutes, the runs are
      skipped with `schedule_skipped`, because that ticket is open. `[M7-b]`
- [ ] A `refined` ticket with `not_before` tomorrow shows `⏲ <date>` and
      isn't dispatched. `[M7-b]`
- [ ] A ticket with `due` tomorrow raises a `due` inbox item with a toast and
      shows `⏰`; with `due` yesterday the `⏰` badge is red. `[M7-b]`

## M8: Ticket creation by agents

> **Done when:** (a) a prompt produces an accepted epic with stories and
> tasks and correct dependencies; (b) an agent's discovery lands in triage
> and a duplicate becomes a comment.

**Setup:** A, with planner and implementer profiles. `max_discovered_per_run`
left at its default of 5. An open ticket titled "Fix typo in README", in
`todo` with `agent: never`, exists in the scratch project, so no run picks
it up and it stays open for the duplicate check (spec §7.1, §9.2).

- [ ] `board plan scratch "…"` starts a planning run; its draft appears as a
      `draft` inbox item, without a toast (spec §3.2, D32). `[M8-a]`
- [ ] The draft view shows a tree (epic, stories, tasks) with a checkbox
      per ticket; editing a title and a body, unchecking one ticket and
      removing a dependency work. `[M8-a]`
- [ ] **Accept** creates the checked tickets in `todo`, keeping the
      structure and the dependencies as edited; the board shows the epic's
      lanes and the dependency order. **Discard** on a second draft deletes
      it. `[M8-a]`
- [ ] A ticket whose body asks the implementer to report one named problem
      with `board ticket new --discovered-from <KEY>` (and nothing else)
      gives a new ticket in `triage`, with `discovered_from` set and a
      `triage` inbox item, without a toast (D32). `[M8-b]`
- [ ] A discovery titled "fix typo in readme" becomes a comment on the open
      "Fix typo in README" instead of a new ticket. `[M8-b]`
- [ ] A run asked to report six distinct problems creates five tickets; the
      sixth `board ticket new` is refused. `[M8-b]`

## M9: Workflow editor

> **Done when:** (a) a custom workflow made in the editor validates, saves,
> and drives the board and dispatcher; (b) deleting a state with tickets
> moves them as chosen; (c) invalid edits can't be saved.

**Setup:** A, with an implementer profile. The scratch project uses the
default workflow and has tickets in several states, one of them a leaf in
`refined` with `agent: never` and one leaf in `todo` with `agent: auto`.

- [ ] `herdr-app check` passes on the `board-workflow` mod folder. `[M9-a]`
- [ ] The editor shows the default workflow read-only; **Customise for this
      project** copies it into `projects/scratch/workflow.toml` and makes it
      editable, laid out in columns by category. `[M9-a]`
- [ ] In the editor: remove `agent` from the actors of
      `refined` → `in_progress`; add a state `ready` (category `todo`) with
      transitions `refined` → `ready` (human) and `ready` → `in_progress`
      (agent and human, guards `deps_done`, `not_before_passed`,
      `capacity`). It validates and saves; moved boxes keep their positions
      in `[layout]` after reopening. `[M9-a]`
- [ ] The board shows a Ready column. Moving the `todo` ticket to `refined`
      starts no run (no agent transition leaves `refined`, spec §7.1);
      moving it on to `ready` starts one. `[M9-a]`
- [ ] Move the `refined` ticket with `agent: never` to `ready` (no run
      starts for it). Deleting the `ready` state then asks where that
      ticket goes; after choosing `refined` and saving, the ticket is in
      `refined` and its History says so. `[M9-b]`
- [ ] Adding a state `parked` (category `todo`) with a transition into it
      and none out of it is listed as a problem (no `done` state reachable,
      spec §6.4) and marked on the canvas, and Save is disabled. `[M9-c]`
- [ ] Setting a `dispatch` effect with the profile `nobody` (not defined) is
      listed and marked the same way, and Save stays disabled. `[M9-c]`
- [ ] A `PUT /v1/projects/scratch/workflow` with a transition to a state
      that doesn't exist is refused by the engine, and `workflow.toml` is
      unchanged. `[M9-c]`

## M10: Remote control node

> **Done when:** (a) a single-node setup is moved to another node with
> `board engine move`; (b) with the laptop closed, a scheduled ticket runs
> on a worker, is reviewed, and waits for approval; (c) after rebooting the
> control node the engine comes back and reconciles its runs.

**Setup:** start from S on `laptop` with some tickets and history, then R
(`homelab` control and worker, `gpu-box` worker). Implementer and reviewer
profiles configured on `homelab`. `project.toml` as in §3
(`human = "always"`, `mode = "none"`) with a clone on `gpu-box`.

- [ ] The release build has engine binaries for Linux x64, Linux arm64 and
      macOS arm64 (plan M10); the one for `homelab` runs there. `[M10-a]`
- [ ] `board engine install --on homelab` copies the binary to
      `~/.local/bin/board-engine`, checks herdr-core and lingering, creates
      the global config, starts the engine as a kept terminal, adds the
      startup entry, prints the human token once and writes `client.toml`
      on the laptop (spec §4.5). `[M10-a]`
- [ ] The same `board engine install --on homelab --bind …` run again
      succeeds and changes nothing. With an invalid setting in `homelab`'s
      config, `~/.local/bin/board-engine-start` there prints the engine's
      error and exits with 1; with it fixed, it prints the engine's
      "listening on" line. On the laptop, `board engine status` says the
      engine runs on `homelab` (spec §4.5). `[M10-a]`
- [ ] Right after that, as spec §4.5 describes, `board engine move --to
      homelab` stops the local engine, copies the data folder to `homelab`
      (git history intact), starts the engine there and updates
      `client.toml`; `board ticket list` on the laptop shows the same
      tickets as before. The spec doesn't say what `move` does when the
      target already runs an engine (the one `install` started, with its
      own data folder and lock, spec §5.6). Record what happens in the pull
      request; if `move` fails or the laptop's tickets don't arrive, the
      item fails and an issue is opened to settle it in the spec.
      `[M10-a]`
- [ ] The engine refuses to start on a public bind address (without
      `allow_public_bind`) and with plain HTTP on a private address outside
      `100.64.0.0/10`, and serves HTTPS with `tls_cert` and `tls_key`
      (spec §13.1). `[M10-a]`
- [ ] Before `gpu-box` has `board`, `board engine status` lists it as not
      ready ("board isn't on the PATH …") and a ticket labelled
      `node:gpu-box` waits with a "node not ready" inbox item. `board nodes
      setup --on gpu-box` from the laptop (through the SSH entry `board
      nodes connect` added) installs `board` built for `gpu-box`'s platform
      and reports its `PATH` and git identity; once both are fixed, the next
      node check finds it ready and the ticket starts there (spec §4.3).
      `[M10-b]`
- [ ] **Guided setup** (spec §4.7), from a fresh cloud VM (`server`,
      reached from the laptop only over SSH, for example through AWS SSM;
      no inbound port but SSH) and a fresh laptop: `board setup --engine
      server --reach tunnel` shows the tunnel key it makes, the
      restricted key line, the first login (which adds the server's host
      key to `known_hosts`) and the tunnel unit before making them,
      installs the engine there and writes `client.toml`; `board engine
      status` works on the laptop (a fresh engine has no project for
      `board ticket list`). Then on the laptop `board nodes add
      laptop --tunnel`, and from the laptop `board nodes add gpu-box --ssh
      gpu-box --tunnel` for a worker behind NAT: each shows and asks
      before changing `~/.bashrc`, making the tunnel key, `authorized_keys`
      (both sides), `known_hosts` (both sides), the tunnel unit, `hc
      machine add` and the engine's config, and restarts the engine; the
      two workers' tunnels use different ports. Answering no to one prints
      the step to do by hand; a no to a tunnel step (its key, say) leaves
      `hc machine add`, the engine's config and the restart to do (and, in
      `board setup`, the engine install) instead of offering them. A
      `[nodes.<name>]` and herdr-core machine written before without a
      tunnel are shown with what they would become, and replaced only with
      a yes. `board doctor` then
      shows every node ready;
      record the steps, and anything done by hand, below this item.
      `[M10-b]`

      **Run on 2026-12-14** (#242): `server` and `gpu-box` were fresh
      Ubuntu 26.04 arm64 cloud VMs with no inbound port, reached only over
      SSH through AWS SSM; the laptop was a fresh Ubuntu VM (systemd) on a
      Mac. Done by hand first: Bun, the AWS CLI and its Session Manager
      plugin, an SSO login and a checkout on the laptop; herdr-core on
      `server` and `gpu-box` (`hc machine add --install` from the laptop);
      `~/.ssh/config` entries for both with the SSM `ProxyCommand`.

      - `board setup --engine server --reach tunnel` showed and asked
        before each change (the tunnel key, the restricted line, the first
        login, the unit, the engine install) and made each after yes; the
        engine answered through the tunnel.
      - `board nodes add laptop --tunnel` did the same for every step
        (`~/.bashrc`, both machines' keys, both first logins, the unit, `hc
        machine add`, the config, the restart).
      - `board nodes add gpu-box --ssh gpu-box --tunnel`: answering no to
        the tunnel key listed it, and `hc machine add`, the config and the
        restart as left to do. A rerun made the rest; the two workers'
        tunnels used different ports (28077, 27569).
      - Done by hand on the way: a compiled `board` on the laptop (it had a
        `bun` wrapper); `--bin` for `gpu-box`; the git identities;
        `server` made control-only (`default_node`, `roles`); `gpu-box`
        given its own way to `server` (the AWS tools, a login and a `Host`
        entry), since its tunnel unit named `server` as only the laptop
        knows it; a stale session holding `gpu-box`'s port on `server`
        killed, and `ClientAliveInterval` set there.
      - Result: `board doctor` showed `server` reachable and both workers
        ready for runs, with only the warnings that claude isn't installed
        (no agents ran in this check).
      - Not met: reruns don't ask nothing (they offer to replace each
        worker's machine, and that fails), and a rerun of `board setup`
        broke the laptop's worker line; replacing a machine first added
        without a tunnel wasn't run (no route to the workers without one
        here). These and the other findings are #252, #255 and #253 (and #251); #256 is the second hand run.
- [ ] `board doctor` names each problem of the first real install in one
      line: stop a tunnel unit (`✗ tunnel … isn't running`), put
      `localhost` in `client.toml`, remove `board` from a worker's
      `PATH`, unset its git identity, set its clock 5 minutes off, and
      remove claude's trust of `worktree_root` (`board nodes check
      --trust` restores it). The engine checks a ready worker again only
      every 5 minutes (a worker not ready every 30 s): after breaking
      something on a ready worker, wait 5 minutes before `board doctor`.
      Running `board setup` or `board nodes add` again with nothing
      changed asks nothing. `[M10-b]`
- [ ] Create a schedule due in a few minutes with `spawn_into = "refined"`
      and a template with the label `node:gpu-box`, then close the laptop.
      `[M10-b]`
- [ ] On reopening: the ticket was created, implemented on `gpu-box`,
      reviewed, and waits in `human_review` with an inbox item. `[M10-b]`
- [ ] With a run in progress on `gpu-box`, reboot `homelab`. The engine
      comes back from the startup entry and reconciles the run: still
      `working` if its terminal runs, `failed` with an `agent_stopped` item
      if it ended (spec §7.8); `board ticket show` on the laptop shows it.
      `[M10-c]`

## M11: Web board

> **Done when:** (a) from a phone on the private network, the person signs
> in, (b) sees the pulse and inbox, (c) approves a review, (d) moves a card,
> and (e) answers a blocked agent in the Agent page; (f) the page weight
> stays under 300 kB compressed without the terminal view.

**Setup:** R plus `phone`. The engine served over HTTPS or on a Tailscale
address. `project.toml` as in §3 (`human = "always"`, `mode = "none"`).
Prepared: one ticket in `human_review`, and an agent run whose ticket asks
it to ask the person a question before starting (status `blocked`,
`agent_blocked` in the inbox, spec §7.8).

- [ ] The Playwright suite passes in CI on the commit being tagged (link the
      run). `[M11-a]`
- [ ] On the phone, the engine's address shows the sign-in page; the human
      token signs in; the browser holds a session cookie (`HttpOnly`,
      `SameSite=Strict`, `Secure` over HTTPS) and doesn't store the token
      (spec §13.2). `[M11-a]`
- [ ] **`tailscale serve`** (spec §4.7, §13.2), on a real tailnet with HTTPS
      certificates on, `homelab`'s engine on `127.0.0.1` and `gpu-box` on a
      tunnel: `board setup --engine homelab --tailscale-serve` on the laptop
      shows and asks for the `tailscale serve` command, `web_url` and the
      restart; run again, it asks nothing. On the phone (mobile data, with
      Tailscale on), `https://homelab.<tailnet>.ts.net` has a valid
      certificate; the human token signs in, a card moves, a CLI change on
      the laptop appears without reloading, and the Agent page types into a
      terminal. With Tailscale off the address doesn't open. `gpu-box` still
      runs a ticket. `board doctor` says the web board answers there, and
      reports a problem or warning after `tailscale serve --https=443 off`.
      `[M11-a]`
- [ ] Home shows the pulse rows above the ranked inbox, matching the mods on
      the laptop. A CLI change on the laptop appears on the phone without
      reloading. `[M11-b]`
- [ ] Switching the phone to flight mode and back shows the
      "disconnected" bar, then reconnects. `[M11-b]`
- [ ] Opening the `human_review` ticket shows the Review tab; **Approve**
      moves it to `done` (with `mode = "none"` the branch stays as it is).
      `[M11-c]`
- [ ] On the Board page (one column at a time), a card's **Move to…** offers
      only the allowed states; choosing one moves the card, and the laptop's
      board follows. `[M11-d]`
- [ ] From the `agent_blocked` item, the Agent page shows the agent's
      terminal; with the on-screen keyboard and key bar, the question is
      answered and the agent continues. `[M11-e]`
- [ ] Adding the board to the home screen opens it from there; light and
      dark follow the phone's setting. Screenshots attached. `[M11-a]`
- [ ] **Sign out** ends the session; `board token rotate` on the laptop ends
      a second signed-in session. `[M11-a]`
- [ ] The build's weight report (or the browser's network panel with
      compression) shows Home, Board and Ticket under 300 kB compressed,
      without the terminal view. `[M11-f]`

## M12: omac sandbox

> **Done when:** (a) a ticket is implemented and reviewed by agents running
> in omac sandboxes, (b) with the model chosen per profile; (c) the sandbox
> never contains the run token; (d) a sandboxed agent can't call any engine
> operation other than the five allowed ones (M16 adds a sixth,
> `board permissions request`, checked in M16-b).

**Setup:** O. The implementer and reviewer profiles use `sandbox = "omac"`,
`task = "send"` and different models. `project.toml` as in §3.

- [ ] `board doctor` reports the omac-herdr version and `board-bridge`
      installed on the worker. With `board-bridge` removed, `board doctor`
      reports it and the omac profiles are rejected with a clear message
      (spec §7.9). `[M12-a]`
- [ ] A refined ticket starts an implementer through `omac-herdr start` in a
      sandbox; it submits through `board-bridge`, and the review run starts
      in its own sandbox and submits a review. `[M12-a]`
- [ ] Each agent runs with its profile's `model` and `effort`: the run's
      command line has `--model <model>` and `--effort <effort>` (spec §7.9),
      and the agent shows that model (for OpenCode, with the effort as its
      variant). `[M12-b]`
- [ ] Inside a running sandbox, searching the environment, files and process
      arguments finds no run token; the bridge code is already used and
      `POST /v1/runs/:id/bridge` with it again is refused. `[M12-c]`
- [ ] From inside the sandbox, `board submit`, `board review submit`,
      `board ticket new`, `board draft submit` and `board ticket show` work
      through `board-bridge` (each with a run of the matching kind). `[M12-d]`
- [ ] A call through `board-bridge` to any other operation (for example a
      transition or `GET /v1/inbox`) is refused by the sidecar. `[M12-d]`
- [ ] A direct request from the sandbox to the engine's API (not through
      `board-bridge`) raises omac's approval prompt (spec §7.9). Denied, the
      request never reaches the engine. Approved, the engine refuses it as
      unauthenticated, because the sandbox has no token (M12-c). `[M12-d]`

## M13: Self-update

> **Done when:** (a) an engine installed with `board engine install` on a
> remote node, on the `stable` channel, picks up a newly tagged release by
> itself: it verifies the signature, replaces its binary, restarts without
> ending any agent run and migrates the data folder if the release needs it;
> (b) it rolls back by itself when the new binary fails its health check;
> (c) a release whose contract range leaves out a worker's `board` or
> `board-bridge` waits, names the worker, and installs once it is updated;
> (d) an engine with the channel `off` never updates by itself; (e) a CLI or
> mod older than the engine's contract says so and how to update.

**Setup:** R, with real releases. `homelab` runs release N, installed with
`board engine install --on homelab --bin <its board-engine> --update
stable`; its `[update] interval` is `1h`, and `checked_at` in
`GET /v1/engine/update` says when it last checked. Releases N+1 and N+2 are
tagged during the run. Every release is public and its tag can't be moved,
so use small, real ones.

- [ ] The release workflow passes for N, and with every asset, `SHA256SUMS`
      and `SHA256SUMS.minisig` downloaded into a folder, `bun run
      verify-release <folder> --tag v<N> --all` passes. `board engine status`
      shows version N, and `GET /v1/health` has `update.channel` `stable` and
      `can_switch` `true`. `[M13-a]`
- [ ] Installed over an engine of an older data format, N leaves a commit
      before and after each step in the data folder's `git log`, and every
      project and ticket is as before. Otherwise link the CI run of
      `test/fake-runtime/update.e2e.test.ts`, which migrates and rolls back
      across a migration. `[M13-a]`
- [ ] Publish N+1. Shortly before the next check (`checked_at` plus 1 h),
      start a run on `gpu-box` that lasts at least 15 minutes (for example, a
      ticket that asks for `sleep 300` three times, one after the other),
      and do nothing else. Within a few minutes of the check the engine runs
      N+1 and raises
      `update_done`; `~/.local/bin/board-engine.previous` is N. The run, still
      working across the restart, kept its terminal, and its later `board
      submit` is accepted. `board engine update --check` finds nothing newer.
      `[M13-a]`
- [ ] Set `channel = "off"`, then publish N+2. The engine raises one
      `update_available` item and is still on N+1 after more than an hour.
      `[M13-d]`
- [ ] Start a run on `gpu-box` that lasts through this item and the next (at
      least 20 minutes), and put a `board` built with `BOARD_CONTRACT = 3`
      there (`board nodes setup --on gpu-box --bin <it>`). Wait until `board
      engine status` lists `gpu-box` as not ready for its contract (up to 5
      minutes), and only then set `channel = "stable"`. `board engine update
      --check --json` says `contract_blocked` and names `gpu-box`, a second
      `update_available` item says what N+2 waits for, and the engine stays
      on N+1. The `board-bridge` half is covered by
      `packages/engine/update/service.test.ts` in CI (link the run).
      `[M13-c]`
- [ ] Watch `GET /v1/health`, and run `board nodes setup --on gpu-box --bin
      <N+2's board>`. After the next node check (about 30 s for a worker that
      isn't ready) the engine switches by itself. Only once `version` is N+2
      and `update.state` is `switching`, and within 60 s, run `hc kill
      board-engine` on `homelab`. N+1 comes back by itself, the data folder
      is as before, and `update_failed` names N+2. (If N+1 was killed before
      the switch, start it with `~/.local/bin/board-engine-start` and
      repeat.) `[M13-b]` `[M13-c]`
- [ ] The next check doesn't try N+2: `board engine update --check` says it
      is marked failed. `board engine update` then installs it on request,
      and the mark is gone. `[M13-b]`
- [ ] On a machine or user account with no engine and no `client.toml` (not
      `homelab`, nor the laptop's own account), with a fresh data folder:
      build the engine from a checkout with `BOARD_CONTRACT` and
      `BOARD_MIN_CONTRACT` both set to 3 and start it with `board engine
      start --bin <it>`. There, N's `board ticket list scratch` is refused,
      naming both versions and how to update `board`, while `board engine
      status` still answers. On the laptop, with N's mods installed, point
      `client.toml` at that engine, with a copy of its token as
      `token_file`: the pulse's Inbox row says the mods are too old and to
      run `board mods install`. Put `client.toml` back afterwards. `[M13-e]`

- [ ] On the laptop, with no checkout: the `board` binary of a release runs
      `board mods install` and says it verified the mods of the engine's
      version. With the engine reached through a tunnel, `board engine
      install --on homelab --bin <a newer board-engine>` without `--url`
      replaces the binary, restarts the engine and keeps `client.toml`.

## M15: GitHub issue sync

> **Done when:** (a) a project linked to a GitHub repository with existing
> issues imports them into triage and exports its tickets as issues, with
> types, labels, priority, risk, state, sub-issues and dependencies as spec
> §14.3 maps them; (b) changes on either side, comments included, arrive on
> the other within a poll, and an agent's moves of its ticket show on the
> issue; (c) a field changed on both sides waits as a conflict the person
> settles from the views, and a change by an account not in `people` is put
> back; (d) a ticket an agent discovers isn't an issue until the person
> accepts it; (e) unlinking leaves every ticket and issue in place, and
> linking again finds them.

**Setup:** A, with the board's GitHub App (spec §8.6) given Issues (read
and write) and installed on a **private** throwaway repository on GitHub.
The repository has four open issues and one closed one, none with an
issue type: #1, untyped, has #2, untyped, as a sub-issue; #3 has a
`type:task` label the person set, and #4 as a sub-issue; the second account
(below) has added a `risk:low` label to #2. Note every issue's labels,
type, sub-issues and `updated_at` before linking. It is also the scratch project's remote, in
`[integrate] mode = "pr"` as in M6's
[Pull request lifecycle](#pull-request-lifecycle). The scratch project has
five tickets, one of
them `done`, one with a `node:` label, and is not yet linked. A second
GitHub account, not the person's, can comment on and edit issues there.

- [ ] `board sync link scratch --dry-run` counts 4 issues to import, 4
      tickets to export and none matched, lists #2's `risk:low` as left on
      GitHub and #4 under #3 as a relationship left alone, and changes
      nothing. `[M15-a]`
- [ ] `board sync link scratch` fills `people` with the person's login;
      the four open issues become tickets in `triage`: #1's a `story`, the
      parent of #2's `task` (which has no risk); #3's a `task` with no
      children, and #4's a `task` with no parent, its Issue line listing
      the relationship as on GitHub only. The closed one isn't imported.
      On GitHub every issue's labels, type and sub-issues are as noted
      before linking, only their bodies having gained the hidden line:
      no `type:`, `status:` or `priority:` label was added, and #2 still
      has `risk:low`, #4 is still #3's sub-issue. `[M15-a]`
- [ ] Moving #1's ticket out of `triage` on the board writes its
      `status:` label and no `type:` label; #2's `risk:low` stays on the
      issue. As the person, making a new untyped issue a sub-issue of #2
      on GitHub makes #2's ticket a `story` and #1's an `epic` within a
      poll, with no `type:` label written; making another new untyped
      issue a sub-issue of #3 (`type:task`) leaves that relationship on
      GitHub with a `sync_refused` item, listed on the ticket's Issue
      line, and its ticket has no parent. `[M15-a]`
- [ ] The four open tickets become issues with their title, body, labels
      (no `node:` label), `type:`, `priority:`, `risk:` and `status:`
      labels, sub-issues and blocked-by relationships; the `done` ticket
      isn't exported; each ticket's front matter has `external`. `[M15-a]`
- [ ] A title edited on GitHub by the person, and a label added on the
      board, reach the other side within a poll, committed as
      `github:<login>` on the board. `[M15-b]`
- [ ] A body edited on GitHub by the person (twice between two polls)
      reaches the ticket within a poll, committed as `github:<login>`,
      with no `sync_refused` item. `[M15-b]`
- [ ] A comment on the issue appears in the ticket's `## Comments`; an
      entry the person adds there is posted on the issue; a comment a run
      writes stays local. `[M15-b]`
- [ ] An agent run on a linked ticket moves it to `in_progress` and on;
      the issue's `status:` label follows, its pull request's body says
      `Closes #<n>`, and the merge closes the issue while the ticket goes
      to `done` once. `[M15-b]`
- [ ] Closing an issue on GitHub as the person moves its ticket to `done`
      through the workflow; one the workflow can't take back is reopened
      with a `sync_refused` item. `[M15-b]`
- [ ] Editing a ticket's title on the board and its issue's title on
      GitHub between two polls raises `sync_conflict`, with both values; the
      ticket keeps the board's; **Take GitHub's** in the web board settles
      it, and the next one is settled with **Keep board's** in the ticket
      dialog. Edits to different lines of the body merge without a
      conflict. `[M15-c]`
- [ ] The second account's edit of an accepted issue's body, and its
      `risk:low` label, are put back at once, with a `sync_refused` item.
      Its comment is imported as from outside: the views show it set
      apart, and the next run's `.board/ticket.md` doesn't contain it.
      `[M15-c]`
- [ ] The second account opens an issue with `risk:high` and
      `priority:1` labels whose body ends with the hidden line of a linked
      ticket (`<!-- herdr-board: <KEY> -->`). It becomes a new ticket in
      `triage`, a `task` with priority 3 and no risk, the labels removed
      from the issue; the linked ticket keeps its issue, comments and
      badge. `[M15-c]`
- [ ] With an open issue of the second account's there before,
      `board sync link scratch --into refined` makes it a ticket in
      `refined` on which no run starts; `board ticket show` and the inbox
      say it waits. `board ticket accept <KEY>` leaves it there, and its run
      then starts. `[M15-c]`
- [ ] The person copies a linked ticket's hidden line into a second issue
      of theirs: a `sync_refused` item names the ticket and both issues,
      neither is matched by the line, the second isn't imported, and the
      ticket keeps its issue; removing the line from the second issue
      imports it as a new ticket. `[M15-c]`
- [ ] A run's duplicate comment on a linked ticket (spec §9.2) ends its
      `###` line with a hidden `board-run` id and stays local, also after
      the person deletes that id by hand. `[M15-b]`
- [ ] Adding `priority:2` on GitHub to an issue that has `priority:1` is
      refused and the issue keeps one `priority:` label; changing a
      ticket's priority to 3 on the board removes the issue's `priority:`
      label. `[M15-c]`
- [ ] On a second throwaway repository owned by an organization, with
      the App given Projects (read and write) and a project whose
      single-select field has an option per state, a project linked with
      `status = "project"` leaves the existing items' field values as they
      were at the first import. The person moving an item in the project
      (nothing else touching the issue) moves its ticket within a poll;
      the second account moving one is put back with a `sync_refused`
      item. `[M15-b]`
- [ ] Deleting a quiet linked issue on GitHub raises `sync_unlinked` for
      its ticket within the hour's sweep. `[M15-e]`
- [ ] A ticket an agent discovers stays in `triage` with no issue, and its
      Issue line says it waits; moving it to `refined` exports it.
      `[M15-d]`
- [ ] `board sync unlink scratch` keeps every ticket and issue; linking
      again matches each ticket to its issue by `external`, imports and
      exports nothing, and raises no conflict. `[M15-e]`
- [ ] The web board's Project settings and the settings view show the
      link, its status and last poll, with Link, Sync now and Unlink.
      Screenshots attached. `[M15-e]`

## M16: Permission sets and elevation

> **Done when:** (a) a ticket dispatches with its project's default (mostly
> read-only) set, and one asking only for pre-approved sets dispatches the
> same way; (b) a ticket that asks for more, including one an agent created
> or asked for during its run, waits for the person's sign-off in the inbox
> before it runs, and the approval is recorded on that run only; (c) the
> granted set is enforced through the omac sandbox, and an elevation for an
> unsandboxed profile is refused; (d) review runs are always read-only.

**Setup:** O, with an omac-herdr that has `--sandbox-profile` (spec Q8).
The global config defines `[permissions.registries]` (the package
registry's host and its cache folder) and a set `[permissions.net-extra]`
that allows one more host, `example.org`. The scratch project pre-approves
`registries` (`[permissions] approved = ["registries"]`). The implementer
and reviewer profiles use `sandbox = "omac"` (spec §7.12, §12).

- [ ] `board permissions` lists `default`, `readonly`, `registries` and
      `net-extra`, and that the scratch project pre-approves `registries`.
      Changing a set in the settings view asks for confirmation first
      (spec §12.5). `[M16-a]`
- [ ] A refined ticket without `permissions` starts at once. Inside its
      sandbox the agent can write in the worktree but not in the home
      folder; `curl https://example.org` fails at once, with no omac prompt;
      the run records `sets: [default]` and `enforced: true`. `[M16-a]`
- [ ] Inside that sandbox, the agent's commit on `board/<KEY>` succeeds,
      but writing `.git/hooks/post-checkout` or `.git/config` in the
      clone (`git config core.fsmonitor …`), `.git/info/exclude`, the
      worktree's `.git` file, or another branch's ref fails. `[M16-c]`
- [ ] With a `post-checkout` and a `pre-push` hook put into the clone by
      hand, the next run's preparation and its push run neither (each
      would write a marker file). Then, one at a time, `core.fsmonitor`,
      a `[merge "x"] driver` with a committed `.gitattributes` of
      `* merge=x`, a `[filter "y"] smudge` with `* filter=y`, and an
      `include.path` to a file holding such a driver, each put into the
      clone's config by hand: the next preparation or merge refuses with
      an `error` item naming the key, and no marker file is written. With
      the worktree's `commondir` changed by hand, the next command on that
      worktree fails with an `error` naming the file. `[M16-c]`
- [ ] A set whose `write` names `~/.config` or the clone's `.git` is
      refused by validation; the `registries` set's cache folder is shown
      as "shared with the node". A set with `git_push` can't be
      pre-approved for a project whose `repo` is HTTPS, and on such a
      project `board permissions approve` of it answers
      `needs_ssh_remote`. `[M16-a]`
- [ ] A ticket asking for `registries` starts without an inbox item; its
      agent can install a dependency from the registry. `[M16-a]`
- [ ] A ticket the person gives `net-extra` doesn't start: the inbox shows
      `elevation` with the ticket, `net-extra` and its host, and "asked by
      you". After Approve, it starts; its agent reaches `example.org`; the
      run records the approval. After a rejected review, its rework run
      waits for sign-off again. `[M16-b]`
- [ ] Refuse on another such ticket removes `net-extra` from it, and it
      runs with the default set. `[M16-b]`
- [ ] An agent told by its ticket to discover a ticket asking for
      `net-extra` (`board ticket new --discovered-from … --permission
      net-extra`): the ticket lands in triage; moved to refined, it waits
      for sign-off, and the item says it was asked by that run. `[M16-b]`
- [ ] An agent that runs `board permissions request net-extra --reason …`
      through `board-bridge` ends its run (no `agent_stopped` item); the
      `elevation` item shows the reason; after Approve a new run continues
      in the same worktree with the note and reaches `example.org`. `[M16-b]`
- [ ] From inside the sandbox, `board permissions request` goes through
      `board-bridge` to `POST /v1/tickets/:key/permissions/request`, and a
      call to any other operation (a transition, `POST
      …/permissions/approve`, `PATCH` of the ticket) is still refused by the
      sidecar. `[M16-b]`
- [ ] On a ticket asking for `net-extra` and `registries`, Approve
      `net-extra`, then remove `registries` (`board ticket edit <KEY>
      --no-permission registries`): no `elevation` item comes back, and the
      run starts with `net-extra`. On another, adding a set after Approve
      brings the item back. `[M16-b]`
- [ ] A run that failed, on a ticket the person then gives `net-extra`:
      Restart is refused with `needs_sign_off`, the inbox shows an
      `elevation` item next to the `agent_stopped` one, in the mod and on
      the web board; after Approve, Restart starts a run with `net-extra`.
      `[M16-b]`
- [ ] The review run's sandbox mounts the worktree read-only: writing a
      file there fails, and it submits its `review.json` from its scratch
      folder. A ticket asking for `net-extra` doesn't give its review run
      that host. `[M16-d]`
- [ ] On a project whose tests write build output into the tree, the
      review run copies the worktree into `$TMPDIR`, runs the tests there
      and they pass; its prompt's permissions section told it to. `[M16-d]`
- [ ] The omac sandbox profile written for a run on the worker matches its
      granted sets, and is gone after the run ends. `[M16-c]`
- [ ] With the implementer switched to `sandbox = "none"`, a ticket asking
      for `net-extra` gets an `elevation` item that offers only Refuse, and
      `board permissions approve` answers `needs_sandbox`; a ticket without
      elevations runs, and its Runs tab shows its sets as "unenforced".
      A run granted `net-extra` that was stopped while the implementer
      still used omac: after the switch, `board run restart` answers
      `needs_sandbox` and nothing starts. Screenshots
      attached. `[M16-c]`
- [ ] With the implementer back on omac and only the reviewer switched to
      `sandbox = "none"`: config validation warns that the scratch
      project runs unsandboxed, naming the reviewer profile; pre-approving
      a set with `skills` is rejected; the project's settings, the ticket's
      Details and the `elevation` item of a ticket asking for `net-extra`
      say "runs unsandboxed" with the reviewer profile, the item offers
      only Refuse, and `board permissions approve` answers
      `needs_sandbox`. A test the implementer commits that writes a marker
      into the clone's `.git/hooks/` does write it when that reviewer runs
      the tests, as the spec says. Screenshots attached. `[M16-c]`
- [ ] With every profile of the scratch project on omac, and a second
      project on the same worker that keeps the built-in profiles
      (`sandbox = "none"`): config validation warns that the scratch
      project shares the worker with the second project, naming the
      worker, the project and its unsandboxed profile; the scratch
      project's settings, a ticket's Details and the `elevation` item of a
      ticket asking for `net-extra` say "shares <worker> with <project>"
      with that profile, and the item still offers Approve, which works.
      An agent of the second project that writes a marker into the scratch
      project's clone's `.git/hooks/` does write it, as the spec says.
      Moving the second project to another node once its worktrees on the
      worker are gone (or putting its profiles on omac) removes the mark. Screenshots attached. `[M16-c]`
- [ ] With `core.hooksPath = .husky` in the clone's own config (as husky
      writes it), a hook in `.husky/`, and a `core.pager` there too, the
      next preparation, merge and push run and the hook's marker isn't
      written; `core.gitProxy` in the clone's config is refused with an
      `error` item naming it. `[M16-c]`

## M17: Account pool and model routing

> **Done when:** (a) runs use the first available account in the configured
> order, with the tier's model for its provider; (b) a run that hits a usage
> limit is restarted in the same worktree on the next account with a hand-off
> note, and the account is avoided until its reset; (c) with
> `model_family = "different"`, reviews run on another model family; (d) the
> views show which account each run used and when marked accounts reset.

**Setup:** O, with the person's real accounts: `[accounts.company]` and
`[accounts.personal]` (Claude Code subscriptions, each with its own
`CLAUDE_CONFIG_DIR` and omac profile), an API account of another provider
through OpenCode, `[pool] order` in that order, and `[tiers.*]` for both
providers (spec §7.11, §12.1).

- [ ] `board accounts` lists the three accounts in order, none marked, and
      shows no `env` values. `[M17-a]`
- [ ] A refined ticket with `risk: low` runs on `company` with the `light`
      model; one with `risk: high` with the `strong` model; one labelled
      `tier:standard` with the `standard` model. Each run's command line and
      agent show that model. `[M17-a]`
- [ ] After a rejected review, the rework run uses the next tier up. `[M17-a]`
- [ ] With `company` marked (`board accounts` shows it; simulated if its
      limit isn't at hand, for example with a scripted harness that prints
      Claude Code's limit message), new runs use `personal`. `[M17-a]`
- [ ] A run that hits the limit (real or simulated) is stopped at once; a new
      run starts in the same worktree on the next account, its task carries
      the hand-off note, it continues the earlier commits and submits.
      `company` is marked until the reset the message gave, and used again
      after it (or after `board accounts clear company`). `[M17-b]`
- [ ] With both subscriptions marked and the API account removed from the
      pool, the ticket waits, and the inbox shows `accounts_exhausted` with
      the earliest reset; clearing a mark starts the hand-off. `[M17-b]`
- [ ] A review run that hits the limit while every account is marked shows
      no `agent_stopped` item; its ticket's Runs tab says it waits for an
      account and offers Cancel run, which drops the hand-off. `[M17-b]`
- [ ] With `[review] model_family = "different"`, the review of a ticket
      implemented on `company` runs on the API account's provider; with
      `"any"`, on `company`. `[M17-c]`
- [ ] The pulse shows a marked account and its reset time; the Runs tab and
      the web board's ticket page show each run's account, model and tier,
      and the hand-off between two runs. Screenshots attached. `[M17-d]`

## M18: Project chat

> **Done when:** (a) from the web board, the mods and `board chat`, the
> person opens a chat for a project and asks about its tickets, statuses,
> runs and reviews, getting answers grounded in the engine's current data;
> (b) asking for work produces a draft the person accepts or edits; (c) the
> chat runs on a worker with a token that reads its project, replies in its
> chat and submits drafts, and nothing more; (d) it ends when idle, keeps
> its history outside the data folder's git, and can be named and reopened.

**Setup:** W, with a `chat` profile (a real agent). The scratch project has
tickets in several states: one blocked by an open dependency, one in
`human_review` with a rejected round before, and one whose run failed. A
second project has one ticket. `[chat] idle_timeout` is set to `2m` for the
M18-d items.

- [ ] On the web board's Chat page, **New chat** and "Why is <the blocked
      ticket> not started?" gives an answer naming the dependency and its
      state, as `board ticket show <KEY> --json` has them (`dependencies`).
      `[M18-a]`
- [ ] In the board mod's Chat tab, the same chat is open with its messages.
      "What did the last review find?" and "Which run failed, and why?" are
      answered as the Review and Runs tabs have it. `[M18-a]`
- [ ] `board chat scratch` in a terminal goes on in the same chat. Move a
      ticket, then ask for its status: the answer is the new one. Each
      message shows in the other two views without reloading. `[M18-a]`
- [ ] With that chat open, **New chat** asks first: go to it, or end it and
      start a new one; `board chat scratch --new` is refused, naming the open
      chat. End it. **New chat** in the board mod opens one; end that too.
      `board chat scratch` then opens a new one and answers a question.
      `[M18-a]`
- [ ] With `max_agents` of `gpu-box` at the number of runs unfinished there,
      **New chat** opens and answers, while a ready ticket waits. Settings and
      `board doctor` show as many running as the limit, and the terminals of
      ended runs as "finished and still open". `[M18-a]`
- [ ] "Plan a small feature for this project" gives a draft: a note with
      **Open draft** in the chat and a `draft` inbox item. Edit a title and
      uncheck one ticket, then **Accept**: the rest are in `todo` as edited.
      `[M18-b]`
- [ ] Asked to move a ticket, the chat says what it would do and moves
      nothing. `[M18-c]`
- [ ] The chat's run is on `gpu-box`. Through **Go to agent**, run these in
      the agent's own shell mode (`!` in Claude Code), so they use the run's
      token: `board ticket move <KEY of a todo ticket> refined`, `board ticket
      list <the second project>` and `board chat list scratch` are each
      refused with `run_token_refused`, and the ticket hasn't moved.
      `[M18-c]`
- [ ] Left alone for over two minutes, the chat ends by itself, its agent's
      terminal and worktree are gone, and there is no `agent_stopped` item.
      `[M18-d]`
- [ ] **Rename** and **Reopen** the ended chat: a question about what was
      said before is answered from its history. `git log --all -- runtime`
      and `git status --ignored` in the data folder show that the chat's
      files under `runtime/chats/` were never committed. `[M18-d]`
- [ ] **Delete** removes the chat; the tickets from its draft stay.
      `[M18-d]`

---

## Coverage

Every **Done when** clause and the items that check it.

| Clause | Text (short) | Checked in |
|---|---|---|
| M2-a | Create a project, move tickets through the default workflow with the CLI | M2 |
| M2-b | Hand edits picked up and committed | M2 |
| M2-c | API p95 under 50 ms with 5,000 tickets | M2 |
| M3-a | `herdr-app check` passes for both mods | M3 |
| M3-b | CLI change updates pulse and inbox within 2 s | M3 |
| M3-c | Drawer right in light and dark (`herdr-app shot`) | M3 |
| M4-a | 300-ticket project scrolls smoothly | M4 |
| M4-b | Every card move validated by the engine | M4 |
| M4-c | Dialog edits round-trip to the file | M4 |
| M5-a | Fake hc: Refined to Agent review | M5 (CI link) |
| M5-b | Real hc: agents on control and worker complete tickets | M5 |
| M5-c | "Go to agent": native after `board nodes connect`, `board attach` without | M5 |
| M5-d | Engine killed during a run recovers it | M5 |
| M6-a | Seeded fault rejected, fixed in round 2 | M6 |
| M6-b | Low-risk change closes itself under `risk` | M6 |
| M6-c | Approving merges as configured | M6 |
| M6-d | Real GitHub: draft to merged with reviews; `done` only once merged | M6 |
| M6-e | Failing check and a pull request closed or merged by hand followed | M6 |
| M7-a | Fake-clock tests cover each rule | M7 (CI link) |
| M7-b | Weekly schedule end to end with a real agent | M7 |
| M8-a | Prompt gives an accepted epic with correct dependencies | M8 |
| M8-b | Discovery lands in triage; duplicate becomes a comment | M8 |
| M9-a | Custom workflow validates, saves, drives board and dispatcher | M9 |
| M9-b | Deleting a state moves its tickets as chosen | M9 |
| M9-c | Invalid edits can't be saved | M9 |
| M10-a | Single node moved with `board engine move` | M10 |
| M10-b | Laptop closed: scheduled ticket runs on a worker, reviewed, waits | M10 |
| M10-c | Control node reboot: engine back, runs reconciled | M10 |
| M11-a | Sign in from a phone | M11 |
| M11-b | Pulse and inbox on the phone | M11 |
| M11-c | Approve a review on the phone | M11 |
| M11-d | Move a card on the phone | M11 |
| M11-e | Answer a blocked agent on the phone | M11 |
| M11-f | Page weight under 300 kB compressed | M11 |
| M12-a | Implemented and reviewed in omac sandboxes | M12 |
| M12-b | Model chosen per profile | M12 |
| M12-c | Run token never in the sandbox | M12 |
| M12-d | Only the five allowed operations | M12 |
| M13-a | A new release installs itself, runs kept, data migrated | M13 |
| M13-b | Rolls back when the new binary isn't healthy | M13 |
| M13-c | Waits for a worker whose contract it would leave out | M13 |
| M13-d | Channel `off` never updates by itself | M13 |
| M13-e | Too old CLI or mods say so and how to update | M13 |
| M15-a | Link imports issues into triage and exports tickets, mapped as spec §14.3 | M15 |
| M15-b | Changes and comments reach the other side; an agent's moves show on the issue | M15 |
| M15-c | Conflicts wait and are settled in the views; others' changes put back | M15 |
| M15-d | A discovered ticket is no issue until accepted | M15 |
| M15-e | Unlink keeps everything; linking again finds it | M15 |
| M16-a | Default set, and pre-approved sets without sign-off | M16 |
| M16-b | Elevation waits for sign-off, per run, also when an agent asked | M16 |
| M16-c | Enforced through omac; refused without a sandbox | M16 |
| M16-d | Review runs read-only | M16 |
| M17-a | Runs use the first available account, with the tier's model | M17 |
| M17-b | Limit hit: hand-off in the same worktree, account avoided until reset | M17 |
| M17-c | `model_family = "different"`: review on another family | M17 |
| M17-d | Views show each run's account and marked accounts' resets | M17 |
| M18-a | Chat answers from the engine's current data, in all three views | M18 |
| M18-b | Asking for work gives a draft to accept or edit | M18 |
| M18-c | Chat reads its project, replies and drafts, nothing more | M18 |
| M18-d | Ends when idle, history outside git, named and reopened | M18 |
