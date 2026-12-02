/**
 * `board-engine`: the engine's entry point, compiled into one binary per
 * platform (plan M10, spec §4.5). It reads the global config (§12.1), opens
 * the data folder (§5.1), loads or creates the human token (§13.2) and serves
 * the API (§13.1) until it is stopped.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DEFAULTS, type GlobalConfig, parseGlobalConfig } from "@herdr-board/core";
import { ENGINE_VERSION } from "./api/health.ts";
import { type EngineServer, startServer } from "./api/server.ts";
import { loadOrCreateHumanToken } from "./api/token.ts";
import { isNotFound } from "./store/keys.ts";
import { Store } from "./store/store.ts";

export const USAGE = `Usage: board-engine [--version | --help]

Runs the Herdr board engine: reads ~/.config/herdr-board/config.toml, opens
the data folder and serves the API until it gets SIGINT or SIGTERM. Start it
with \`board engine start\`.`;

export class ConfigError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "ConfigError";
  }
}

/** `~/.config/herdr-board`. */
export function defaultConfigDir(home: string = homedir()): string {
  return join(home, ".config", "herdr-board");
}

/** Expands a leading `~` (`~` or `~/…`) to the home folder. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/** Reads `config.toml` from the config folder; a missing file is an empty config. */
export async function loadGlobalConfig(configDir: string): Promise<GlobalConfig> {
  const path = join(configDir, "config.toml");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return {};
    throw error;
  }
  const parsed = parseGlobalConfig(text);
  if (parsed.ok) return parsed.value;
  const issues = parsed.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
  throw new ConfigError(path, issues.join("; "));
}

export interface EngineOptions {
  /** Where `config.toml` and `token` are; `~/.config/herdr-board` by default. */
  configDir?: string;
  /** The home folder, for `~` in paths; the real one by default. */
  home?: string;
  /** Overrides the config's `bind` (tests use port 0). */
  bind?: string;
  /** Start-up warnings; stderr by default. */
  onWarning?: (message: string) => void;
}

export interface Engine {
  store: Store;
  server: EngineServer;
  stop(): Promise<void>;
}

/** Starts the engine: config, data folder, human token, API server. */
export async function startEngine(options: EngineOptions = {}): Promise<Engine> {
  const home = options.home ?? homedir();
  const configDir = options.configDir ?? defaultConfigDir(home);
  const global = await loadGlobalConfig(configDir);
  const dataDir = expandHome(global.data_dir ?? CONFIG_DEFAULTS.data_dir, home);
  const globalWorkflowPath = join(configDir, "workflow.toml");
  const store = await Store.open({
    dataDir,
    global,
    globalWorkflow: await readOptional(globalWorkflowPath),
    globalWorkflowPath,
  });
  try {
    const humanToken = await loadOrCreateHumanToken(join(configDir, "token"));
    const server = startServer({
      store,
      humanToken,
      bind: options.bind ?? global.bind ?? CONFIG_DEFAULTS.bind,
      allowPublicBind: global.allow_public_bind ?? false,
      ...(global.tls_cert && global.tls_key
        ? {
            tls: { cert: expandHome(global.tls_cert, home), key: expandHome(global.tls_key, home) },
          }
        : {}),
      ...(options.onWarning ? { onWarning: options.onWarning } : {}),
    });
    return {
      store,
      server,
      stop: async () => {
        await server.stop();
        await store.close();
      },
    };
  } catch (error) {
    await store.close();
    throw error;
  }
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** Runs `board-engine` with its arguments; resolves with the exit code once stopped. */
export async function main(argv: readonly string[]): Promise<number> {
  const [first, ...rest] = argv;
  if (first === "--version" || first === "-v") {
    console.log(ENGINE_VERSION);
    return 0;
  }
  if (first === "--help" || first === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (first !== undefined || rest.length > 0) {
    console.error(`board-engine: unknown argument ${first}\n\n${USAGE}`);
    return 2;
  }
  let engine: Engine;
  try {
    engine = await startEngine();
  } catch (error) {
    console.error(`board-engine: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log(`board-engine ${ENGINE_VERSION} listening on ${engine.server.url.href}`);
  const signal = await new Promise<string>((resolve) => {
    process.once("SIGINT", () => resolve("SIGINT"));
    process.once("SIGTERM", () => resolve("SIGTERM"));
  });
  console.log(`board-engine: ${signal}, stopping`);
  await engine.stop();
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
