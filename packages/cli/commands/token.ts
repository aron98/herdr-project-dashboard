/**
 * `board token rotate` (§13.2): the engine replaces the human token and ends
 * every web session; the new token goes into this machine's token file, so
 * the CLI and the mods here use it from then on.
 */
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { TOKEN_FILE_MODE, writeFileAtomic } from "@herdr-board/engine";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient, tokenFile } from "../client.ts";
import type { CliContext } from "../context.ts";

export const TOKEN_USAGE = `Usage: board token rotate

Replaces the human token: the engine makes a new one and writes it to its
token file, and every web board session ends (sign in again). The new token
is also written to this machine's token file (client.toml's token_file), so
the board command and the mods here keep working. Copy it to any other
machine that reaches the engine.`;

export async function tokenCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== "rotate") {
    throw new UsageError(
      sub === undefined ? TOKEN_USAGE : `unknown command token ${sub}\n\n${TOKEN_USAGE}`,
    );
  }
  positionals(parseArgs(rest, {}), [], TOKEN_USAGE);
  if (context.env.BOARD_TOKEN) {
    throw new CliError(
      "BOARD_TOKEN is set; board token rotate writes the new token to the token file, " +
        "so run it without BOARD_TOKEN",
    );
  }
  const path = await tokenFile(context);
  const client = await EngineClient.connect(context);
  const answer = await client.post<{ token: string }>("/v1/token/rotate");
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFileAtomic(path, `${answer.token}\n`, TOKEN_FILE_MODE);
  } catch (error) {
    // The old token no longer works: the new one mustn't be lost.
    throw new CliError(
      `the engine rotated the token, but it can't be written to ${path} ` +
        `(${error instanceof Error ? error.message : error}); the new token is:\n${answer.token}`,
    );
  }
  if (context.json) {
    context.out(JSON.stringify({ ...answer, token_file: path }));
  } else {
    context.out(
      `Rotated the human token and ended every web session.\nThe new token is in ${path}.`,
    );
  }
  return 0;
}
