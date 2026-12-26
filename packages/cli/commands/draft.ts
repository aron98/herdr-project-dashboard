/**
 * Planning runs and drafts (§9.1, §13.4): `board plan <project> "<prompt>"`
 * starts a planning run; the planner submits its draft with `board draft
 * submit --file draft.json` (with its run token); the person reads, accepts
 * or discards it with `board draft show | accept | discard <id>`.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Draft, DraftTicket, Run, Ticket } from "@herdr-board/core";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { print, unknown } from "./board.ts";

export const PLAN_USAGE = `Usage: board plan <project> "<prompt>"
       board plan <project> --prompt-file <path>

Starts a planning run: an agent breaks the prompt down into a draft of
tickets, which shows up in the inbox.`;

export const DRAFT_USAGE = `Usage: board draft submit --file <draft.json>
       board draft show <id>
       board draft accept <id> [--file <edited draft.json>]
       board draft discard <id>

submit is for a planning run's agent, or a chat's. accept creates the checked tickets;
with --file, the tickets of that file instead of the stored ones.`;

export async function planCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { "prompt-file": "path" });
  const file = args.strings.get("prompt-file");
  const [project, given] = args.positionals;
  if (project === undefined) throw new UsageError(`missing the project\n\n${PLAN_USAGE}`);
  if (args.positionals.length > (file === undefined ? 2 : 1)) {
    throw new UsageError(`unexpected argument ${args.positionals.at(-1)}\n\n${PLAN_USAGE}`);
  }
  const prompt = file === undefined ? given : await readText(context, file);
  if (prompt === undefined || prompt.trim() === "") {
    throw new UsageError(`missing the prompt\n\n${PLAN_USAGE}`);
  }
  const client = await EngineClient.connect(context);
  const answer = await client.post<{ run: Run }>(
    `/v1/projects/${encodeURIComponent(project)}/plan`,
    { prompt },
  );
  const { run } = answer;
  if (run.state === "failed") {
    if (context.json) context.out(JSON.stringify(answer));
    throw new CliError(`planning run ${run.id} failed: ${run.error ?? "unknown error"}`);
  }
  print(context, answer, [
    `Started planning run ${run.id} on ${run.node}; its draft will show up in the inbox`,
  ]);
  return 0;
}

export async function draftCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "submit") return draftSubmit(rest, context);
  if (sub === "show") return draftShow(rest, context);
  if (sub === "accept") return draftAccept(rest, context);
  if (sub === "discard") return draftDiscard(rest, context);
  throw unknown("draft", sub, DRAFT_USAGE);
}

async function draftSubmit(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { file: "path" });
  positionals(args, [], DRAFT_USAGE);
  const file = args.strings.get("file");
  if (file === undefined) throw new UsageError(`--file is required\n\n${DRAFT_USAGE}`);
  const body = await readJsonFile(context, file);
  const client = await EngineClient.connect(context);
  const answer = await client.post<{ draft: Draft }>("/v1/drafts", body);
  print(context, answer, [
    `Submitted draft ${answer.draft.id} with ${countTickets(answer.draft.tickets)}`,
  ]);
  return 0;
}

async function draftShow(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  const [id] = positionals(args, ["the draft's id"], DRAFT_USAGE);
  const client = await EngineClient.connect(context);
  const answer = await client.get<{ draft: Draft }>(`/v1/drafts/${encodeURIComponent(id ?? "")}`);
  print(context, answer, showDraft(answer.draft));
  return 0;
}

async function draftAccept(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { file: "path" });
  const [id] = positionals(args, ["the draft's id"], DRAFT_USAGE);
  const file = args.strings.get("file");
  const body = file === undefined ? {} : await readJsonFile(context, file);
  const client = await EngineClient.connect(context);
  const answer = await client.post<{ tickets: Ticket[] }>(
    `/v1/drafts/${encodeURIComponent(id ?? "")}/accept`,
    body,
  );
  print(context, answer, [
    `Accepted draft ${id}: created ${answer.tickets.length} ticket${answer.tickets.length === 1 ? "" : "s"}`,
    ...answer.tickets.map((t) => `  ${t.key}  ${t.type}  ${t.title}`),
  ]);
  return 0;
}

async function draftDiscard(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  const [id] = positionals(args, ["the draft's id"], DRAFT_USAGE);
  const client = await EngineClient.connect(context);
  const answer = await client.call<{ id: string }>(
    "DELETE",
    `/v1/drafts/${encodeURIComponent(id ?? "")}`,
  );
  print(context, answer, [`Discarded draft ${answer.id}`]);
  return 0;
}

/** The draft as an indented tree: `[x]` for checked tickets, with their dependencies. */
export function showDraft(draft: Draft): string[] {
  const lines = [`Draft ${draft.id} (${draft.project}, run ${draft.run})`];
  const firstLine = draft.prompt.split("\n").find((l) => l.trim() !== "");
  if (firstLine) lines.push(`Prompt: ${firstLine.trim()}`);
  lines.push("");
  const walk = (tickets: readonly DraftTicket[], depth: number) => {
    for (const t of tickets) {
      const box = (t.checked ?? true) ? "[x]" : "[ ]";
      const deps = t.depends_on?.length ? `  (after ${t.depends_on.join(", ")})` : "";
      lines.push(`${"  ".repeat(depth)}${box} ${t.type} ${t.ref}: ${t.title}${deps}`);
      walk(t.children ?? [], depth + 1);
    }
  };
  walk(draft.tickets, 0);
  return lines;
}

function countTickets(tickets: readonly DraftTicket[]): string {
  let n = 0;
  const walk = (list: readonly DraftTicket[]) => {
    for (const t of list) {
      n++;
      walk(t.children ?? []);
    }
  };
  walk(tickets);
  return `${n} ticket${n === 1 ? "" : "s"}`;
}

async function readText(context: CliContext, file: string): Promise<string> {
  try {
    return await readFile(resolve(context.cwd, file), "utf8");
  } catch (error) {
    throw new CliError(`can't read ${file}: ${error instanceof Error ? error.message : error}`);
  }
}

async function readJsonFile(context: CliContext, file: string): Promise<unknown> {
  const text = await readText(context, file);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new CliError(
      `${file} isn't valid JSON: ${error instanceof Error ? error.message : error}`,
    );
  }
}
