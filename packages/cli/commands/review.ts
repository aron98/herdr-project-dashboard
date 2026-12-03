/**
 * `board review submit <KEY> --file review.json` (§8.2, §13.4): a review run
 * submits its result. It runs inside the run's terminal and authenticates
 * with the run's token from `BOARD_URL` and `BOARD_TOKEN`.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Review, Ticket } from "@herdr-board/core";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";

export const REVIEW_USAGE = "Usage: board review submit <KEY> --file <review.json>";

interface ReviewAnswer {
  ticket: Ticket;
  review: Review;
}

export async function reviewCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== "submit") throw new UsageError(REVIEW_USAGE);
  const args = parseArgs(rest, { file: "string" });
  const [key] = positionals(args, ["the ticket's key"], REVIEW_USAGE);
  const file = args.strings.get("file");
  if (file === undefined || file.trim() === "") {
    throw new UsageError(`--file is required\n\n${REVIEW_USAGE}`);
  }
  const path = resolve(context.cwd, file);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new CliError(`can't read ${file}: ${error instanceof Error ? error.message : error}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new CliError(
      `${file} isn't valid JSON: ${error instanceof Error ? error.message : error}`,
    );
  }
  const client = await EngineClient.connect(context);
  const answer = await client.post<ReviewAnswer>(
    `/v1/tickets/${encodeURIComponent(key as string)}/reviews`,
    body,
  );
  if (context.json) context.out(JSON.stringify(answer));
  else {
    const { review } = answer;
    context.out(`Submitted review round ${review.round} of ${review.ticket}: ${review.verdict}`);
    if (review.verdict_note) context.out(review.verdict_note);
  }
  return 0;
}
