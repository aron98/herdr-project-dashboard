/**
 * The plain name and the explanation of every setting (§12.5), which the
 * web board and the mods show beside its key. `SETTINGS` takes them, and a
 * test fails for a setting without them. Each says what the setting does
 * and, where it helps, when to change it, with an example for a format such
 * as `2m`.
 */
import type { InboxKind, Tier } from "../model/index.ts";

export interface SettingText {
  name: string;
  help: string;
}

const text = (name: string, help: string): SettingText => ({ name, help });

/** What an item of each kind in the inbox is about, for its weight's name and explanation. */
const INBOX_TEXTS: Readonly<Record<InboxKind, SettingText>> = {
  agent_blocked: text("Agent waits for an answer", "An agent asked a question and can't go on."),
  human_review: text("Ready for your review", "A ticket waits for you to approve it."),
  review_exhausted: text(
    "Review rounds used up",
    "The reviewer rejected a ticket as often as it may, and you decide.",
  ),
  agent_stopped: text("Agent stopped", "An agent ended, failed or couldn't start."),
  state_removed: text(
    "Ticket moved by a workflow change",
    "A ticket's state left the workflow, so it was moved to another.",
  ),
  integration_failed: text("Merge failed", "An approved ticket's branch couldn't be merged."),
  pr_closed: text("Pull request closed", "A ticket's pull request was closed without a merge."),
  pr_blocked: text("Pull request can't merge", "Something holds up a ticket's pull request."),
  pr_failed: text("Pull request step failed", "The board couldn't open, update or read one."),
  pr_merged: text(
    "Merged unexpectedly",
    "A ticket's branch was merged while the ticket couldn't follow it.",
  ),
  due: text("Due soon", "A ticket's due date is near or has passed."),
  draft: text("Draft to look at", "A planner's proposed tickets wait for you to accept them."),
  triage: text("New ticket to sort", "A new ticket waits for you to accept it into the work."),
  schedule_skipped: text(
    "Schedule skipped",
    "A scheduled ticket wasn't created, as the one before it is still open.",
  ),
  auto_done: text("Closed without you", "A ticket closed after the agent's review alone."),
  sync_conflict: text(
    "Changed here and on GitHub",
    "A linked ticket was changed on both sides, and you choose.",
  ),
  sync_failed: text("Issue sync fails", "A project's issue sync has stopped working."),
  sync_refused: text("Change from GitHub refused", "A change made on GitHub wasn't taken."),
  sync_unlinked: text("Issue gone", "A ticket's issue on GitHub is no longer there."),
  update_available: text("Update available", "A newer version of the board is out."),
  update_failed: text("Update failed", "The board couldn't check for or install an update."),
  update_done: text("Updated", "The board was updated."),
  accounts_exhausted: text(
    "Accounts used up",
    "Work waits because every account that could do it is at its limit.",
  ),
  elevation: text(
    "Asks for more permissions",
    "A ticket needs your sign-off for what its agent may do.",
  ),
};

const TIER_USE: Readonly<Record<Tier, string>> = {
  light: "light work, such as low-risk tickets",
  standard: "standard work, such as medium-risk tickets and project chats",
  strong: "hard work, such as high-risk tickets and planning",
};

const tierTexts = Object.fromEntries(
  (Object.keys(TIER_USE) as Tier[]).flatMap((tier) => [
    [
      `tiers.${tier}.<name>.model`,
      text(
        "Model",
        `The model this provider's accounts use for ${TIER_USE[tier]}, named as the agent's program names it. Without one, they don't take this work.`,
      ),
    ],
    [
      `tiers.${tier}.<name>.effort`,
      text(
        "Effort",
        `How long that model thinks on ${TIER_USE[tier]}, for example high. Empty leaves it to the agent's own setting.`,
      ),
    ],
  ]),
);

const inboxTexts = Object.fromEntries(
  Object.entries(INBOX_TEXTS).map(([kind, { name, help }]) => [
    `inbox.weights.${kind}`,
    text(name, `${help} A higher number puts it nearer the top of the inbox.`),
  ]),
);

