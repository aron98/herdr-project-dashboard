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
import {
  inboxCommand,
  projectCommand,
  ticketCommand,
  WORKFLOW_USAGE,
  workflowCommand,
} from "./commands/board.ts";
import { engineCommand, initCommand } from "./commands/engine.ts";
import type { CliContext } from "./context.ts";

export const USAGE = `Usage: board [--json] <command> …

Commands:
  init                       Create the config and the data folder
  engine start | status      Run the engine as a herdr-core terminal; report on it
  project add <slug> …       Create a project
  ticket new | show | list | edit | move
  inbox [dismiss <id>]       The ranked inbox
  workflow show | validate <project>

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
};

export type CliOptions = Partial<Omit<CliContext, "json">>;

/** Runs `board` with its arguments; resolves with the exit code. */
export async function main(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const home = options.home ?? homedir();
  const json = argv.includes("--json");
  const help = argv.includes("--help") || argv.includes("-h");
  const rest = argv.filter((a) => a !== "--json" && a !== "--help" && a !== "-h");
  const context: CliContext = {
    home,
    configDir: options.configDir ?? defaultConfigDir(home),
    env: options.env ?? process.env,
    out: options.out ?? ((text) => console.log(text)),
    err: options.err ?? ((text) => console.error(text)),
    json,
    ...(options.runtime ? { runtime: options.runtime } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.startTimeoutMs !== undefined ? { startTimeoutMs: options.startTimeoutMs } : {}),
    ...(options.startPollMs !== undefined ? { startPollMs: options.startPollMs } : {}),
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
