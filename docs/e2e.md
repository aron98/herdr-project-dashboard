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

Every item comes from the milestone's **Done when** in the plan. The
reference in brackets after an item (for example `[M5-c]`) names the clause
it checks; the [coverage table](#coverage) at the end maps every clause to
its items.

---

## 1. How to run it

1. Build the branch to be tagged and install it on every node the milestone
   needs (§2).
2. Set up a fresh scratch data folder and project (§3). Don't reuse one from
   an earlier run.
3. Copy the milestone's section into the tag's pull request and tick the
   items as they pass. Note the date, the commit, the nodes and the agents
   used.
4. A failed item blocks the tag. Open an issue, link it in the pull request,
   and run the whole section again after the fix.
5. Visual items (`herdr-app shot`, phone screenshots) attach the pictures to
   the pull request.

Milestones are cumulative: a later milestone's run doesn't repeat earlier
sections, but a change that touches an earlier area runs that section too.

## 2. Setups

The checklists use these setups. Host names are neutral examples (D30);
use your own nodes.

| Setup | Nodes and roles | Needs |
|---|---|---|
| **S: single node** | `laptop`: control, worker, client. Engine on `127.0.0.1:7317`. | herdr-core, `git`, the `board` CLI |
| **A: single node with the app** | As S | plus the Herdr app with the mods installed (`board mods install`) |
| **W: control and worker** | `laptop`: control and client. `gpu-box`: worker, added on the laptop with `hc machine add gpu-box`. The engine binds to the laptop's Tailscale address, so `gpu-box` reaches the API for `board submit` (spec §4.3, §13.1). | As A, plus herdr-core on `gpu-box`, SSH with a key from `laptop` to `gpu-box`, and Tailscale on both |
| **C: separate control** | `homelab`: control and worker; the engine started there by hand with `board engine start`, bound to `homelab`'s Tailscale address (spec §13.1). `gpu-box`: worker, added on `homelab` with `hc machine add gpu-box`; it reaches the API for `board submit`. `laptop`: client only, with the Herdr app and the mods; its `client.toml` points at the engine (spec §12.4), and it has a copy of the human token. At the start, `laptop` knows neither `gpu-box` as a herdr-core machine nor an SSH entry for it. | herdr-core on all three; SSH with a key from `laptop` to `homelab` and from `homelab` to `gpu-box`; the person's key accepted on `gpu-box` (for the native path, spec §7.10); Tailscale on all three |
| **R: remote control** | `homelab`: control and worker, always on. `gpu-box`: worker, reachable from `homelab` only. `laptop`: client only. `phone`: client only (M11). | herdr-core on `homelab` and `gpu-box`; SSH with a key from `laptop` to `homelab` and from `homelab` to `gpu-box`; lingering on `homelab` (Linux); a private network between all of them (Tailscale, or a LAN with a TLS certificate, spec §13.1) |
| **O: omac** | As W, with omac and omac-herdr on the worker | `board-bridge` installed on the worker; an omac model for each profile |

**Agents:** a real coding agent CLI (for example `claude`) for each profile
the milestone uses (implementer, reviewer, planner), configured in
`~/.config/herdr-board/config.toml` (spec §12.1). Where the checklist asks
for two different models, the implementer and reviewer profiles use
different ones.

**Phone:** a phone on the same private network as the control node, with a
current mobile browser (M11 only).

## 3. Scratch project

Unless a section says otherwise, each run starts with:

```sh
board init                        # fresh data folder, prints the human token
board engine start
board project add scratch --name "Scratch" --key-prefix SCR \
  --repo <a throwaway git repository> --base-branch main
```

The throwaway repository has a small program with a test command, so agents
have something to change and reviewers something to run. Keep a tag of its
initial state to reset it between runs.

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

The seed used by M2 and M3 holds four tickets of the scratch project:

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
item. A toast is shown only for the kinds listed in spec §3.2
(`human_review`, `agent_blocked`, `agent_stopped`, `review_exhausted`,
`due`); the others, such as `triage`, are only counted (D31).

---

## M2: Engine (read/write), API and CLI

> **Done when:** (a) a test project can be created and its tickets moved
> through the default workflow with the CLI; (b) editing a ticket file by
> hand is picked up and committed; (c) API p95 under 50 ms with a
> 5,000-ticket fixture.

**Setup:** S. No agents. For the items marked *seed*, `SCR-90` to
`SCR-93` from §4 are copied into the running engine's tickets folder after
`SCR-1` to `SCR-5` exist (a hand edit, §4), so the seed doesn't disturb the
key counter.

- [ ] `board init` creates the data folder as a git repository and writes
      `~/.config/herdr-board/token` with mode `0600`. `[M2-a]`
- [ ] `board engine start` runs the engine as a kept herdr-core terminal
      named `board-engine` (visible in `hc ls`); `board engine status`
      reports it running; `GET /v1/health` answers with the version and no
      problems. `[M2-a]`
- [ ] `board project add` creates `projects/scratch/` with `project.toml`;
      `board workflow show scratch` prints the default workflow and
      `board workflow validate scratch` passes. `[M2-a]`
- [ ] `board ticket new` creates `SCR-1`, `SCR-2` and `SCR-3` in `todo`
      with consecutive keys; `board ticket list` and `board ticket show SCR-1`
      show them, also with `--json`. `[M2-a]`
- [ ] `board ticket move` takes `SCR-1` along the human path of the default
      workflow: `todo` → `refined` → `in_progress`. No run starts (the
      `dispatch` effect applies only when an agent or the dispatcher enters
      `in_progress`). `board ticket show` lists each step in the history,
      with actor `human`. `[M2-a]`
- [ ] `board ticket move SCR-2 cancelled` from `todo` works; `SCR-3` is moved
      to `refined` and then to `cancelled`. `[M2-a]`
- [ ] With a new `SCR-4` that depends on the open `SCR-5`, moving `SCR-4`
      from `refined` to `in_progress` is refused with `guard_failed` naming
      `deps_done`. `[M2-a]`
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
      (approve), `SCR-92` `human_review` → `in_progress` (request changes),
      and `SCR-91` `done` → `in_progress` (reopen). Together with the items
      above, every human transition of the default workflow has been taken,
      and `board inbox` is empty. `[M2-a]`
- [ ] `board ticket edit` changes the title and body; the file keeps unknown
      front-matter fields and the rest of the body unchanged. `[M2-a]`
- [ ] Each change above appears in `git log` of the data folder, batched
      within `commit_interval`. `[M2-a]` `[M2-b]`
- [ ] Editing `SCR-2`'s file in a text editor (title and body) is picked up:
      `board ticket show SCR-2` shows the new values without restarting the
      engine, and a commit for the edit follows within `commit_interval`.
      `[M2-b]`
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
scratch project with a few `todo` tickets, so the pulse has two rows.

- [ ] `board mods install` symlinks `board-pulse` and `board-inbox` into
      `~/.config/herdr-app/mods/`, asks before replacing an existing key,
      and reports `herdr-app check` passing for each mod. `[M3-a]`
- [ ] `herdr-app check` run by hand on each mod folder passes. `[M3-a]`
- [ ] The pulse drawer peeks from the tab area with one row per project;
      clicking a row opens the project, clicking the inbox count opens the
      inbox; the Dock badge shows the inbox count. `[M3-b]`
- [ ] The inbox mod shows `SCR-91` (`human_review`) above `SCR-90`
      (`triage`); the Dock badge and the `⚑` count show 2. `[M3-b]`
- [ ] With a stopwatch: `board ticket move SCR-91 done` with the CLI
      removes its inbox item and updates the pulse row (progress, `⚑`) and
      the Dock badge within 2 s. `[M3-b]`
- [ ] With a stopwatch: `board ticket move SCR-90 todo` removes its inbox
      item within 2 s; `board ticket move` of a `todo` ticket to `refined`
      and then to `cancelled` updates its pulse row within 2 s each time.
      `[M3-b]`
- [ ] *Seed, while running:* copying `SCR-92` (`human_review`) into the
      tickets folder adds a `human_review` inbox item within 2 s, at the top,
      **with** a toast that opens the ticket. `[M3-b]`
- [ ] *Seed, while running:* copying `SCR-93` (`triage`) adds a `triage`
      inbox item within 2 s and raises the counts, **without** a toast
      (spec §3.2, D31). `[M3-b]`
- [ ] Stopping the engine shows a clear "engine unreachable" state in the
      pulse; starting it again recovers without reopening the window.
      `[M3-b]`
- [ ] Opening an inbox item shows the read-only ticket view. `[M3-b]`
- [ ] `herdr-app shot` of the open and the peeking drawer in the light theme
      and in the dark theme: text readable, colours from the theme, nothing
      clipped. Screenshots attached. `[M3-c]`

## M4: Board and ticket mods

> **Done when:** (a) a 300-ticket project scrolls smoothly; (b) every card
> move is validated by the engine; (c) editing in the dialog round-trips to
> the file.

**Setup:** A. No agents. A 300-ticket fixture project (epics with child
tickets and dependencies) plus the small scratch project.

- [ ] `board mods install` adds `board-view` and `board-ticket`;
      `herdr-app check` passes for both. `[M4-a]`
- [ ] The board for the 300-ticket project opens as a tab, shows columns
      from the effective workflow and a swimlane per parent, and scrolls
      columns and lanes without visible stutter; collapsing lanes and the
      filter work. `[M4-a]`
- [ ] While dragging a card, only targets allowed by
      `GET /v1/tickets/:key/transitions` are offered. `[M4-b]`
- [ ] Dropping a card on an allowed column moves it; `board ticket show`
      confirms the new status. `[M4-b]`
- [ ] Making a move invalid behind the board's back (for example adding an
      open dependency with the CLI just before dropping) makes the card
      spring back with a toast giving the engine's reason. `[M4-b]`
