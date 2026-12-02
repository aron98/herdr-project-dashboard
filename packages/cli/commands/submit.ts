/**
 * `board submit <KEY> --summary "<one line>"` (§7.6, §13.4): an agent says
 * its implementation run is finished. It runs inside the run's terminal and
 * authenticates with the run's token from `BOARD_URL` and `BOARD_TOKEN`.
 */
import type { Ticket } from "@herdr-board/core";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";

export const SUBMIT_USAGE = 'Usage: board submit <KEY> --summary "<one line>"';

interface SubmitAnswer {
  ticket: Ticket;
  commits: number;
}

export async function submitCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { summary: "string" });
  const [key] = positionals(args, ["the ticket's key"], SUBMIT_USAGE);
  const summary = args.strings.get("summary");
  if (summary === undefined || summary.trim() === "") {
    throw new UsageError(`--summary is required\n\n${SUBMIT_USAGE}`);
  }
  const client = await EngineClient.connect(context);
  const answer = await client.post<SubmitAnswer>(
    `/v1/tickets/${encodeURIComponent(key as string)}/submit`,
    { summary },
  );
  if (context.json) context.out(JSON.stringify(answer));
  else {
    const { ticket, commits } = answer;
    context.out(
      `Submitted ${ticket.key}: now ${ticket.status} (${commits} commit${commits === 1 ? "" : "s"})`,
    );
  }
  return 0;
}
