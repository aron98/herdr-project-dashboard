/**
 * `board accounts` and `board accounts clear <name>` (§7.11, §13.4): the
 * account pool as `GET /v1/accounts` gives it, in order, with each
 * account's usage-limit mark; and clearing a mark early.
 */
import { parseArgs, positionals, UsageError } from "../args.ts";
import { EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { print, table } from "./board.ts";

export const ACCOUNTS_USAGE = `Usage: board accounts
       board accounts clear <name>

Lists the account pool in the order the router tries it (§7.11): each
account's provider, kind, harness and family, whether a usage limit has
marked it and until when, and its runs under way. clear makes a marked
account available again before its reset.`;

interface AccountMark {
  until: string;
  reason: string;
  message?: string;
  run?: string;
  at: string;
}

interface AccountLine {
  name: string;
  provider: string;
  kind: string;
  harness: string;
  family: string;
  mark: AccountMark | null;
  running: string[];
}

function markText(mark: AccountMark | null): string {
  return mark === null ? "available" : `out until ${mark.until} (${mark.reason} limit)`;
}

export async function accountsCommand(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "clear") {
    const [name] = positionals(parseArgs(rest, {}), ["the account's name"], ACCOUNTS_USAGE);
    const client = await EngineClient.connect(context);
    const result = await client.post<{ account: AccountLine }>(
      `/v1/accounts/${encodeURIComponent(name as string)}/clear`,
    );
    print(context, result, [`Cleared ${result.account.name}: it is available again`]);
    return 0;
  }
  if (sub !== undefined && !sub.startsWith("-")) {
    throw new UsageError(`unknown command accounts ${sub}\n\n${ACCOUNTS_USAGE}`);
  }
  positionals(parseArgs(argv, {}), [], ACCOUNTS_USAGE);
  const client = await EngineClient.connect(context);
  const result = await client.get<{ accounts: AccountLine[]; problem: string | null }>(
    "/v1/accounts",
  );
  const rows = result.accounts.map((a) => [
    a.name,
    a.provider,
    a.kind,
    a.harness,
    a.family,
    String(a.running.length),
    markText(a.mark),
  ]);
  const lines =
    rows.length === 0
      ? ["No account pool: runs use their profiles as they are (§7.11)"]
      : table(["ACCOUNT", "PROVIDER", "KIND", "HARNESS", "FAMILY", "RUNS", "STATE"], rows);
  print(context, result, result.problem ? [...lines, "", result.problem] : lines);
  return 0;
}
