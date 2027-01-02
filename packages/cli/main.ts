#!/usr/bin/env bun
/**
 * `board`: the command line (§13.4), a thin client of the engine's API for
 * the person and for agents. `board init` and `board engine` also work with
 * this machine's config and herdr-core.
 */
import { homedir } from "node:os";
import { versionLine } from "@herdr-board/core";
import { ENGINE_VERSION } from "@herdr-board/engine";
import { defaultConfigDir } from "@herdr-board/engine/main";
import { UsageError } from "./args.ts";
import { CliError } from "./client.ts";
import { ACCOUNTS_USAGE, accountsCommand } from "./commands/accounts.ts";
import { ATTACH_USAGE, attachCommand } from "./commands/attach.ts";
import {
  INBOX_USAGE,
  inboxCommand,
  PROJECT_USAGE,
  projectCommand,
  TICKET_USAGE,
  ticketCommand,
  WORKFLOW_USAGE,
  workflowCommand,
} from "./commands/board.ts";
import { CHAT_USAGE, chatCommand } from "./commands/chat.ts";
import { DOCTOR_USAGE, doctorCommand } from "./commands/doctor.ts";
import { DRAFT_USAGE, draftCommand, PLAN_USAGE, planCommand } from "./commands/draft.ts";
import { ENGINE_USAGE, engineCommand, INIT_USAGE, initCommand } from "./commands/engine.ts";
import { INSTALL_USAGE } from "./commands/engine-install.ts";
import { MOVE_USAGE } from "./commands/engine-move.ts";
import { UPDATE_USAGE } from "./commands/engine-update.ts";
import { MODS_USAGE, modsCommand } from "./commands/mods.ts";
import { NODES_USAGE, nodesCommand } from "./commands/nodes.ts";
import { ADD_USAGE } from "./commands/nodes-add.ts";
import { CHECK_USAGE } from "./commands/nodes-check.ts";
import { SETUP_USAGE } from "./commands/nodes-setup.ts";
import { PERMISSIONS_USAGE, permissionsCommand } from "./commands/permissions.ts";
import { PAUSE_USAGE, pauseCommand, RESUME_USAGE, resumeCommand } from "./commands/projects.ts";
import { REVIEW_USAGE, reviewCommand } from "./commands/review.ts";
import { RUN_USAGE, runCommand } from "./commands/run.ts";
import { SCHEDULE_USAGE, scheduleCommand } from "./commands/schedule.ts";
import { SETUP_GUIDE_USAGE, setupCommand } from "./commands/setup.ts";
import { SUBMIT_USAGE, submitCommand } from "./commands/submit.ts";
import { SYNC_USAGE, syncCommand } from "./commands/sync.ts";
import { TOKEN_USAGE, tokenCommand } from "./commands/token.ts";
import type { CliContext } from "./context.ts";
import { commandProgress } from "./progress.ts";

export const USAGE = `Usage: board [--json] <command> …

Commands:
  setup                      Set up the engine, guided: where it runs, how it's reached
  doctor                     Check the setup and every node now; say what to fix
  init                       Create the config and the data folder
  engine start | status      Run the engine as a herdr-core terminal; report on it
  engine install --on <node> Put the engine on an always-on node; connect to it
  engine move --to <node>    Move the engine and its data to an always-on node
  engine update [--check]    Install the newest engine release now, or check
  project add <slug> …       Create a project
  project pause | resume | delete <slug>
                               Start nothing in it; go on; delete it
  pause [--end] | resume     Start nothing in any project; go on
  ticket new | show | list | edit | move | accept
  inbox [dismiss <id>]       The ranked inbox
  workflow show | validate <project>
  schedule list | show | new | edit | enable | disable | delete
  sync status | link | unlink | now | resolve
                               A project's GitHub issue sync
  plan <project> "<prompt>"  Start a planning run that drafts tickets
  draft submit | show | accept | discard
  chat <project>             Talk to an agent about the project's tickets
  chat list | end | rename | delete | reply
  submit <KEY> --summary …   Finish an implementation run (an agent, in its run)
  attach <KEY>               The ticket's agent terminal here (ctrl+\\ detaches)
  run restart | cancel | take-over <run|KEY>  Act on a run, or a ticket's latest
  accounts [clear <name>]    The account pool and its usage-limit marks; clear one
  nodes add <name> --ssh <target> | --tunnel  Add a worker, guided
  nodes check                What this machine's agents lack (login, trust)
  nodes connect              Show the workers' agents in the Herdr app here
  nodes setup --on <host>    Put board on a worker; check what its runs need
  review submit <KEY> --file …  Submit a review (a review run's agent)
  mods install | uninstall   Put the board's mods into the Herdr app; take them out
  permissions                The permission sets: what each adds, who pre-approves it
  permissions approve | refuse <KEY>  Sign off the sets a ticket asks for
  token rotate               Replace the human token; end every web session

Every command takes --json to print the engine's answer as JSON.
Run board <command> --help for a command's options.

The engine is found through BOARD_URL and BOARD_TOKEN, else
~/.config/herdr-board/client.toml (url, token_file), else
http://127.0.0.1:7317 with ~/.config/herdr-board/token.`;

