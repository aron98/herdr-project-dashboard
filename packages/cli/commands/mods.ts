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
import { expandHome } from "@herdr-board/engine/main";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { RELEASES_URL } from "../contract.ts";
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
                     checkout's mods/)
  --no-check         Don't run herdr-app check on each mod
  --json             Print the outcome as JSON`;

/** The `mods/` folder of this checkout. */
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
  if (sub === "install") {
    const refusal = await contractRefusal(options.modsDir, context);
    if (refusal !== undefined) {
      if (context.json) {
        context.out(JSON.stringify({ app_home: appHome, log: [], problems: [refusal] }));
      } else context.err(refusal);
      return 1;
    }
  }
  const result = sub === "install" ? await installMods(options) : await uninstallMods(options);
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
 * Why the mods in `modsDir` shouldn't be installed, if the engine this
 * machine uses doesn't serve their contract (§4.6): it says which side is
 * older and how to get matching mods. An engine that can't be asked (not
 * set up, not running) doesn't hold the install back.
 */
async function contractRefusal(modsDir: string, context: CliContext): Promise<string | undefined> {
  let health: { version: string; contract?: number; min_contract?: number };
  let url: string;
  try {
    const client = await EngineClient.connect(context);
    url = client.url;
    health = await client.get("/v1/health");
  } catch {
    return undefined;
  }
  const mods = await modsContract(modsDir);
  const range = healthContract(health);
  const skew = contractSkew(mods, range);
  if (skew === undefined) return undefined;
  const engine = `the engine at ${url} (version ${health.version}, contract ${describeContractRange(range)})`;
  const matching =
    `install the mods of ${health.version}: download board-mods.tar.gz from ` +
    `${RELEASES_URL}/tag/v${health.version}, unpack it and run board mods install --from <that folder>, ` +
    `or run board mods install from a checkout of v${health.version}`;
  return skew === "client_old"
    ? `the mods in ${modsDir} (contract ${mods}) are older than ${engine} serves; ${matching}`
    : `${engine} is older than the mods in ${modsDir} (contract ${mods}); update the engine with board engine update, or ${matching}`;
}
