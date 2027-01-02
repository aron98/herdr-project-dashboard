/**
 * `board mods install | uninstall` (spec §3.3): puts the board's mods into
 * the Herdr app, or takes them out again. See `../mods/install.ts`.
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  contractSkew,
  DEFAULT_CLIENT_CONTRACT,
  describeContractRange,
  healthContract,
} from "@herdr-board/core";
import { DEFAULT_RELEASE_SOURCE, PINNED_KEYS } from "@herdr-board/engine";
import { expandHome, loadGlobalConfig } from "@herdr-board/engine/main";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { EngineClient } from "../client.ts";
import { isCompiled } from "../compiled.ts";
import type { CliContext } from "../context.ts";
import {
  downloadReleaseMods,
  MODS_ASSET,
  type ReleaseMods,
  ReleaseModsError,
} from "../mods/download.ts";
import { type HerdrApp, installMods, type ModsOptions, uninstallMods } from "../mods/install.ts";

export const MODS_USAGE = `Usage: board mods install | uninstall [options]

  install     Copy the board's mods into the Herdr app, merge their keys,
              add the pulse drawer to your layout and check each mod.
              Run it again after an update; it changes only what changed.
  uninstall   Take out exactly what install added.

Options:
  --yes              Answer yes to every question (take used keys, clone
                     and switch layouts), also those answered no before
  --ask-again        Ask again what you answered no to before (install
                     remembers a no and doesn't ask it again)
  --layout <name>    The layout for the pulse drawer (default: the one shown,
                     or the one install used before; another one moves it)
  --app-home <dir>   The Herdr app's home (default: HERDR_APP_HOME, else
                     ~/.config/herdr-app)
  --from <dir>       Install the mods from this folder (default: this
                     checkout's mods/). When they don't match the engine's
                     contract, install downloads the mods of the engine's
                     release (board-mods.tar.gz) and verifies its signature;
                     a release's board, which has no checkout, always does
                     without --from
  --no-check         Don't run herdr-app check on each mod
  --json             Print the outcome as JSON`;

/** The `mods/` folder of this checkout; a compiled `board` has none. */
export const DEFAULT_MODS_DIR = resolve(import.meta.dir, "../../../mods");