type Command = (argv: readonly string[], context: CliContext) => Promise<number>;

export const COMMANDS: Readonly<Record<string, Command>> = {
  init: initCommand,
  engine: engineCommand,
  project: projectCommand,
  pause: pauseCommand,
  resume: resumeCommand,
  ticket: ticketCommand,
  inbox: inboxCommand,
  workflow: workflowCommand,
  schedule: scheduleCommand,
  sync: syncCommand,
  submit: submitCommand,
  attach: attachCommand,
  run: runCommand,
  accounts: accountsCommand,
  nodes: nodesCommand,
  doctor: doctorCommand,
  plan: planCommand,
  draft: draftCommand,
  chat: chatCommand,
  review: reviewCommand,
  mods: modsCommand,
  token: tokenCommand,
  setup: setupCommand,
  permissions: permissionsCommand,
};

/**
 * Each command's usage, and its subcommands' (by name), for `--help`: help
 * is printed from here, never by running the command, so it has no side
 * effects. The same usage follows a refused command line.
 */
export interface CommandHelp {
  usage: string;
  subcommands?: Readonly<Record<string, string>>;
  /** The command also runs without a subcommand, taking options instead (`board inbox`). */
  bare?: boolean;
  /** Its first argument may also be one of its own (`board chat <project>`). */
  ownArgument?: boolean;
}

function subs(names: readonly string[], usage: string): Record<string, string> {
  return Object.fromEntries(names.map((n) => [n, usage]));
}

export const HELP: Readonly<Record<string, CommandHelp>> = {
  init: { usage: INIT_USAGE },
  engine: {
    usage: ENGINE_USAGE,
    subcommands: {
      ...subs(["start", "status"], ENGINE_USAGE),
      install: INSTALL_USAGE,
      move: MOVE_USAGE,
      update: UPDATE_USAGE,
    },
  },
  project: {
    usage: PROJECT_USAGE,
    subcommands: subs(["add", "pause", "resume", "delete"], PROJECT_USAGE),
  },
  pause: { usage: PAUSE_USAGE },
  resume: { usage: RESUME_USAGE },
  ticket: {
    usage: TICKET_USAGE,
    subcommands: subs(["new", "show", "list", "edit", "move", "accept"], TICKET_USAGE),
  },
  inbox: { usage: INBOX_USAGE, subcommands: subs(["dismiss"], INBOX_USAGE), bare: true },
  workflow: { usage: WORKFLOW_USAGE, subcommands: subs(["show", "validate"], WORKFLOW_USAGE) },
  schedule: {
    usage: SCHEDULE_USAGE,
    subcommands: subs(
      ["list", "show", "new", "edit", "enable", "disable", "delete"],
      SCHEDULE_USAGE,
    ),
  },
  sync: {
    usage: SYNC_USAGE,
    subcommands: subs(["status", "link", "unlink", "now", "resolve"], SYNC_USAGE),
  },
  submit: { usage: SUBMIT_USAGE },
  attach: { usage: ATTACH_USAGE },
  run: { usage: RUN_USAGE, subcommands: subs(["restart", "cancel", "take-over"], RUN_USAGE) },
  accounts: { usage: ACCOUNTS_USAGE, subcommands: subs(["clear"], ACCOUNTS_USAGE), bare: true },
  nodes: {
    usage: NODES_USAGE,
    subcommands: { add: ADD_USAGE, check: CHECK_USAGE, connect: NODES_USAGE, setup: SETUP_USAGE },
  },
  setup: { usage: SETUP_GUIDE_USAGE },
  doctor: { usage: DOCTOR_USAGE },
  plan: { usage: PLAN_USAGE },
  draft: {
    usage: DRAFT_USAGE,
    subcommands: subs(["submit", "show", "accept", "discard"], DRAFT_USAGE),
  },
  chat: {
    usage: CHAT_USAGE,
    bare: true,
    ownArgument: true,
    subcommands: subs(["list", "end", "rename", "delete", "reply"], CHAT_USAGE),
  },
  review: { usage: REVIEW_USAGE, subcommands: subs(["submit"], REVIEW_USAGE) },
  mods: { usage: MODS_USAGE, subcommands: subs(["install", "uninstall"], MODS_USAGE) },
  token: { usage: TOKEN_USAGE, subcommands: subs(["rotate"], TOKEN_USAGE) },
  permissions: {
    usage: PERMISSIONS_USAGE,
    bare: true,
    subcommands: subs(["approve", "refuse", "request"], PERMISSIONS_USAGE),
  },
};

