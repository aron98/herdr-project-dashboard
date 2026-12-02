#!/usr/bin/env bun
/**
 * `board mods install | uninstall` (spec §3.3): puts the board's mods into
 * the Herdr app, or takes them out again. See `../mods/install.ts`.
 *
 * Until the `board` command's dispatcher lands (M2.7), this file runs on its
 * own: `bun packages/cli/commands/mods.ts install`.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { type HerdrApp, installMods, type ModsOptions, uninstallMods } from "../mods/install.ts";

export const MODS_USAGE = `Usage: board mods install | uninstall [options]

  install     Copy the board's mods into the Herdr app, merge their keys,
              add the pulse drawer to your layout and check each mod.
              Run it again after an update; it changes only what changed.
  uninstall   Take out exactly what install added.

Options:
  --yes              Answer yes to every question (take used keys, clone
                     and switch layouts)
  --layout <name>    The layout for the pulse drawer (default: the one shown)
  --app-home <dir>   The Herdr app's home (default: HERDR_APP_HOME, else
                     ~/.config/herdr-app)
  --from <dir>       Install the mods from this folder (default: this
                     checkout's mods/)
  --no-check         Don't run herdr-app check on each mod
  --json             Print the outcome as JSON`;

/** The `mods/` folder of this checkout. */
export const DEFAULT_MODS_DIR = resolve(import.meta.dir, "../../../mods");

/** What `board mods` runs with; the matching part of the `board` command's context. */
export interface ModsContext {
  home: string;
  /** `~/.config/herdr-board`. */
  configDir: string;
  env: Readonly<Record<string, string | undefined>>;
  out(text: string): void;
  err(text: string): void;
  json: boolean;
  /** Asks a yes/no question; default: on the terminal, or no without one. */
  ask?: (question: string) => Promise<boolean>;
  /** Runs `herdr-app`; tests pass a fake. */
  herdrApp?: HerdrApp;
  platform?: string;
  cloneWaitMs?: number;
}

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

/** Asks on the terminal; without one, says so and answers no. */
function terminalAsk(context: ModsContext): (question: string) => Promise<boolean> {
  return async (question) => {
    if (!process.stdin.isTTY) {
      context.err(`${question} [y/N] no (not asked: no terminal; pass --yes to agree)`);
      return false;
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

function expand(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : resolve(path);
}

/** `board mods …`; resolves with the exit code. */
export async function modsCommand(argv: readonly string[], context: ModsContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== "install" && sub !== "uninstall") {
    if (sub === undefined || sub === "--help" || sub === "-h") {
      context.out(MODS_USAGE);
      return sub === undefined ? 2 : 0;
    }
    context.err(`board mods: unknown command ${sub}\n\n${MODS_USAGE}`);
    return 2;
  }
  let yes = false;
  let check = true;
  let layout: string | undefined;
  let appHome: string | undefined;
  let from: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    const [name, inline] = arg.includes("=") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const value = () => {
      const v = inline ?? rest[++i];
      if (v === undefined || v === "") throw new Error(`${name} needs a value`);
      return v;
    };
    try {
      if (name === "--yes" || name === "-y") yes = true;
      else if (name === "--no-check") check = false;
      else if (name === "--json") continue;
      else if (name === "--help" || name === "-h") {
        context.out(MODS_USAGE);
        return 0;
      } else if (name === "--layout") layout = value();
      else if (name === "--app-home") appHome = value();
      else if (name === "--from") from = value();
      else throw new Error(`unknown option ${arg}`);
    } catch (error) {
      context.err(`board mods: ${(error as Error).message}\n\n${MODS_USAGE}`);
      return 2;
    }
  }

  const home = expand(
    appHome ?? context.env.HERDR_APP_HOME ?? join(context.home, ".config/herdr-app"),
    context.home,
  );
  const lines: string[] = [];
  const options: ModsOptions = {
    appHome: home,
    configDir: context.configDir,
    modsDir: from !== undefined ? expand(from, context.home) : DEFAULT_MODS_DIR,
    platform: context.platform ?? process.platform,
    ask: yes ? async () => true : (context.ask ?? terminalAsk(context)),
    herdrApp: context.herdrApp ?? runHerdrApp,
    log: (line) => {
      lines.push(line);
      if (!context.json) context.out(line);
    },
    check,
    ...(layout !== undefined && { layout }),
    ...(context.cloneWaitMs !== undefined && { cloneWaitMs: context.cloneWaitMs }),
  };
  try {
    const result = sub === "install" ? await installMods(options) : await uninstallMods(options);
    if (context.json) {
      context.out(JSON.stringify({ app_home: home, log: lines, problems: result.problems }));
    }
    return result.problems.length > 0 ? 1 : 0;
  } catch (error) {
    context.err(`board mods ${sub}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const home = homedir();
  process.exit(
    await modsCommand(argv[0] === "mods" ? argv.slice(1) : argv, {
      home,
      configDir: join(home, ".config/herdr-board"),
      env: process.env,
      out: (text) => console.log(text),
      err: (text) => console.error(text),
      json: argv.includes("--json"),
    }),
  );
}
