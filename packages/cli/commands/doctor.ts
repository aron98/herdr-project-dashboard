/**
 * `board doctor` (§4.3, §7.9, §13.4): has the engine check every node now
 * (`POST /v1/nodes/check`) and prints each one's reachability, readiness,
 * problems and warnings, the omac checks included: omac-herdr 0.5.0 or newer
 * and `board-bridge` on each worker a `sandbox = "omac"` profile can run on.
 */
import { parseArgs, positionals } from "../args.ts";
import { EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";

export const DOCTOR_USAGE = `Usage: board doctor

Has the engine check every node now and prints what each lacks: whether it
is reachable, whether it can take runs (board on its PATH, a git identity),
and warnings, among them what omac runs need on each worker a sandbox =
"omac" profile can run on (omac-herdr 0.5.0 or newer, the board-bridge omac
skill). Exits with 1 when a node is unreachable or not ready.`;

/** What `POST /v1/nodes/check` says about a node, as far as this command needs it. */
interface NodeReport {
  node: string;
  roles: string[];
  reachable: boolean;
  message: string | null;
  ready: boolean | null;
  problems: string[];
  warnings: string[];
  board_version: string | null;
}

export async function doctorCommand(argv: readonly string[], context: CliContext): Promise<number> {
  positionals(parseArgs(argv, {}), [], DOCTOR_USAGE);
  const client = await EngineClient.connect(context);
  const answer = await client.post<{ checked_at: string; nodes: NodeReport[] }>("/v1/nodes/check");
  const failing = answer.nodes.filter((n) => !n.reachable || n.ready === false);
  if (context.json) {
    context.out(JSON.stringify(answer));
    return failing.length > 0 ? 1 : 0;
  }
  const lines: string[] = [];
  for (const node of answer.nodes) {
    lines.push(`${node.node} (${node.roles.join(", ")}): ${status(node)}`);
    if (node.reachable) for (const problem of node.problems) lines.push(`  ✗ ${problem}`);
    for (const warning of node.warnings) lines.push(`  ! ${warning}`);
  }
  const warned = answer.nodes.reduce((sum, n) => sum + n.warnings.length, 0);
  lines.push("", `${failing.length} node(s) with problems, ${warned} warning(s).`);
  context.out(lines.join("\n"));
  return failing.length > 0 ? 1 : 0;
}

function status(node: NodeReport): string {
  if (!node.reachable) return `unreachable: ${node.message ?? "unknown"}`;
  if (node.ready === true)
    return `ready${node.board_version ? ` (board ${node.board_version})` : ""}`;
  if (node.ready === false) return "not ready";
  return "reachable";
}