/** The name and explanation of each setting of `SETTINGS`, by its dotted path. */
export const SETTING_TEXTS: Readonly<Record<string, SettingText>> = {
  // The engine's own.
  data_dir: text("Data folder", "Where the tickets, reviews and history are kept."),
  bind: text(
    "Listening address",
    "The address and port the engine answers at, for example 127.0.0.1:7317 for this machine only.",
  ),
  allow_public_bind: text(
    "Allow a public address",
    "Lets the engine listen on an address outside your private network. Leave it off unless the listening address is meant to be public.",
  ),
  tls_cert: text(
    "HTTPS certificate",
    "The certificate file that lets the engine answer over HTTPS by itself. Empty means plain HTTP.",
  ),
  tls_key: text("HTTPS key", "The private key file that goes with the certificate."),
  public_url: text(
    "Address for agents",
    "The address agents on other machines reach the engine at, for example https://homelab.tailnet.example:7317. Set it when they can't use the listening address.",
  ),
  web_url: text(
    "Web board's address",
    "The HTTPS address you open the web board at when a proxy such as Tailscale Serve stands in front of the engine.",
  ),
  commit_interval: text(
    "Save history every",
    "How long changes to tickets are gathered before they go into the history as one commit, for example 30s.",
  ),
  worktree_root: text(
    "Worktrees folder",
    "The folder on each worker where every ticket gets its own copy of the code.",
  ),
  // Limits and times.
  max_agents: text(
    "Agents at once",
    "How many agents may write code, plan or chat in one project at the same time. Raise it to get more done in parallel; lower it when machines or accounts can't keep up.",
  ),
  max_reviewers: text(
    "Reviewers at once",
    "How many agents may review in one project at the same time. Raise it when finished tickets queue for their review.",
  ),
  max_discovered_per_run: text(
    "New tickets per run",
    "How many follow-up tickets one agent may create while it works. 0 allows none.",
  ),
  stop_grace: text(
    "Wait for a quiet agent",
    "How long an agent may sit idle without handing in its work before it counts as stopped and you are told, for example 2m or 1h.",
  ),
  due_warning: text(
    "Warn before a due date",
    "How long before its due date a ticket shows up in the inbox, for example 2d.",
  ),
  // Review.
  "review.human": text(
    "When you review",
    "risk asks you unless the agent's review passed and the ticket is low risk; always asks you for every ticket; never closes tickets on the agent's review alone.",
  ),
  "review.max_rounds": text(
    "Review rounds",
    "How often the reviewer may reject a ticket before you are asked to decide.",
  ),
  "review.model_family": text(
    "Reviewer's models",
    "different has the code reviewed by another maker's models than wrote it, which needs accounts of two makers; any takes whichever account is next.",
  ),
  // Agents.
  "agents.<name>": text("Agent", "A program that does one kind of work, and how it is started."),
  "agents.<name>.argv": text(
    "Program",
    "The command that starts the agent and its options, each on its own, for example claude.",
  ),
  "agents.<name>.task": text(
    "How it gets its task",
    "argv gives the task to the command as it starts; send types it into the terminal afterwards, which a sandboxed agent needs.",
  ),
  "agents.<name>.sandbox": text(
    "Sandbox",
    "omac holds the agent to its ticket's code and the permissions it was given; none lets it do all that the worker's user can.",
  ),
  "agents.<name>.prompt": text(
    "Instructions",
    "The text the agent's task is made from: a built-in one such as builtin:implement, or the path of a file of yours.",
  ),
  "agents.<name>.requires": text(
    "Needs on its worker",
    "Capabilities a worker must have to run this agent, for example omac. They are names you give workers under Nodes.",
  ),
  "agents.<name>.model": text(
    "Model",
    "The model the agent always uses. Leave it empty to choose by how hard the ticket is, when you have accounts, or to use the program's own default.",
  ),
  "agents.<name>.effort": text(
    "Effort",
    "How long the model thinks before it acts, for example low, medium or high. More is slower and uses up an account sooner.",
  ),
  // Nodes.
  default_node: text(
    "Worker to use first",
    "Where work runs unless it needs something that machine lacks. self is the machine the engine runs on.",
  ),
  "nodes.<name>": text("Node", "A machine the board uses."),
  "nodes.<name>.roles": text(
    "What it does",
    "control runs the engine, which exactly one machine does; worker runs agents; client only shows the board.",
  ),
  "nodes.<name>.runtime": text(
    "Name in herdr-core",
    "The machine's name in hc machine ls on the machine the engine runs on. The engine's own machine needs none.",
  ),
  "nodes.<name>.max_agents": text(
    "Agents at once here",
    "How many agents may run on this machine at the same time, over all projects. Set it for a machine that gets slow.",
  ),
  "nodes.<name>.capabilities": text(
    "What it offers",
    "Names for what this machine has and others may not, for example gpu or company-vpn. Work that needs one only runs where it is listed.",
  ),
  "nodes.<name>.engine_url": text(
    "Engine's address from here",
    "The address agents on this machine reach the engine at, when it differs from the one for all agents, for example https://homelab.tailnet.example:7317.",
  ),
  "nodes.<name>.git_author": text(
    "Commit author",
    "The name and address on commits made here, for example Board Agent <agent@example.com>. Empty uses the machine's own git settings.",
  ),
  // Accounts.
  "accounts.<name>": text("Account", "A subscription or API access that agents work with."),
  "accounts.<name>.provider": text(
    "Provider",
    "Who serves the models, for example anthropic or openai. The models by tier are set for each provider.",
  ),
  "accounts.<name>.kind": text(
    "Kind",
    "subscription for a plan with usage limits, api for access that is paid by use.",
  ),
  "accounts.<name>.harness": text(
    "Agent program",
    "The program that uses this account: claude is Claude Code, opencode is OpenCode.",
  ),
  "accounts.<name>.family": text(
    "Maker of its models",
    "Used to have code reviewed by another maker's models. Set it only when the provider serves someone else's models; otherwise it is the provider.",
  ),
  "accounts.<name>.models": text(
    "Models it may use",
    "Limits the account to these models. Empty allows every model set for its provider.",
  ),
  "accounts.<name>.limits": text(
    "Usage windows",
    "How often its limits start again, for example 5h and 7d. Used to guess when it is free again if its limit message gives no time.",
  ),
  "accounts.<name>.use_extra_usage": text(
    "Go on with paid usage",
    "true keeps working at extra cost once the subscription's limit is reached; false moves the work to the next account.",
  ),
  "accounts.<name>.env": text(
    "Where its login is",
    "Variables that point the program at this account's login on each worker, for example CLAUDE_CONFIG_DIR=~/.claude-company. Needed for two accounts of the same program; never put a key or password here.",
  ),
  "pool.order": text(
    "Order of use",
    "The accounts in the order they are tried: work goes to the first one that isn't at its limit. Every account is listed once.",
  ),
  ...tierTexts,
  // GitHub.
  "github.app_id": text(
    "App ID",
    "The number of your GitHub App, from the App's settings page on GitHub. The board opens pull requests and syncs issues as this App.",
  ),
  "github.private_key_file": text(
    "App's key file",
    "Where the App's private key is on the engine's machine, for example ~/.config/herdr-board/github-app.pem. Only the path is kept here, never the key.",
  ),
  "github.person_token_file": text(
    "Your token's file",
    "A file with a GitHub token of yours, so that your approvals show under your name. Without it, the App posts them.",
  ),
  "github.poll_interval": text(
    "Look for changes every",
    "How often pull requests and linked issues are read, for example 60s. Longer is easier on GitHub's request limit.",
  ),
  // Chat.
  "chat.idle_timeout": text(
    "End a quiet chat after",
    "How long an open chat may go without a message before its agent is ended, for example 30m. You can open it again.",
  ),
  "chat.keep": text(
    "Keep ended chats for",
    "How long after its last message an ended chat is deleted, for example 30d.",
  ),
  ...inboxTexts,
  // Permission sets.
  "permissions.<name>": text("Permission set", "A named list of what an agent may do on top."),
  "permissions.<name>.description": text(
    "What it is for",
    "One line you see when a ticket asks for this set, for example Install dependencies.",
  ),
  "permissions.<name>.read": text(
    "Folders it may read",
    "Files and folders on the worker the agent may read besides its ticket's code, for example ~/datasets.",
  ),
  "permissions.<name>.write": text(
    "Folders it may change",
    "Folders on the worker the agent may write to besides its ticket's code, for example ~/.bun/install/cache.",
  ),
  "permissions.<name>.network": text(
    "Hosts it may reach",
    "Internet hosts the agent may connect to, for example registry.npmjs.org or *.example.com:443.",
  ),
  "permissions.<name>.skills": text(
    "Tools it gets",
    "omac skills made available to the agent, for example mail.",
  ),
  "permissions.<name>.secrets": text(
    "Secrets it gets",
    "Names of omac secrets passed to the agent, for example team-mail. The secrets themselves stay in omac.",
  ),
  "permissions.<name>.git_push": text(
    "May push",
    "Lets the agent push to the project's repository by itself, which needs an SSH address. The board's own pushes don't need it.",
  ),
  "permissions.<name>.requires": text(
    "Needs on its worker",
    "Capabilities a worker must have to run an agent with this set, for example mail.",
  ),
  // A project's own.
  slug: text("Short name", "The project's name in addresses and commands, and of its folder."),
  name: text("Name", "What the project is called in the views."),
  key_prefix: text("Ticket prefix", "What every ticket's key starts with: DASH gives DASH-1."),
  repo: text(
    "Repository",
    "The address workers clone the code from, for example git@github.com:example/app.git.",
  ),
  base_branch: text(
    "Main branch",
    "The branch tickets start from and are merged into, for example main. Empty uses the repository's default.",
  ),
  "nodes.<name>.clone": text(
    "Folder of the code",
    "Where the repository is on this worker, for example ~/src/app; it is cloned there if missing. Empty uses a folder of the board's own.",
  ),
  "placement.requires": text(
    "Needs on its workers",
    "Capabilities a worker must have for any work on this project, for example company-vpn.",
  ),
  "integrate.mode": text(
    "How work is merged",
    "pr opens a pull request for each ticket and closes the ticket once it is merged; merge merges the branch on the worker when you approve; none leaves the branch alone.",
  ),
  "integrate.merge_method": text(
    "Merge method",
    "How a pull request is merged: squash makes one commit, merge keeps all commits with a merge commit, rebase puts them on top one by one. The repository must allow it.",
  ),
  "integrate.max_fix_runs": text(
    "Automatic fixes",
    "How often an agent may try to fix failing checks or conflicts of a pull request before you are asked.",
  ),
  "integrate.push_base": text(
    "Push after merging",
    "With merge, also pushes the merged main branch to the repository. Otherwise it stays on the worker.",
  ),
  keep_worktrees: text(
    "Keep closed tickets' code for",
    "How long a closed ticket's copy of the code stays on its worker, for example 7d. Shorten it when disks fill up.",
  ),
  "cleanup.terminals": text(
    "Close agents' terminals",
    "at_close removes an agent's terminal as its ticket closes; with_worktrees keeps it as long as the ticket's code.",
  ),
  "sync.forge": text("Service", "Where the issues are. GitHub is the only one so far."),
  "sync.repo": text(
    "Repository with the issues",
    "The repository whose issues are kept in step with the tickets, for example example/app.",
  ),
  "sync.direction": text(
    "Direction",
    "two_way takes changes from GitHub too; export only writes the board's tickets to GitHub.",
  ),
  "sync.status": text(
    "Show the state as",
    "label puts the ticket's state on its issue as a label; project sets it in an organization's project; none leaves it out.",
  ),
  "sync.project": text(
    "GitHub project",
    "The organization's project that shows the state, for example https://github.com/orgs/example/projects/3. Only for the state shown in a project.",
  ),
  "sync.people": text(
    "Your GitHub logins",
    "Only changes by these accounts are taken from GitHub, and they count as yours: they can accept and approve tickets. For example octocat.",
  ),
  "sync.comments": text("Sync comments", "Copies comments between a ticket and its issue."),
  "sync.export_closed": text(
    "Also send closed tickets",
    "Makes issues for tickets that were closed before they were ever on GitHub.",
  ),
  "permissions.approved": text(
    "Given without asking",
    "Permission sets this project's tickets get without your sign-off, for example registries. Whoever asks for one gets it, agents included.",
  ),
};