- [ ] Blocked cards are dimmed and the order inside a cell follows the
      dependencies. `[M4-b]`
- [ ] In the ticket dialog's Details tab, editing the title, labels, risk
      and `due` and, in the markdown body, a line under `## Acceptance
      criteria`, then saving, changes the ticket file exactly as edited,
      with unknown front-matter fields kept; a commit follows. `[M4-c]`
- [ ] Editing the same ticket's file by hand while the dialog is open shows
      the new content in the dialog. `[M4-c]`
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
`[nodes.gpu-box]` in `project.toml`). M5-c is about a client that is not
the control node (spec §7.10), so the laptop must not be the control node.
Before the `[M5-c]` items, check that `laptop` doesn't know `gpu-box`
(`hc machine ls`, `~/.ssh/config`); remove it if it does.

- [ ] The integration test for (a) passes in CI on the commit being tagged
      (link the run). `[M5-a]`
- [ ] `GET /v1/nodes` and the pulse show both nodes reachable; stopping
      `gpu-box`'s SSH makes it unreachable in `/v1/health`, the pulse and on
      affected cards, and it recovers when SSH is back. `[M5-b]`
- [ ] A small ticket without a `node:` label, moved to Refined, starts an
      agent on the control node `homelab`: a worktree on `board/SCR-n` is
      prepared, the terminal carries the run labels, and the board on
      `laptop` shows `●`. `[M5-b]`
