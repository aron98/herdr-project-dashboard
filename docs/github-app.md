# Setting up the board's GitHub App

The board acts on GitHub as **its own GitHub App** (spec §8.6): pull
requests come from the App, not from your account, and the engine pushes,
opens, reviews and merges with short-lived tokens it gets from the App.
You create the App once, give its private key to the engine on the control
node, and install it on the repositories of your projects. This guide
walks through it; nothing here is done for you.

In `pr` mode (the default, spec §8.5), the App pushes each ticket's
branch, opens its pull request as a draft, posts the agent's reviews on it,
marks it ready, turns on auto-merge when the ticket is approved, and
follows it until it is merged or closed.

The values below (`123456`, `example/dash`, `homelab`) are examples: use
your own.

## 1. Create the App

On GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub
App** (for repositories of an organisation: the organisation's **Settings →
Developer settings → GitHub Apps**).

- **GitHub App name:** any name not taken on GitHub, such as
  `yourname-herdr-board`. Its pull requests and comments show this name.
- **Homepage URL:** any address, such as your fork of this repository.
- **Webhook:** clear **Active**. The engine has no public address and
  polls GitHub instead (§8.5), so it needs no webhook and no events.
- **Repository permissions** (spec §8.6):

  | Permission | Access | What for |
  |---|---|---|
  | Contents | Read and write | Pushing `board/<KEY>` branches, updating a branch from its base |
  | Pull requests | Read and write | Opening, updating, reviewing and closing the pull requests |
  | Checks | Read and write | Reading the required checks of a pull request |
  | Metadata | Read-only | Reading the repository (GitHub always sets it) |
  | Actions *(optional)* | Read-only | The last lines of a failing job's log in a fix request; without it, the check's output and link only |
  | Workflows *(optional)* | Read and write | Pushing changes to `.github/workflows`; without it, such a push is refused and reported as `pr_failed` |
  | Issues *(for the issue sync)* | Read and write | Importing and exporting a linked project's tickets as issues (spec §14); not needed without `[sync]` |

  For a linked project with `[sync] status = "project"`, whose states are
  a field of an organisation's GitHub project, also give the App the
  **organisation** permission **Projects** (read and write).

  Leave every other repository, organisation and account permission at
  **No access**.
- **Subscribe to events:** none.
- **Where can this GitHub App be installed?** **Only on this account**.

Select **Create GitHub App**. On the App's page, note its **App ID** (under
About), for example `123456`.

## 2. Generate its private key

On the App's page, under **Private keys**, select **Generate a private
key**. GitHub downloads a file such as
`yourname-herdr-board.2026-12-16.private-key.pem`. It is the App's only
credential: whoever has it can act as the App on every repository it is
installed on.

## 3. Put the key on the control node

The key lives **on the control node only** (the machine `board-engine`
runs on), in a file that only you can read (mode `0600`). It never goes in
the data folder or its git history, in a repository, or on a worker.

From the computer you downloaded it to (here the control node is
`homelab`):

```sh
ssh homelab 'umask 077; cat > .config/herdr-board/github-app.pem' < ~/Downloads/yourname-herdr-board.*.private-key.pem
rm ~/Downloads/yourname-herdr-board.*.private-key.pem
```

The `umask 077` creates the file readable by you only from the start;
copying it with `scp` and `chmod`ing it afterwards would leave it readable
by others for a moment.

On the control node itself, `install -m 600 <downloaded file>
~/.config/herdr-board/github-app.pem` does the same.

The engine refuses a key file that others can read (`board doctor` says
`chmod 600 …`), and uses no App until it can read it.

## 4. Tell the engine

Add the App to `~/.config/herdr-board/config.toml` on the control node
(spec §12.1):

```toml
[github]
app_id = 123456
private_key_file = "~/.config/herdr-board/github-app.pem"
```

`~` is the control node's home folder. The engine reads `[github]` and the
key file again whenever it uses them, so it takes the App up without a
restart.

## 5. Install it on your repositories

On the App's page, select **Install App**, then the account that owns your
projects' repositories, then **Only select repositories** and choose the
repository of each project that should get pull requests. Add more later
from the same page (**Configure**).

When you add a permission to the App later, GitHub asks the account that
installed it to accept it: open **Settings → Applications → Installed
GitHub Apps → Configure** for the App and accept the request. Until then
the installation keeps the old permissions, and `board doctor` says which
one is missing. `board doctor` asks GitHub afresh each time, so it shows
the change as soon as you have accepted it; pushes use it within a minute.

## 6. Settings of each repository

- **Allow auto-merge** (repository **Settings → General → Pull
  Requests**). Without it, the engine merges a pull request itself once its
  checks pass.