/** The usage of `board <name> [sub]`: the subcommand's if it has one, else the command's. */
function usageOf(help: CommandHelp, sub: string | undefined): string {
  return (sub === undefined ? undefined : help.subcommands?.[sub]) ?? help.usage;
}

/** The names of the commands. */
export const COMMAND_NAMES: readonly string[] = Object.keys(COMMANDS);

export type CliOptions = Partial<Omit<CliContext, "json">>;

/** Runs `board` with its arguments; resolves with the exit code. */
export async function main(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const home = options.home ?? homedir();
  const { rest, json, help } = globalFlags(argv);
  const out = options.out ?? ((text: string) => console.log(text));
  const err = options.err ?? ((text: string) => console.error(text));
  // The spinner draws on standard error when it is a terminal (and nobody
  // took the output over, as tests do); other output first takes it away.
  const progress = commandProgress(options, err);
  const context: CliContext = {
    home,
    configDir: options.configDir ?? defaultConfigDir(home),
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    out: (text) => {
      progress.clear();
      out(text);
    },
    err: (text) => {
      progress.clear();
      err(text);
    },
    json,
    progress,
    ...(options.stdin ? { stdin: options.stdin } : {}),
    ...(options.runtime ? { runtime: options.runtime } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.startTimeoutMs !== undefined ? { startTimeoutMs: options.startTimeoutMs } : {}),
    ...(options.startPollMs !== undefined ? { startPollMs: options.startPollMs } : {}),
    ...(options.updatingRetryMs !== undefined ? { updatingRetryMs: options.updatingRetryMs } : {}),
    ...(options.updatingPollMs !== undefined ? { updatingPollMs: options.updatingPollMs } : {}),
    ...(options.ask ? { ask: options.ask } : {}),
    ...(options.prompt ? { prompt: options.prompt } : {}),
    ...(options.herdrApp ? { herdrApp: options.herdrApp } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.arch !== undefined ? { arch: options.arch } : {}),
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...(options.cloneWaitMs !== undefined ? { cloneWaitMs: options.cloneWaitMs } : {}),
    ...(options.releaseKeys !== undefined ? { releaseKeys: options.releaseKeys } : {}),
    ...(options.exec ? { exec: options.exec } : {}),
    ...(options.spawnBuild ? { spawnBuild: options.spawnBuild } : {}),
    ...(options.compiled !== undefined ? { compiled: options.compiled } : {}),
    ...(options.addMachine ? { addMachine: options.addMachine } : {}),
    ...(options.terminal ? { terminal: options.terminal } : {}),
    ...(options.chatInput ? { chatInput: options.chatInput } : {}),
    ...(options.webSocket ? { webSocket: options.webSocket } : {}),
  };
  const [name, ...args] = rest;
  if (name === "--version" || name === "-v" || name === "version") {
    context.out(versionLine(ENGINE_VERSION));
    return 0;
  }
  const command = name === undefined ? undefined : COMMANDS[name];
  const commandHelp = name === undefined ? undefined : HELP[name];
  if (command === undefined || commandHelp === undefined) {
    if (name !== undefined && !help) {
      context.err(`board: unknown command ${name}\n\n${USAGE}`);
      return 2;
    }
    context.out(USAGE);
    return 0;
  }
  const first = commandHelp.subcommands ? args[0] : undefined;
  // Without a subcommand, a bare command reads its first argument as an option.
  const own =
    commandHelp.ownArgument &&
    first !== undefined &&
    commandHelp.subcommands?.[first] === undefined;
  const sub = (commandHelp.bare && first?.startsWith("-")) || own ? undefined : first;
  if (sub?.startsWith("-") && sub !== "--") {
    // An option where the subcommand belongs.
    context.err(`board: unknown option ${sub.split("=")[0]}\n\n${commandHelp.usage}`);
    return 2;
  }
  if (help) {
    // Printed from the table, never by running the command: no side effects.
    if (sub !== undefined && commandHelp.subcommands?.[sub] === undefined) {
      context.err(`board: unknown command ${name} ${sub}\n\n${commandHelp.usage}`);
      return 2;
    }
    context.out(usageOf(commandHelp, sub));
    return 0;
  }
  // The table names every subcommand: one it doesn't list isn't run, so the
  // help can't leave out a subcommand that works.
  if (
    commandHelp.subcommands &&
    sub !== undefined &&
    sub !== "--" &&
    commandHelp.subcommands[sub] === undefined
  ) {
    context.err(`board: unknown command ${name} ${sub}\n\n${commandHelp.usage}`);
    return 2;
  }
  return run(() => command(args, context), context, usageOf(commandHelp, sub));
}

