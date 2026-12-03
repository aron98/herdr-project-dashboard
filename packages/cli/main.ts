#!/usr/bin/env bun
/**
 * `board`: the command line (§13.4), a thin client of the engine's API for
 * the person and for agents. `board init` and `board engine` also work with
 * this machine's config and herdr-core.
 */
import { homedir } from "node:os";
import { ENGINE_VERSION } from "@herdr-board/engine";
import { defaultConfigDir } from "@herdr-board/engine/main";
import { UsageError } from "./args.ts";
import { CliError } from "./client.ts";
import { attachCommand } from "./commands/attach.ts";
import {
  inboxCommand,
  projectCommand,
  ticketCommand,
  WORKFLOW_USAGE,
  workflowCommand,
} from "./commands/board.ts";
import { draftCommand, planCommand } from "./commands/draft.ts";
import { engineCommand, initCommand } from "./commands/engine.ts";
import { modsCommand } from "./commands/mods.ts";
import { nodesCommand } from "./commands/nodes.ts";
import { reviewCommand } from "./commands/review.ts";
import { scheduleCommand } from "./commands/schedule.ts";
import { submitCommand } from "./commands/submit.ts";
import { tokenCommand } from "./commands/token.ts";
import type { CliContext } from "./context.ts";

export const USAGE = `Usage: board [--json] <command> …

Commands:
  init                       Create the config and the data folder
  engine start | status      Run the engine as a herdr-core terminal; report on it
  engine install --on <node> Put the engine on an always-on node; connect to it
  engine move --to <node>    Move the engine and its data to an always-on node
  project add <slug> …       Create a project
  ticket new | show | list | edit | move
  inbox [dismiss <id>]       The ranked inbox
  workflow show | validate <project>
  schedule list | show | new | edit | enable | disable | delete
  plan <project> "<prompt>"  Start a planning run that drafts tickets
  draft submit | show | accept | discard
  submit <KEY> --summary …   Finish an implementation run (an agent, in its run)
  attach <KEY>               The ticket's agent terminal here (ctrl+\\ detaches)
  nodes connect              Show the workers' agents in the Herdr app here
  review submit <KEY> --file …  Submit a review (a review run's agent)
  mods install | uninstall   Put the board's mods into the Herdr app; take them out
  token rotate               Replace the human token; end every web session

Every command takes --json to print the engine's answer as JSON.
Run board <command> --help for a command's options.

The engine is found through BOARD_URL and BOARD_TOKEN, else
~/.config/herdr-board/client.toml (url, token_file), else
http://127.0.0.1:7317 with ~/.config/herdr-board/token.`;

type Command = (argv: readonly string[], context: CliContext) => Promise<number>;

const COMMANDS: Record<string, Command> = {
  init: initCommand,
  engine: engineCommand,
  project: projectCommand,
  ticket: ticketCommand,
  inbox: inboxCommand,
  workflow: workflowCommand,
  schedule: scheduleCommand,
  submit: submitCommand,
  attach: attachCommand,
  nodes: nodesCommand,
  plan: planCommand,
  draft: draftCommand,
  review: reviewCommand,
  mods: modsCommand,
  token: tokenCommand,
};

export type CliOptions = Partial<Omit<CliContext, "json">>;

/** Runs `board` with its arguments; resolves with the exit code. */
export async function main(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const home = options.home ?? homedir();
  const { rest, json, help } = globalFlags(argv);
  const context: CliContext = {
    home,
    configDir: options.configDir ?? defaultConfigDir(home),
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    out: options.out ?? ((text) => console.log(text)),
    err: options.err ?? ((text) => console.error(text)),
    json,
    ...(options.runtime ? { runtime: options.runtime } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.startTimeoutMs !== undefined ? { startTimeoutMs: options.startTimeoutMs } : {}),
    ...(options.startPollMs !== undefined ? { startPollMs: options.startPollMs } : {}),
    ...(options.ask ? { ask: options.ask } : {}),
    ...(options.herdrApp ? { herdrApp: options.herdrApp } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.cloneWaitMs !== undefined ? { cloneWaitMs: options.cloneWaitMs } : {}),
    ...(options.exec ? { exec: options.exec } : {}),
    ...(options.buildEngine ? { buildEngine: options.buildEngine } : {}),
    ...(options.addMachine ? { addMachine: options.addMachine } : {}),
    ...(options.terminal ? { terminal: options.terminal } : {}),
    ...(options.webSocket ? { webSocket: options.webSocket } : {}),
  };
  const [name, ...args] = rest;
  if (name === "--version" || name === "-v" || name === "version") {
    context.out(ENGINE_VERSION);
    return 0;
  }
  const command = name === undefined ? undefined : COMMANDS[name];
  if (help || command === undefined) {
    if (help && command !== undefined) {
      // A command's own usage: what it prints for no arguments.
      return run(() => command([], context), context, true);
    }
    if (name !== undefined && !help) {
      context.err(`board: unknown command ${name}\n\n${USAGE}`);
      return 2;
    }
    context.out(USAGE);
    return 0;
  }
  return run(() => command(args, context), context, false);
}

/**
 * The command options that take no value (`boolean` in args.ts), of every
 * command; `flags.test.ts` checks that none is missing.
 */
export const BOOLEAN_OPTIONS: ReadonlySet<string> = new Set(["--yes", "--ask-again", "--no-check"]);

/**
 * Takes `--json`, `--help` and `-h` out of `argv` wherever a command would
 * read them as options: not after `--`, and not as the value of an option
 * before them. A command option takes a value (args.ts), except those in
 * {@link BOOLEAN_OPTIONS}, so any other `--name` without `=` takes the next
 * argument.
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

async function run(
  fn: () => Promise<number>,
  context: CliContext,
  helpOnly: boolean,
): Promise<number> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof UsageError) {
      if (helpOnly) {
        context.out(error.message.slice(error.message.indexOf("Usage:")));
        return 0;
      }
      context.err(`board: ${error.message}`);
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