- Allow the **merge method** the project uses (squash by default).
- **Protect the base branch** with a ruleset (or branch protection) that
  **requires a pull request**. The engine gives a run's node a token for
  each push it makes; an agent without a sandbox (`sandbox = "none"`) runs
  as the same user and could read it during those seconds (spec §8.6,
  §15). The token can only write the repository's contents, so a rule on
  the base branch keeps it to `board/<KEY>` branches. Profiles that must
  not be able to push at all use `sandbox = "omac"`. For a project in
  `merge` mode with `push_base = true`, such a rule refuses the board's own
  pushes unless the App may bypass it, and then the token may too: only a
  sandbox keeps agents off the base branch there.

## 7. Check it

```sh
board doctor
```

Among its lines, the App's:

```
✓ the board's GitHub App yourname-herdr-board (ID 123456): its private key reads and GitHub takes it
✓ example/dash (dash): the board's GitHub App is installed with the permissions it needs
! example/dash (dash): the App has no Actions (read): job logs in fix requests; without it, a failing check's output and link only
```

A project linked to its repository's issues (spec §14) gets a line of its
own:

```
✓ example/dash (dash, issue sync): the board's GitHub App has what the issue sync needs
```

| It says | What to do |
|---|---|
| `private_key_file … doesn't exist` | Put the key there (step 3) |
| `… can be read by others than its owner (mode 0644)` | `chmod 600` the file |
| `… isn't the App's RSA private key in PEM form` | The file isn't the downloaded `.pem`; copy it again |
| `GitHub refused the board's App …` | `app_id` isn't the App's, or the key was deleted on GitHub (generate a new one), or the control node's clock is off |
| `… isn't installed on example/dash` | Install the App on that repository (step 5) |
| `… lacks Pull requests (read and write)` | Give the permission in the App's settings, then accept it on the installation (step 5) |
| `… has no rule against direct pushes` | Add a ruleset that requires a pull request (step 6); branch protection that only blocks force pushes or requires checks doesn't count |
| `person_token_file … doesn't exist` | Put your token there, or remove the setting ([Your own token](#your-own-token-optional)) |
| `… doesn't allow auto-merge` | Allow it (step 6), or let the engine merge |

`GET /v1/health` lists a `[github]` setting the engine can't use under
`problems.forges` as well; it looks at the key files at most every 10 s.

## How the engine uses the key

- With the key it signs a short JWT, looks up the App's installation for
  each repository, and gets an **installation token** that lasts an hour,
  for its own API calls; it gets a new one five minutes before the old one
  ends.
- For each push it gets a **token for that push only**: one repository,
  Contents write (and Workflows write when the App has it). The run's node
  runs `git push` to the HTTPS address of the project's `repo` (the
  repository `board doctor` checks, whatever the clone's `origin` is) with
  the token in that one command's environment, which a credential helper
  given on the command line reads; the node's own credential helpers
  aren't asked and store nothing. The push never uses the node's own
  credentials: an `http.extraHeader` in the node's git config (such as an
  `AUTHORIZATION` header a CI checkout leaves) isn't sent, a
  `url.<base>.insteadOf` or `pushInsteadOf` (such as one that sends
  `https://github.com/` to SSH) is outdone for that push, and one git
  still prefers (a `pushInsteadOf` of the whole address) fails it, saying
  so: remove or narrow that rule on the node. The token is never written
  to a file, a worktree or the git config, never put in an agent's
  environment or terminal, and is revoked as soon as the push ends.
  Workers need HTTPS access to `github.com`. Afterwards the clone's
  `origin/board/<KEY>` is moved to what was pushed, when `origin` is that
  repository.
- A project in `merge` mode with `push_base = true` pushes its squash
  commits to `base_branch` the same way (spec §8.5). A rule on that branch
  that requires a pull request refuses them unless the App may bypass it.
  `board doctor` checks the App for such a project as for one in `pr` mode.
- The engine keeps an installation it looked up (its id and permissions)
  for a minute, and looks it up again at once when GitHub refuses a token
  for it, so a permission you give or an App you install again is taken up
  without a restart.
- The key never leaves the engine: `board doctor` asks the engine to check
  the App (`POST /v1/forges/check`), and the answer holds no key or token.

## Replacing the key

Generate a new private key on the App's page, put it in place of the old
file (step 3), check with `board doctor`, then delete the old key on the
App's page.

## Your own token (optional)

The engine uses this token for your decisions on pull requests (`pr`
mode); without it, they are posted as the App's comments.

GitHub lets no author approve its own pull request, and the App is the
author. To have your Approve and Request changes in the board posted as
you, which also meets a rule that asks for an approval, the engine can use
a token of yours (spec §8.5, Q7): a fine-grained personal access token
with Pull requests (read and write) on the projects' repositories, in a
file of mode `0600` on the control node, named by `[github]
person_token_file`. Without it, the App posts your decisions as comments,
and an approval a rule asks for is given on GitHub.

Create the file readable by you only from the start, for example with
`(umask 077; cat > ~/.config/herdr-board/github-person-token)` and the
token pasted in. `board doctor` and `/v1/health` report a file that is
missing or that others can read, as for the App's key; the App is still
used.
