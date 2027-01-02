/**
 * `board project pause | resume | delete` and, for every project at once,
 * `board pause | resume` (§7.1, §13.4). Deleting prints what the project
 * holds, then asks for its name.
 */
import type { PauseResult, RemovalPreview, RemovalResult } from "@herdr-board/core";
import {
  pauseDone,
  pausePath,
  projectPath,
  removalBody,
  removalDone,
  removalLines,
  removalNamed,
  removalPath,
  resumeDone,
} from "@herdr-board/core/view-actions";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { terminalPrompt } from "../setup/ask.ts";
import { print } from "./board.ts";
import { terminalAsk } from "./mods.ts";

export const PAUSE_USAGE = `Usage: board pause [--finish | --end]

Pauses every project: no run, review, rework, planning or schedule starts
until board resume. --finish lets the running agents finish, --end ends them
now; without either, board asks on a terminal, and lets them finish otherwise.`;

export const RESUME_USAGE = `Usage: board resume

Lifts the pause of every project. One that was paused by itself stays paused
(board project resume <slug>).`;

export async function pauseCommand(argv: readonly string[], context: CliContext): Promise<number> {
  return pause(null, argv, context, PAUSE_USAGE);
}

export async function resumeCommand(argv: readonly string[], context: CliContext): Promise<number> {
  return resume(null, argv, context, RESUME_USAGE);
}

export async function projectPause(
  argv: readonly string[],
  context: CliContext,
  usage: string,
): Promise<number> {
  return pause("one", argv, context, usage);
}

export async function projectResume(
  argv: readonly string[],
  context: CliContext,
  usage: string,
): Promise<number> {
  return resume("one", argv, context, usage);
}

/** Pauses the project the command line names, or everything (`null`). */
async function pause(
  which: "one" | null,
  argv: readonly string[],
  context: CliContext,
  usage: string,
): Promise<number> {
  const args = parseArgs(argv, { finish: "boolean", end: "boolean" });
  const [slug = null] = positionals(args, which === null ? [] : ["the project's slug"], usage);
  const isFinish = args.booleans.has("finish");
  let isEnd = args.booleans.has("end");
  if (isFinish && isEnd) throw new UsageError(`--finish and --end exclude each other\n\n${usage}`);
  const client = await EngineClient.connect(context);
  const send = (agents: "finish" | "end") =>
    client.post<PauseResult>(pausePath(slug, "pause"), { agents }, { slow: true });
  // Paused before the question, so nothing starts while the person thinks.
  let result = await send(isEnd ? "end" : "finish");
  if (!isFinish && !isEnd && result.running.length > 0) {
    const ask = context.ask ?? terminalAsk(context);
    const question = `${pauseDone(slug, "finish", result).text} End them now instead?`;
    if ((await ask(question)) === true) {
      isEnd = true;
      result = await send("end");
    }
  }
  print(context, result, [pauseDone(slug, isEnd ? "end" : "finish", result).text]);
  return 0;
}

async function resume(
  which: "one" | null,
  argv: readonly string[],
  context: CliContext,
  usage: string,
): Promise<number> {
  const args = parseArgs(argv, {});
  const [slug = null] = positionals(args, which === null ? [] : ["the project's slug"], usage);
  const client = await EngineClient.connect(context);
  const result = await client.post<PauseResult>(pausePath(slug, "resume"));
  print(context, result, [resumeDone(slug).text]);
  return 0;
}

export async function projectDelete(
  argv: readonly string[],
  context: CliContext,
  usage: string,
): Promise<number> {
  const args = parseArgs(argv, {
    name: "string",
    "close-pull-requests": "boolean",
    "dry-run": "boolean",
  });
  const [slug] = positionals(args, ["the project's slug"], usage) as [string];
  const client = await EngineClient.connect(context);
  const preview = await client.call<RemovalPreview>("GET", removalPath(slug), undefined, {
    slow: true,
  });
  if (args.booleans.has("dry-run")) {
    print(context, preview, removalLines(preview));
    return 0;
  }
  // Before anything is deleted, and beside the answer that --json prints.
  for (const line of removalLines(preview)) (context.json ? context.err : context.out)(line);
  const question = `Type the project's name, ${preview.name}, to delete it: `;
  const typed = args.strings.get("name") ?? (await (context.prompt ?? terminalPrompt)(question));
  if (typed === undefined) {
    throw new CliError(`not deleted: pass --name "${preview.name}" to confirm it`);
  }
  if (!removalNamed(preview, typed)) {
    throw new CliError(`not deleted: "${typed.trim()}" isn't its name, ${preview.name}`);
  }
  const body = removalBody(preview, typed, args.booleans.has("close-pull-requests"));
  const result = await client.call<RemovalResult>("DELETE", projectPath(slug), body, {
    slow: true,
  });
  print(context, result, removalDone(result));
  return 0;
}
