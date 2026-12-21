/**
 * `board permissions` (§7.12, §13.4): the permission sets as
 * `GET /v1/permissions` gives them, each with what it adds and the projects
 * that pre-approve it. A `write` folder is shown as shared with the node:
 * what a run writes there may run later outside its sandbox.
 */
import type { PermissionSetView } from "@herdr-board/core";
import { parseArgs, positionals } from "../args.ts";
import { EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { print, unknown } from "./board.ts";

export const PERMISSIONS_USAGE = `Usage: board permissions

Lists the permission sets (default and readonly included): what each adds
to what every run gets, and the projects that pre-approve it. Sets are
configured in config.toml under [permissions.<name>]; a project
pre-approves them in project.toml under [permissions] approved.`;

export async function permissionsCommand(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  const [sub] = argv;
  if (sub !== undefined && !sub.startsWith("-"))
    throw unknown("permissions", sub, PERMISSIONS_USAGE);
  const args = parseArgs(argv, {});
  positionals(args, [], PERMISSIONS_USAGE);
  const client = await EngineClient.connect(context);
  const result = await client.get<{ sets: PermissionSetView[] }>("/v1/permissions");
  print(context, result, showSets(result.sets));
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