/** Runs the real `herdr-app`. */
export const runHerdrApp: HerdrApp = async (args, env) => {
  const proc = Bun.spawn(["herdr-app", ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

/** Asks on the terminal; without one, says so and answers no, which isn't remembered. */
export function terminalAsk(
  context: CliContext,
  /** How to agree without a terminal, for the message. */
  howToAgree = "pass --yes to agree",
): (question: string) => Promise<boolean | undefined> {
  return async (question) => {
    if (!process.stdin.isTTY) {
      context.err(`${question} [y/N] no (not asked: no terminal; ${howToAgree})`);
      return undefined;
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await rl.question(`${question} [y/N] `);
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  };
}

/** `board mods …`; resolves with the exit code. */
export async function modsCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== "install" && sub !== "uninstall") {
    throw new UsageError(
      sub === undefined ? MODS_USAGE : `unknown command mods ${sub}\n\n${MODS_USAGE}`,
    );
  }
  const args = parseArgs(rest, {
    yes: "boolean",
    "ask-again": "boolean",
    "no-check": "boolean",
    layout: "string",
    "app-home": "string",
    from: "string",
  });
  positionals(args, [], MODS_USAGE);
  const path = (p: string) => resolve(context.cwd, expandHome(p, context.home));
  const appHome = path(
    args.strings.get("app-home") ??
      context.env.HERDR_APP_HOME ??
      join(context.home, ".config", "herdr-app"),
  );
  const from = args.strings.get("from");
  const layout = args.strings.get("layout");
  const lines: string[] = [];
  const options: ModsOptions = {
    appHome,
    configDir: context.configDir,
    modsDir: from !== undefined ? path(from) : DEFAULT_MODS_DIR,
    platform: context.platform ?? process.platform,
    ask: args.booleans.has("yes") ? async () => true : (context.ask ?? terminalAsk(context)),
    askAgain: args.booleans.has("ask-again") || args.booleans.has("yes"),
    herdrApp: context.herdrApp ?? runHerdrApp,
    log: (line) => {
      lines.push(line);
      if (!context.json) context.out(line);
    },
    check: !args.booleans.has("no-check"),
    ...(layout !== undefined && { layout }),
    ...(context.cloneWaitMs !== undefined && { cloneWaitMs: context.cloneWaitMs }),
  };
  let cleanup: (() => Promise<void>) | undefined;
  if (sub === "install") {
    const matching =
      from === undefined && isCompiled(context)
        ? await engineMods(context, options.log)
        : await matchingMods(options.modsDir, context, options.log);
    if (typeof matching === "string") {
      if (context.json) {
        context.out(JSON.stringify({ app_home: appHome, log: lines, problems: [matching] }));
      } else context.err(matching);
      return 1;
    }
    if (matching) {
      options.modsDir = matching.modsDir;
      cleanup = matching.cleanup;
    }
  }
  let result: Awaited<ReturnType<typeof installMods>>;
  try {
    result = sub === "install" ? await installMods(options) : await uninstallMods(options);
  } finally {
    await cleanup?.();
  }
  if (context.json) {
    context.out(JSON.stringify({ app_home: appHome, log: lines, problems: result.problems }));
  }
  return result.problems.length > 0 ? 1 : 0;
}

/**
 * The contract the mods in `modsDir` speak (§4.6): `BOARD_CONTRACT` in the
 * pulse's generated `lib/contract.js`; mods from before the contract speak 1.
 */
export async function modsContract(modsDir: string): Promise<number> {
  let text: string;
  try {
    text = await readFile(join(modsDir, "board-pulse", "lib", "contract.js"), "utf8");
  } catch {
    return DEFAULT_CLIENT_CONTRACT;
  }
  const match = /^export const BOARD_CONTRACT = (\d+);$/m.exec(text);
  return match ? Number(match[1]) : DEFAULT_CLIENT_CONTRACT;
}

/**
 * The mods to install when those in `modsDir` don't match the engine this
 * machine uses (§4.6): the mods of the engine's release, downloaded and
 * verified (`board-mods.tar.gz`). `undefined` when `modsDir` matches, or no
 * engine can be asked (not set up, not running), which doesn't hold the
 * install back; a string when no matching mods can be had, saying which
 * side is older and what to do.
 */
async function matchingMods(
  modsDir: string,
  context: CliContext,
  log: (line: string) => void,
): Promise<ReleaseMods | string | undefined> {
  let engine: AskedEngine;
  try {
    engine = await askEngine(context);
  } catch {
    return undefined;
  }
  const { version, range } = engine;
  const mods = await modsContract(modsDir);
  const skew = contractSkew(mods, range);
  if (skew === undefined) return undefined;
  const mismatch =
    skew === "client_old"
      ? `the mods in ${modsDir} (contract ${mods}) are older than ${engine.name} serves`
      : `${engine.name} is older than the mods in ${modsDir} (contract ${mods})`;
  log(`${mismatch}; installing the mods of v${version} (${MODS_ASSET}) instead`);
  const release = await verifiedMods(engine, context, log);
  if (typeof release !== "string") return release;
  const instead =
    skew === "client_old"
      ? `run board mods install from a checkout of v${version}`
      : `update the engine (board engine update), or run board mods install from a checkout of v${version}`;
  return `${mismatch}; ${release}. Instead, ${instead}`;
}

/**
 * The mods for a compiled `board`, which has none of its own: those of the
 * engine's release. A string when they can't be had, saying why and what to
 * do; nothing is installed then.
 */
async function engineMods(
  context: CliContext,
  log: (line: string) => void,
): Promise<ReleaseMods | string> {
  let engine: AskedEngine;
  try {
    engine = await askEngine(context);
  } catch (error) {
    return (
      "this board is a compiled binary without mods of its own, so it installs those of the " +
      `engine's release, but it can't ask the engine for its version: ${error instanceof Error ? error.message : error}. ` +
      "Nothing was installed. Get the engine answering (board doctor says what is wrong) and run " +
      "board mods install again, or name the mods/ folder of a checkout with --from"
    );
  }
  log(`Installing the mods of v${engine.version} (${MODS_ASSET}), the version of ${engine.name}`);
  const release = await verifiedMods(engine, context, log);
  if (typeof release !== "string") return release;
  return (
    `${release}. Nothing was installed. Instead, name the mods/ folder of a checkout of ` +
    `v${engine.version} with --from, or update the engine to a release that has them ` +
    "(board engine update) and run board mods install again"
  );
}

/** The engine this machine uses, as its `/v1/health` describes it. */
interface AskedEngine {
  version: string;
  range: ReturnType<typeof healthContract>;
  /** For messages: its address, version and contract. */
  name: string;
}

async function askEngine(context: CliContext): Promise<AskedEngine> {
  const client = await EngineClient.connect(context);
  const health = await client.get<{ version: string; contract?: number; min_contract?: number }>(
    "/v1/health",
  );
  const range = healthContract(health);
  return {
    version: health.version,
    range,
    name: `the engine at ${client.url} (version ${health.version}, contract ${describeContractRange(range)})`,
  };
}

/** The mods of the engine's release, downloaded and verified; a string says why they can't be had. */
async function verifiedMods(
  { version, range }: AskedEngine,
  context: CliContext,
  log: (line: string) => void,
): Promise<ReleaseMods | string> {
  let source = DEFAULT_RELEASE_SOURCE;
  try {
    source = (await loadGlobalConfig(context.configDir)).update?.source ?? source;
  } catch {
    // An invalid config.toml here doesn't decide where releases come from.
  }
  try {
    const release = await downloadReleaseMods({
      version,
      source,
      keys: context.releaseKeys ?? PINNED_KEYS,
      fetch: context.fetch ?? ((input, init) => fetch(input, init)),
    });
    const downloaded = await modsContract(release.modsDir);
    if (contractSkew(downloaded, range) !== undefined) {
      await release.cleanup();
      return `the mods of v${version} speak contract ${downloaded}`;
    }
    log(`Verified the mods of v${version} from ${source}`);
    return release;
  } catch (error) {
    if (!(error instanceof ReleaseModsError)) throw error;
    return error.message;
  }
}
