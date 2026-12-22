/**
 * `board permissions` (§7.12, §13.4): the permission sets as
 * `GET /v1/permissions` gives them, each with what it adds and the projects
 * that pre-approve it. A `write` folder is shown as shared with the node:
 * what a run writes there may run later outside its sandbox.
 *
 * `approve` and `refuse` are the person's sign-off of a ticket's sets;
 * `request` is an implementation run's, for its own ticket.
 */
import type { PermissionSetView } from "@herdr-board/core";
import {
  type ElevationAction,
  elevationDone,
  elevationFailed,
  elevationPath,
  setList,
} from "@herdr-board/core/run-actions";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { print, unknown } from "./board.ts";

export const PERMISSIONS_USAGE = `Usage: board permissions
       board permissions approve | refuse <KEY> [<set>…]
       board permissions request <set>… --reason "<why>"

Without a subcommand, lists the permission sets (default and readonly
included): what each adds to what every run gets, and the projects that
pre-approve it. Sets are configured in config.toml under
[permissions.<name>]; a project pre-approves them in project.toml under
[permissions] approved.

  approve   Let the ticket's next run have the sets it asks for: all that
            need your sign-off, or those named. The run after that asks again
  refuse    Take the sets from the ticket, which then runs without them
  request   For an agent, in its implementation run: ask for sets for its own
            ticket. Commit first: unless the run has them already, asking
            ends it, and a new run continues once they are approved`;

export async function permissionsCommand(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "approve" || sub === "refuse") return signOff(sub, rest, context);
  if (sub === "request") return request(rest, context);
  if (sub !== undefined && !sub.startsWith("-"))
    throw unknown("permissions", sub, PERMISSIONS_USAGE);
  const args = parseArgs(argv, {});
  positionals(args, [], PERMISSIONS_USAGE);
  const client = await EngineClient.connect(context);
  const result = await client.get<{ sets: PermissionSetView[] }>("/v1/permissions");
  print(context, result, showSets(result.sets));
  return 0;
}

async function signOff(
  action: ElevationAction,
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  const [key, ...sets] = parseArgs(argv, {}).positionals;
  if (key === undefined) throw new UsageError(`missing the ticket's key\n\n${PERMISSIONS_USAGE}`);
  const client = await EngineClient.connect(context);
  let answer: { approved?: string[]; refused?: string[] };
  try {
    answer = await client.post(elevationPath(key, action), sets.length > 0 ? { sets } : {});
  } catch (error) {
    if (error instanceof CliError && error.body) {
      const failed = elevationFailed(action, key, error.body.error);
      throw new CliError(failed.text, error.exitCode, error.body);
    }
    throw error;
  }
  const done = (action === "approve" ? answer.approved : answer.refused) ?? sets;
  print(context, answer, [elevationDone(action, key, done).text]);
  return 0;
}

interface RequestAnswer {
  granted: boolean;
  requested: string[];
}

async function request(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { reason: "string" });
  const sets = args.positionals;
  if (sets.length === 0) {
    throw new UsageError(`missing the permission set\n\n${PERMISSIONS_USAGE}`);
  }
  const reason = args.strings.get("reason");
  if (reason === undefined || reason.trim() === "") {
    throw new UsageError(`--reason is required\n\n${PERMISSIONS_USAGE}`);
  }
  const key = context.env.BOARD_TICKET;
  if (key === undefined || key === "") {
    throw new CliError(
      "board permissions request is for an agent, in its implementation run (BOARD_TICKET isn't set); the person uses board ticket edit <KEY> --permission <set>",
    );
  }
  const client = await EngineClient.connect(context);
  const answer = await client.post<RequestAnswer>(
    `/v1/tickets/${encodeURIComponent(key)}/permissions/request`,
    { sets, reason },
  );
  print(context, answer, [
    answer.granted
      ? `This run has ${setList(sets)} already: go on.`
      : `Asked for ${setList(answer.requested)} for ${key}. This run is over: stop here. A new run continues your work once the ticket's sets are approved.`,
  ]);
  return 0;
}

/** Each set: its name and description, then one line for each thing it adds. */
export function showSets(sets: readonly PermissionSetView[]): string[] {
  const lines: string[] = [];
  for (const set of sets) {
    if (lines.length > 0) lines.push("");
    lines.push(`${set.name}${set.builtin ? " (built in)" : ""}  ${set.description}`);
    const adds: [string, readonly string[]][] = [
      ["read", set.read],
      ["write (shared with the node)", set.write],
      ["network", set.network],
      ["skills", set.skills],
      ["secrets", set.secrets],
      ["requires", set.requires],
    ];
    for (const [what, values] of adds) {
      if (values.length > 0) lines.push(`  ${what}: ${values.join(", ")}`);
    }
    if (set.git_push) lines.push("  git push: to the project's SSH remote");
    if (!set.builtin) {
      lines.push(
        `  pre-approved by: ${set.approved_by.length > 0 ? set.approved_by.join(", ") : "no project"}`,
      );
    }
  }
  return lines;
}
