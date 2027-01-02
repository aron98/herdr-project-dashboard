/**
 * `board run restart | cancel | take-over <run id or KEY>` (§7.8, §13.4):
 * the person's actions on a run, for scripts and for when no view is at
 * hand. A ticket's key stands for its latest implementation run, or for a
 * review run of it that can be restarted (`runOfKey`).
 */
import { type Run, type RunKind, TICKET_KEY_PATTERN } from "@herdr-board/core";
import {
  RUN_ACTIONS,
  type RunAction,
  runActionDone,
  runActionFailed,
  runActionPath,
  runOfKey,
} from "@herdr-board/core/run-actions";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";

export const RUN_USAGE = `Usage: board run restart | cancel | take-over <run id or KEY>

  restart     End the run if it is under way, and start a new one for its
              ticket on the same node, in the same worktree. It approves
              the permission sets you had approved for the run again, and
              prints them. A review or planning run is restarted once it
              has stopped, failed or been cancelled: the same submission is
              reviewed, or the same request planned, again
  take-over   End the run; the ticket goes back to where agents pick it up,
              set to agent: never
  cancel      End the run, or mark a stopped one cancelled; the ticket stays

A ticket's key (DASH-4) stands for its latest implementation run, or for
restart and cancel its review run when that ended without a review.`;

interface RunLike {
  id: string;
  kind: RunKind;
  ticket: string | null;
  state: Run["state"];
  started_at: string;
  restartable?: true;
}

export async function runCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (!(RUN_ACTIONS as readonly string[]).includes(sub ?? "")) throw new UsageError(RUN_USAGE);
  const action = sub as RunAction;
  const args = parseArgs(rest, {});
  const [target] = positionals(args, ["the run's id or the ticket's key"], RUN_USAGE);
  const client = await EngineClient.connect(context);
  const { id, subject } = await resolveRun(client, target as string, action);
  let answer: unknown;
  try {
    answer = await client.post(runActionPath(id, action));
  } catch (error) {
    if (error instanceof CliError && error.body) {
      const failed = runActionFailed(action, subject, error.body.error);
      throw new CliError(failed.text, error.exitCode, error.body);
    }
    throw error;
  }
  const done = runActionDone(action, subject, answer);
  if (context.json) context.out(JSON.stringify(answer));
  else if (done.error) context.err(`board: ${done.text}`);
  else context.out(done.text);
  return done.error ? 1 : 0;
}

/**
 * The run a target names: a ticket's key stands for the run `runOfKey`
 * says; anything else is a run's id.
 */
async function resolveRun(
  client: EngineClient,
  target: string,
  action: RunAction,
): Promise<{ id: string; subject: string }> {
  if (!TICKET_KEY_PATTERN.test(target)) return { id: target, subject: `run ${target}` };
  const { runs } = await client.get<{ runs: RunLike[] }>(
    `/v1/tickets/${encodeURIComponent(target)}/runs`,
  );
  const latest = runOfKey(runs ?? [], action);
  if (!latest) throw new CliError(`${target} has no implementation run`);
  return { id: latest.id, subject: target };
}