- [ ] The agent finishes and calls `board submit`; the ticket moves from
      `in_progress` to `agent_review` with actor `agent`. `[M5-b]`
- [ ] A second small ticket with `node:gpu-box` runs on the worker and
      reaches `agent_review` the same way. `[M5-b]`
- [ ] With `max_agents` set to 1, a third refined ticket waits until a run
      ends; its card says why. `[M5-b]`
- [ ] While the worker's agent runs, "Go to agent" in the board mod opens a
      pane with `board attach SCR-n` and suggests `board nodes connect`;
      typing into the pane reaches the agent, `ctrl+\` detaches. `[M5-c]`
- [ ] `board attach SCR-n` in a plain terminal on the laptop shows the
      recent history, then the live screen, and accepts input. `[M5-c]`
- [ ] On `laptop`, `board nodes connect` checks key login to `homelab`,
      prints the SSH entry for `gpu-box` with `ProxyJump homelab`, asks
      before changing anything, and runs `hc machine add gpu-box` after
      confirmation. `[M5-c]`
- [ ] After that, "Go to agent" focuses the agent's terminal natively in the
      Herdr app (sidebar, live status, keyboard input). `[M5-c]`
- [ ] Each attach session appears in the engine's log (client, run, start,
      length), without terminal content. `[M5-c]`
- [ ] During a run, kill the engine's terminal (`hc kill`). The agent keeps
      running. `board engine start` again: the run is reconciled, the card
      still shows `●`, and the agent's later `board submit` is accepted.
      `[M5-d]`
- [ ] Kill the engine, end the agent while it is down, start the engine:
      the run is marked stopped and an `agent_stopped` inbox item offers a
      restart, which works. `[M5-d]`

## M6: Review loop

> **Done when:** (a) a seeded faulty change is rejected and fixed in a second
> round; (b) a low-risk change closes by itself under policy `risk`; (c)
> approving merges as configured.

**Setup:** A or W, with implementer and reviewer profiles on different
models. The scratch repository has a test that a careless change breaks.
Integration mode `merge` unless an item says otherwise.

- [ ] A ticket whose description invites a change that breaks the test (the
      seeded fault) is submitted by the implementer; a review run starts in a
      separate worktree at the submitted commit. `[M6-a]`
- [ ] The reviewer rejects with findings; `round-1.json` is stored; the
      ticket goes back to `in_progress` and a rework run starts in the same
      worktree, its `.board/ticket.md` containing the findings. `[M6-a]`
- [ ] The rework is submitted and round 2 passes; `round-2.json` is stored.
      `[M6-a]`
- [ ] With `max_rounds = 1` and a fault the agent can't fix, the ticket ends
      in `human_review` with a `review_exhausted` inbox item. `[M6-a]`
- [ ] Under `human = "risk"`, a trivial ticket (a typo in a comment) passes
      review with risk `low` and closes to `done` with an `auto_done` inbox
      item; reopening it works. `[M6-b]`
- [ ] Under `human = "risk"`, a ticket the reviewer rates `med` or `high`
      goes to `human_review`. `[M6-b]`
- [ ] The Review tab shows the findings, then the criteria, then the diff,
      and opens Herdr's Changes panel on the worktree. `[M6-c]`
- [ ] **Request changes** with a comment starts a rework run whose task
      includes the comment. `[M6-c]`
- [ ] **Approve** with mode `merge` squash-merges `board/SCR-n` into `main`
      in the clone on the run's node, with key and title as the commit
      message. `[M6-c]`
- [ ] A conflicting change under `merge` stays in `human_review` with an
      inbox item about the conflict. `[M6-c]`
- [ ] With mode `push` and a GitHub remote, approving pushes the branch and
      opens a pull request; with mode `none` the branch is left alone.
      `[M6-c]`

## M7: Scheduling

> **Done when:** (a) tests with a fake clock cover each rule; (b) a weekly
> schedule runs end to end with a real agent.

**Setup:** A, with implementer and reviewer profiles.

- [ ] The fake-clock tests (cron with time zones, `skip_if_open`, one
      catch-up run, `not_before`, `due` warning) pass in CI on the commit
      being tagged (link the run). `[M7-a]`
- [ ] `board schedule` creates a weekly schedule whose cron time is a few
      minutes away (in a time zone other than the host's, to check the
      conversion); the pulse shows it as the next scheduled run. `[M7-b]`
- [ ] At that time a ticket is created from the template with `{{date}}`
      filled in and `schedule` set, and an agent implements it through
      review to `done` or `human_review`. `[M7-b]`
- [ ] Moving the schedule to the next minute while that ticket is still open
      skips the run and raises `schedule_skipped`. `[M7-b]`
- [ ] With the engine stopped across two scheduled times, starting it creates
      exactly one ticket. `[M7-b]`
- [ ] A ticket with `not_before` tomorrow shows `⏲` and isn't dispatched;
      a ticket with `due` tomorrow raises a `due` item and shows `⏰`.
      `[M7-b]`

## M8: Ticket creation by agents

> **Done when:** (a) a prompt produces an accepted epic with stories and
> tasks and correct dependencies; (b) an agent's discovery lands in triage
> and a duplicate becomes a comment.

**Setup:** A, with planner and implementer profiles.

- [ ] `board plan scratch "…"` (and "New from prompt" in the mods) starts a
      planning run; its draft appears as a `draft` inbox item. `[M8-a]`
- [ ] The draft view shows a tree (epic, stories, tasks) with checkboxes;
      editing a title, unchecking one ticket and removing a dependency work.
      `[M8-a]`
- [ ] **Accept** creates the checked tickets in `todo` with parents and
      `depends_on` as shown; the board shows the epic's lane and the
      dependency order. **Discard** on a second draft deletes it. `[M8-a]`
- [ ] An implementer told (in its ticket) to report a found problem creates
      it with `board ticket new --discovered-from`; it lands in `triage` with
      `discovered_from` set and a `triage` inbox item, without a toast
      (D31). `[M8-b]`
- [ ] A second discovery with the same normalised title as an open ticket
      becomes a comment on that ticket instead. `[M8-b]`
- [ ] A run that tries more than `max_discovered_per_run` discoveries is
      refused after the limit. `[M8-b]`

## M9: Workflow editor

> **Done when:** (a) a custom workflow made in the editor validates, saves,
> and drives the board and dispatcher; (b) deleting a state with tickets
> moves them as chosen; (c) invalid edits can't be saved.

**Setup:** A, with an implementer profile. The scratch project uses the
default workflow and has tickets in several states.

- [ ] `board mods install` adds `board-workflow`; `herdr-app check` passes.
      `[M9-a]`
- [ ] The editor shows the default workflow read-only; **Customise for this
      project** makes it editable with the first layout by category.
      `[M9-a]`
- [ ] Adding a state (for example `qa`), drawing transitions to and from it
      and setting actors and guards in the side panel validates and saves;
      positions are kept in `[layout]` after reopening. `[M9-a]`
- [ ] The board shows the new column, offers only the new transitions while
      dragging, and the dispatcher takes the agent transitions as drawn.
      `[M9-a]`
- [ ] Deleting a state that holds tickets asks for a target state; after
      saving, those tickets are in the chosen state and the history says so.
      `[M9-b]`
- [ ] An edit that breaks validation (for example a state no transition
      reaches) is listed and marked on the canvas, and Save is disabled.
      `[M9-c]`
- [ ] A `PUT /v1/projects/scratch/workflow` with the same invalid workflow
      is refused by the engine. `[M9-c]`

## M10: Remote control node

> **Done when:** (a) a single-node setup is moved to another node with
> `board engine move`; (b) with the laptop closed, a scheduled ticket runs
> on a worker, is reviewed, and waits for approval; (c) after rebooting the
> control node the engine comes back and reconciles its runs.

**Setup:** start from S on `laptop` with some tickets and history, then R
(`homelab` control and worker, `gpu-box` worker). Implementer and reviewer
profiles configured on `homelab`. Policy `human = "always"`.

- [ ] The release build attaches engine binaries for Linux x64, Linux arm64
      and macOS arm64; the one for `homelab` runs there. `[M10-a]`
- [ ] `board engine install --on homelab` copies the binary, checks
      herdr-core and lingering, creates the config, starts the engine as a
      kept terminal, adds the startup entry, prints the token once and
      writes `client.toml` on the laptop. `[M10-a]`
- [ ] `board engine move --to homelab` stops the local engine, moves the data
      folder (git history intact), starts the engine there and updates
      `client.toml`; `board ticket list`, the pulse and the board on the
      laptop show the same tickets as before. `[M10-a]`
- [ ] The engine refuses a public bind address, refuses plain HTTP on a
      non-Tailscale private address, and serves HTTPS with `tls_cert` and
      `tls_key`. `[M10-a]`
- [ ] Stopping the engine shows a clear error in the pulse. `[M10-a]`
- [ ] Create a schedule due in a few minutes that spawns into a ticket with
      `node:gpu-box`, then close the laptop. `[M10-b]`
- [ ] On reopening: the ticket was created, implemented on `gpu-box`,
      reviewed, and waits in `human_review` with an inbox item. `[M10-b]`
- [ ] With a run in progress on `gpu-box`, reboot `homelab`. The engine
      comes back from the startup entry, reconciles the run (still running,
      or stopped with an inbox item if it ended), and the pulse on the
      laptop reconnects by itself. `[M10-c]`

## M11: Web board

> **Done when:** (a) from a phone on the private network, the person signs
> in, (b) sees the pulse and inbox, (c) approves a review, (d) moves a card,
> and (e) answers a blocked agent in the Agent page; (f) the page weight
> stays under 300 kB compressed without the terminal view.

**Setup:** R plus `phone`. The engine served over HTTPS or on a Tailscale
address. Prepared: one ticket in `human_review`, and an agent run that asks a
question and waits (status blocked, `agent_blocked` in the inbox).

- [ ] The Playwright suite passes in CI on the commit being tagged (link the
      run). `[M11-a]`
- [ ] On the phone, the engine's address shows the sign-in page; the human
      token signs in; the browser's storage holds a session cookie
      (`HttpOnly`, `Secure` over HTTPS) and not the token. `[M11-a]`
- [ ] Home shows the pulse rows above the ranked inbox, matching the mods on
      the laptop. A CLI change on the laptop appears on the phone without
      reloading. `[M11-b]`
- [ ] Switching the phone to flight mode and back shows the "disconnected"
      bar, then reconnects. `[M11-b]`
- [ ] Opening the `human_review` ticket shows the Review tab; **Approve**
      moves it to `done` and integration runs as configured. `[M11-c]`
- [ ] On the Board page (one column at a time), a card's **Move to…** offers
      only the allowed states; choosing one moves the card, and the laptop's
      board follows. `[M11-d]`
- [ ] From the `agent_blocked` item, the Agent page shows the agent's
      terminal; with the on-screen keyboard and key bar, the question is
      answered and the agent continues. `[M11-e]`
- [ ] Adding the board to the home screen opens it as an app; light and dark
      follow the phone's setting. Screenshots attached. `[M11-a]`
- [ ] **Sign out** ends the session; `board token rotate` on the laptop ends
      a second signed-in session. `[M11-a]`
- [ ] The build's weight report (or the browser's network panel with
      compression) shows Home, Board and Ticket under 300 kB compressed,
      without the terminal view. `[M11-f]`

## M12: omac sandbox

> **Done when:** (a) a ticket is implemented and reviewed by agents running
> in omac sandboxes, (b) with the model chosen per profile; (c) the sandbox
> never contains the run token; (d) a sandboxed agent can't call any engine
> operation other than the five allowed ones.

**Setup:** O. The implementer and reviewer profiles use `sandbox = "omac"`,
`task = "send"` and different models.

- [ ] `board doctor` reports the omac-herdr version and `board-bridge`
      installed on the worker; with `board-bridge` removed it reports the
      problem and a refined ticket isn't dispatched. `[M12-a]`
- [ ] A refined ticket starts an implementer through `omac-herdr start` in a
      sandbox; it submits through `board-bridge`, and the review run starts
      in its own sandbox and submits a review. `[M12-a]`
- [ ] Each agent runs with its profile's model (check the agent's banner or
      `hc read`). `[M12-b]`
- [ ] Inside a running sandbox, searching the environment, files and process
      arguments finds no run token; the bridge code is already used and
      `POST /v1/runs/:id/bridge` with it again is refused. `[M12-c]`
- [ ] From inside the sandbox, `board submit`, `board review submit`,
      `board ticket new`, `board draft submit` and `board ticket show` work
      through `board-bridge` (each with a run of the matching kind). `[M12-d]`
- [ ] A call through `board-bridge` to any other operation (for example a
      transition or `GET /v1/inbox`) is refused by the sidecar, and a
      direct request to the engine's API without the bridge fails.
      `[M12-d]`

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