/**
 * The command options that take no value (`boolean` in args.ts), of every
 * command; `flags.test.ts` checks that none is missing.
 */
export const BOOLEAN_OPTIONS: ReadonlySet<string> = new Set([
  "--tailscale-serve",
  "--yes",
  "--ask-again",
  "--no-check",
  "--tunnel",
  "--trust",
  "--no-comments",
  "--export-closed",
  "--dry-run",
  "--check",
  "--new",
  "--runs",
  "--history",
  "--finish",
  "--end",
  "--close-pull-requests",
]);

/**
 * Takes `--json`, `--help` and `-h` out of `argv` wherever a command would
 * read them as options: not after `--`, and not as the value of an option
 * before them. A command option takes a value (args.ts), except those in
 * {@link BOOLEAN_OPTIONS}, so any other `--name` without `=` takes the next
 * argument. A path option (`path` in args.ts) refuses a value that starts
 * with `-`, so `board init --data-dir --help` is refused rather than
 * making a folder named `--help`.
 */
export function globalFlags(argv: readonly string[]): {
  rest: string[];
  json: boolean;
  help: boolean;
} {
  const rest: string[] = [];
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else {
      rest.push(arg);
      // An option's value is passed on as it is, whatever it looks like.
      if (
        arg.startsWith("--") &&
        !arg.includes("=") &&
        !BOOLEAN_OPTIONS.has(arg) &&
        i + 1 < argv.length
      ) {
        rest.push(argv[++i] as string);
      }
    }
  }
  return { rest, json, help };
}

/** Runs a command; a refused command line exits with 2 and the command's usage. */
async function run(fn: () => Promise<number>, context: CliContext, usage: string): Promise<number> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof UsageError) {
      const { message } = error;
      context.err(`board: ${message.includes("Usage:") ? message : `${message}\n\n${usage}`}`);
      return 2;
    }
    if (error instanceof CliError) {
      if (context.json && error.body) context.out(JSON.stringify(error.body));
      context.err(`board: ${error.message}`);
      return error.exitCode;
    }
    context.err(`board: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export { WORKFLOW_USAGE };

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
