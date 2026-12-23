/**
 * `board engine update [--check]` (§4.6, §13.4): asks the engine to check
 * for a newer release now, or to install the newest one now. Both go
 * through the API (`/v1/engine/update`), which every contract may call, so
 * an engine older than this `board` can still be updated from it.
 */
import type { Health } from "@herdr-board/core";
import type { UpdateCheckResult } from "@herdr-board/engine";
import { parseArgs, positionals } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { RELEASES_URL } from "../contract.ts";

export const UPDATE_USAGE = `Usage: board engine update [--check]

Installs the newest engine release now, whatever the channel and a failed
mark, and waits until the new engine is healthy or rolled back. The engine
downloads the release, checks its signature and waits for a quiet moment
first; agent runs keep going (§4.6).

--check   Asks the engine to check now and prints what it would do: the
          running version, the newest release, whether it verifies, and
          whether it would install it by itself (and why not).`;

/** How long `board engine update` waits for the new engine (spec §4.6: probation, rollback, restart). */
export const UPDATE_WAIT_MS = 10 * 60_000;
const UPDATE_POLL_MS = 1_000;

export async function engineUpdate(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { check: "boolean" });
  positionals(args, [], UPDATE_USAGE);
  const client = await EngineClient.connect(context);
  if (args.booleans.has("check")) {
    const result = await ask<UpdateCheckResult>(client, "/v1/engine/update/check");
    if (context.json) context.out(JSON.stringify(result));
    else for (const line of checkLines(result)) context.out(line);
    return 0;
  }
  // An earlier switch's result, so it isn't taken for this one's.
  const before = (await client.get<Health>("/v1/health")).update?.last?.at ?? null;
  const { from, to } = await ask<{ from: string; to: string }>(client, "/v1/engine/update");
  if (!context.json) context.out(`Switching the engine at ${client.url} from v${from} to v${to}…`);
  const outcome = await waitForSwitch(client, from, to, before, context);
  if (context.json) context.out(JSON.stringify({ from, to, ...outcome }));
  else context.out(outcome.message);
  return outcome.result === "updated" ? 0 : 1;
}

/**
 * Posts to an update endpoint. An engine built before it has none, so it
 * can't be told to update: says how to do it by hand instead (§4.6).
 */
async function ask<T>(client: EngineClient, path: string): Promise<T> {
  try {
    return await client.post<T>(path, {}, { slow: true });
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const answer = error.body?.error;
    if (answer?.code !== "not_found" || !answer.message.startsWith("no such endpoint")) throw error;
    throw new CliError(byHandMessage(client.url), 1, error.body);
  }
}

/** How to update an engine that has no update endpoint. */
export function byHandMessage(url: string): string {
  return [
    `the engine at ${url} is too old to update itself. Update it by hand:`,
    `  1. Get a newer board-engine for its platform: from a release (${RELEASES_URL}; check it as`,
    "     docs/release-signing.md says), or from a checkout (bun run build:binaries).",
    "  2. On a node: board engine install --on <node> --bin <file>",
    "     On this computer: stop the engine, then board engine start --bin <file>",
  ].join("\n");
}

/** What `--check` prints. */
export function checkLines(result: UpdateCheckResult): string[] {
  const lines = [`Running: v${result.current}`];
  if (result.latest === null) {
    lines.push(
      result.reason === "check_failed"
        ? `Newest release: unknown, the check failed (${result.message ?? "no reason given"})`
        : `Newest release: refused (${result.reason ?? "unknown"}: ${result.message ?? ""})`,
    );
    return lines;
  }
  lines.push(`Newest release: v${result.latest}, ${result.verified ? "verified" : "not verified"}`);
  if (result.would_install) lines.push("It would install it by itself.");
  else {
    lines.push(`It wouldn't install it by itself: ${result.message ?? result.reason ?? "unknown"}`);
  }
  return lines;
}

interface SwitchOutcome {
  result: "updated" | "rolled_back" | "refused" | "timeout";
  version: string | null;
  message: string;
}

/**
 * Waits until the engine reports how the switch ended (an `update.last`
 * other than the one of `before`), reading `/v1/health`: the new version
 * once it is healthy, a rollback, or a switch that didn't happen after all.
 * The engine doesn't answer for a moment while it restarts.
 */
async function waitForSwitch(
  client: EngineClient,
  from: string,
  to: string,
  before: string | null,
  context: CliContext,
): Promise<SwitchOutcome> {
  const poll = context.startPollMs ?? UPDATE_POLL_MS;
  const until = Date.now() + (context.startTimeoutMs ?? UPDATE_WAIT_MS);
  for (;;) {
    let health: Health | undefined;
    try {
      health = await client.get<Health>("/v1/health");
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
    }
    const latest = health?.update?.last;
    const last = latest && latest.to === to && latest.at !== before ? latest : undefined;
    // The new version answers before it is healthy; one that doesn't report
    // on updates has nothing more to say.
    if (health?.version === to && (last?.result === "updated" || health.update === undefined)) {
      return { result: "updated", version: to, message: `The engine runs v${to}.` };
    }
    if (health && last?.result === "refused") {
      return {
        result: "refused",
        version: health.version,
        message: `The switch to v${to} didn't happen: the engine still runs v${health.version}${last.reason ? ` (${last.reason})` : ""}.`,
      };
    }
    if (health && last?.result === "rolled_back") {
      return {
        result: "rolled_back",
        version: health.version,
        message: `v${to} didn't come up healthy and was rolled back: the engine runs v${health.version} again${last.reason ? ` (${last.reason})` : ""}.`,
      };
    }
    if (Date.now() >= until) {
      return {
        result: "timeout",
        version: health?.version ?? null,
        message:
          health?.version === to
            ? `The engine runs v${to}, but didn't say in time that it is healthy. Check it with: board engine status`
            : `The engine didn't answer with v${to} in time (it ${health ? `runs v${health.version}` : "doesn't answer"}; it ran v${from}). Check it with: board engine status`,
      };
    }
    await Bun.sleep(poll);
  }
}
