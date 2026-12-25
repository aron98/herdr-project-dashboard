/**
 * `board init` and `board engine start | status` (§4.5, §13.4). The engine
 * runs as a kept herdr-core terminal without a parent (D22), started through
 * the node runtime (§4.4) on the control node.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import {
  BOARD_CONTRACT,
  CONFIG_DEFAULTS,
  describeContractRange,
  type Health,
  healthContract,
} from "@herdr-board/core";
import {
  DataFolder,
  ENGINE_VERSION,
  EngineLockedError,
  HcRuntime,
  isEngineLocked,
  type NodeRuntime,
  RuntimeError,
  Store,
  type TerminalInfo,
  Topology,
} from "@herdr-board/engine";
import {
  checkServeSettings,
  expandHome,
  loadGlobalConfig,
  serveSettings,
} from "@herdr-board/engine/main";
import { type ParsedArgs, parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient, engineUrl, loadClientConfig } from "../client.ts";
import type { CliContext } from "../context.ts";
import { healthSkew, skewMessage } from "../contract.ts";
import { clientNode, engineInstall, START_SCRIPT, shQuote } from "./engine-install.ts";
import { engineMove } from "./engine-move.ts";
import { engineUpdate } from "./engine-update.ts";

/** The engine terminal's name (§4.5) and the label it is found by. */
export const ENGINE_TERMINAL_NAME = "board-engine";
export const ENGINE_LABEL = "board.engine";

export const INIT_USAGE = `Usage: board init [--data-dir <path>]

Creates ~/.config/herdr-board/config.toml if it is missing (with data_dir
set) and the data folder as a git repository (§5.1).`;

export const ENGINE_USAGE = `Usage: board engine start [--bin <path>]
       board engine status
       board engine install --on <node> [--bin <path>] [--bind <ip:port>] [--url <url>]
       board engine move --to <node> [--bin <path>] [--bind <ip:port>] [--url <url>]
       board engine update [--check]

start   Runs board-engine as a kept herdr-core terminal named board-engine
        (hc run --keep --bg --no-parent) and waits until it answers.
        --bin names the engine program (default: board-engine on the PATH);
        a path is taken from the current folder.
status  Reports the engine's terminal and its health.
install Puts the engine on an always-on node over SSH and makes this
        machine its client (board engine install, without --on, lists
        its options).
move    Moves the engine and its data folder from this machine to an
        always-on node (board engine move, without --to, lists its
        options).
update  Installs the newest engine release now; --check only says what
        the engine would do (board engine update --help).`;

export const DEFAULT_START_TIMEOUT_MS = 20_000;
export const DEFAULT_START_POLL_MS = 250;

export async function initCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { "data-dir": "path" });
  positionals(args, [], INIT_USAGE);
  await mkdir(context.configDir, { recursive: true });
  const configPath = join(context.configDir, "config.toml");
  let createdConfig = false;
  if (!(await exists(configPath))) {
    const dataDir = args.strings.get("data-dir") ?? CONFIG_DEFAULTS.data_dir;
    await writeFile(
      configPath,
      "# The board's global config (spec §12.1). Every other setting has its default.\n" +
        `data_dir = ${JSON.stringify(dataDir)}\n`,
      { flag: "wx" },
    );
    createdConfig = true;
  } else if (args.strings.has("data-dir")) {
    throw new CliError(`${configPath} exists already; set data_dir in it instead of --data-dir`);
  }
  const global = await loadGlobalConfig(context.configDir);
  const dataDir = expandHome(global.data_dir ?? CONFIG_DEFAULTS.data_dir, context.home);
  let engineRunning = false;
  try {
    // Opening the store lays the folder out and makes it a git repository.
    const store = await Store.open({ dataDir, global, watch: false });
    await store.close();
  } catch (error) {
    if (!(error instanceof EngineLockedError)) throw error;
    // A running engine holds it: it is set up already.
    engineRunning = true;
  }
  if (context.json) {
    context.out(
      JSON.stringify({
        config: configPath,
        created_config: createdConfig,
        data_dir: dataDir,
        engine_running: engineRunning,
      }),
    );
  } else {
    context.out(`${createdConfig ? "Created" : "Kept"} ${configPath}`);
    context.out(
      engineRunning
        ? `Data folder ${dataDir} is in use by the running engine`
        : `Data folder ${dataDir} is ready`,
    );
  }
  return 0;
}

export async function engineCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "start") return engineStart(parseArgs(rest, { bin: "path" }), context);
  if (sub === "status") return engineStatus(parseArgs(rest, {}), context);
  if (sub === "install") return engineInstall(rest, context);
  if (sub === "move") return engineMove(rest, context);
  if (sub === "update") return engineUpdate(rest, context);
  throw new UsageError(
    sub === undefined ? ENGINE_USAGE : `unknown command engine ${sub}\n\n${ENGINE_USAGE}`,
  );
}

function runtimeFor(context: CliContext, topology: Topology): NodeRuntime {
  return context.runtime?.(topology) ?? new HcRuntime(topology);
}

/** The engine's terminals on the control node, newest first. */
async function engineTerminals(runtime: NodeRuntime): Promise<TerminalInfo[]> {
  const terminals = await runtime.list("self", { [ENGINE_LABEL]: "1" });
  return [...terminals].sort((a, b) => b.createdMs - a.createdMs);
}

/** `argv` is the whole command line of an engine to start again, instead of `--bin`. */
async function engineStart(
  args: ParsedArgs,
  context: CliContext,
  argv?: string[],
): Promise<number> {
  positionals(args, [], ENGINE_USAGE);
  const { global, address } = await checkStart(context);
  const runtime = runtimeFor(context, Topology.fromConfig(global));
  const dataDir = expandHome(global.data_dir ?? CONFIG_DEFAULTS.data_dir, context.home);
  const running = (await engineTerminals(runtime).catch(runtimeError)).find(
    (t) => t.state === "live",
  );
  let replaced: string | undefined;
  if (running) {
    if (await engineHolds(context, runtime, dataDir, running)) {
      report(context, { started: false, terminal: running.address }, [
        `board-engine is already running in terminal ${running.address}`,
      ]);
      return 0;
    }
    // No engine took the data folder in the time an engine has to start: the
    // terminal is what herdr-core left in its place (a shell, as it keeps
    // terminals, after a crash). It is ended, so the name is free and only
    // one engine runs.
    if ((await terminalState(runtime, running.address)) === "live") {
      await runtime.kill(running.address).catch(runtimeError);
    }
    await runtime.remove(running.address).catch(() => {});
    replaced = running.address;
  }
  // The terminal starts in the home folder, so a path is made absolute from
  // where the command ran; a bare name is looked up on the PATH.
  const given = args.strings.get("bin");
  const bin =
    given === undefined
      ? ENGINE_TERMINAL_NAME
      : given.includes("/")
        ? resolve(context.cwd, expandHome(given, context.home))
        : given;
  const terminal = await runtime
    .start("self", argv ?? [bin], {
      name: ENGINE_TERMINAL_NAME,
      labels: { [ENGINE_LABEL]: "1" },
      cwd: context.home,
    })
    .catch(runtimeError);
  const host = address.hostname.includes(":") ? `[${address.hostname}]` : address.hostname;
  const url = `${address.https ? "https" : "http"}://${host}:${address.port}`;
  const health = await waitUntilUp(context, runtime, terminal, url, address.https);
  report(
    context,
    {
      started: true,
      terminal: terminal.address,
      url,
      version: health?.version ?? null,
      replaced: replaced ?? null,
    },
    [
      ...(replaced
        ? [`Ended terminal ${replaced}: no engine ran in it any more (a shell after a crash)`]
        : []),
      `board-engine started in terminal ${terminal.address}, listening on ${url}` +
        (health ? ` (version ${health.version})` : ""),
    ],
  );
  return 0;
}

/**
 * What stands in the way of a start of the engine here, found before a
 * terminal starts or ends: settings it would refuse at start-up (§13.1), and
 * a `client.toml` that says the engine runs on another machine.
 */
export async function checkStart(context: CliContext): Promise<{
  global: Awaited<ReturnType<typeof loadGlobalConfig>>;
  address: ReturnType<typeof checkServeSettings>;
}> {
  const global = await loadGlobalConfig(context.configDir);
  let address: ReturnType<typeof checkServeSettings>;
  try {
    address = checkServeSettings(serveSettings(global, context.home));
  } catch (error) {
    throw new CliError(
      `the engine would refuse to start: ${error instanceof Error ? error.message : error}`,
    );
  }
  await refuseAfterMove(context, global, address.hostname);
  return { global, address };
}

/** The engine's live terminals here; none when it runs outside herdr-core. */
async function liveEngineTerminals(context: CliContext): Promise<TerminalInfo[]> {
  const global = await loadGlobalConfig(context.configDir);
  const runtime = runtimeFor(context, Topology.fromConfig(global));
  return (await engineTerminals(runtime)).filter((t) => t.state === "live");
}

/**
 * How a person restarts the engine that runs here, with the command line it
 * has now; `undefined` when no terminal here is seen to run it, so
 * {@link restartEngineHere} can't restart it either.
 */
export async function restartByHand(context: CliContext): Promise<string | undefined> {
  const live = await liveEngineTerminals(context).catch(() => []);
  if (live.length === 0) return undefined;
  const [program = ENGINE_TERMINAL_NAME] = live[0]?.argv ?? [];
  // The start script's command line begins with `env`, and it restarts by itself.
  if (program === "env") return `sh ~/${START_SCRIPT}`;
  const bin = /^[\w./-]+$/.test(program) ? program : shQuote(program);
  return `hc kill board-engine, then board engine start${program === ENGINE_TERMINAL_NAME ? "" : ` --bin ${bin}`}`;
}

/**
 * Restarts the engine on this machine, for a setting it reads at its start:
 * hangs its terminal up, waits until it has let go of the data folder (it
 * commits what is pending first), and starts the same command line again (the
 * start script's sets a variable with `env` first). Agent runs are other
 * terminals and go on. An engine that couldn't start again is left running.
 */
export async function restartEngineHere(context: CliContext): Promise<void> {
  const { global } = await checkStart(context);
  const runtime = runtimeFor(context, Topology.fromConfig(global));
  const live = await liveEngineTerminals(context).catch(runtimeError);
  if (live.length === 0) {
    throw new CliError(
      "the engine doesn't run in a terminal board engine start made; restart it the way it was started",
    );
  }
  for (const terminal of live) {
    await runtime.kill(terminal.address).catch(runtimeError);
    await runtime.remove(terminal.address).catch(() => {});
  }
  const until = Date.now() + (context.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
  while (holdsDataFolder(dataDirOf(global, context))) {
    if (Date.now() >= until) throw new CliError("the engine was told to stop, but still runs");
    await Bun.sleep(context.startPollMs ?? DEFAULT_START_POLL_MS);
  }
  const argv = live[0]?.argv ?? [];
  try {
    await engineStart(parseArgs([], { bin: "path" }), context, argv.length > 0 ? argv : undefined);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw new CliError(`the engine was stopped, and didn't start again: ${error.message}`);
  }
}

/**
 * Whether the engine in `terminal` holds the data folder. An engine takes
 * the lock (§5.6) as it opens the folder, moments after it starts; a terminal
 * younger than the start timeout is given until then to take it, so a second
 * `board engine start` doesn't end an engine that is still starting. One
 * older than that without the lock (or that ends) runs no engine.
 */
async function engineHolds(
  context: CliContext,
  runtime: NodeRuntime,
  dataDir: string,
  terminal: TerminalInfo,
): Promise<boolean> {
  const until = terminal.createdMs + (context.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
  const poll = context.startPollMs ?? DEFAULT_START_POLL_MS;
  for (;;) {
    if (holdsDataFolder(dataDir)) return true;
    if (Date.now() >= until) return false;
    if ((await terminalState(runtime, terminal.address)) !== "live") return false;
    await Bun.sleep(Math.min(poll, Math.max(0, until - Date.now())));
  }
}

async function terminalState(
  runtime: NodeRuntime,
  address: string,
): Promise<TerminalInfo["state"] | undefined> {
  const terminals = await runtime.list("self", { [ENGINE_LABEL]: "1" }).catch(runtimeError);
  return terminals.find((t) => t.address === address)?.state;
}

function dataDirOf(
  global: Awaited<ReturnType<typeof loadGlobalConfig>>,
  context: CliContext,
): string {
  return expandHome(global.data_dir ?? CONFIG_DEFAULTS.data_dir, context.home);
}

/**
 * Whether an engine runs on this machine: one holds the lock of the data
 * folder its config names. An engine that only answers here, through a tunnel,
 * doesn't.
 */
export async function engineRunsHere(context: CliContext): Promise<boolean> {
  return lockedHere(dataDirOf(await loadGlobalConfig(context.configDir), context));
}

/** Whether an engine on this machine certainly holds the data folder's lock; a lock that can't be tried doesn't count. */
function lockedHere(dataDir: string): boolean {
  try {
    return isEngineLocked(new DataFolder(dataDir).lock);
  } catch {
    return false;
  }
}

/**
 * Whether an engine holds the data folder's lock (§5.6), tested without
 * writing the lock file. A folder without the lock has no engine; a lock
 * that can't be tried for another reason counts as held, so nothing is
 * ended on a guess.
 */
function holdsDataFolder(dataDir: string): boolean {
  try {
    return isEngineLocked(new DataFolder(dataDir).lock);
  } catch {
    return true;
  }
}

/**
 * Refuses to start an engine here when `client.toml`, as `board engine
 * install` or `move` wrote it, points at the engine on a node: a second
 * engine, on this machine's copy of the data, would split the board in two.
 * An address of this machine (loopback, its `bind` or `public_url` host, a
 * network address or its host name) is not refused, nor a `client.toml`
 * written by hand.
 */
async function refuseAfterMove(
  context: CliContext,
  global: Awaited<ReturnType<typeof loadGlobalConfig>>,
  bindHost: string,
): Promise<void> {
  const remote = await remoteEngine(context, global, bindHost);
  if (remote === undefined) return;
  const { node, url, path } = remote;
  throw new CliError(
    `the engine runs on ${node}: ${path} points at it (${url}), as board engine install or ` +
      "move wrote it. Starting one here too would split the board between two copies of its " +
      `data. To run the engine here again, remove url from ${path} (or point it at this ` +
      "machine), then run board engine start.",
  );
}

/**
 * The node the engine runs on when `client.toml`, as `board engine install`
 * or `move` wrote it, points at an address that isn't this machine's
 * (loopback, `bindHost`, the `public_url` host, a network address or its
 * host name); `undefined` otherwise, and for a `client.toml` written by hand.
 */
async function remoteEngine(
  context: CliContext,
  global: Awaited<ReturnType<typeof loadGlobalConfig>>,
  bindHost: string | undefined,
): Promise<{ node: string; url: string; path: string } | undefined> {
  const path = join(context.configDir, "client.toml");
  const text = await readFile(path, "utf8").catch(() => undefined);
  const node = text === undefined ? undefined : clientNode(text);
  if (node === undefined) return undefined;
  const url = (await loadClientConfig(context.configDir)).url;
  if (url === undefined) return undefined;
  const host = hostOf(url);
  const own = new Set(["localhost", bindHost, hostOf(global.public_url), ...ownAddresses()]);
  if (host === undefined || own.has(host) || isLoopback(host) || isOwnName(host)) return undefined;
  return { node, url, path };
}

function hostOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    return new URL(url).hostname.replace(/^\[(.*)\]$/, "$1");
  } catch {
    return undefined;
  }
}

/** This machine's network addresses (its Tailscale address among them). */
function ownAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((list) =>
    (list ?? []).map((i) => i.address.replace(/%.*$/, "")),
  );
}

/** This machine's host name, bare or as the first label of a longer name (`homelab.tailnet.ts.net`). */
function isOwnName(host: string): boolean {
  if (isIP(host) !== 0) return false;
  const name = hostname().toLowerCase().split(".")[0];
  return name !== undefined && name !== "" && host.toLowerCase().split(".")[0] === name;
}

function isLoopback(host: string): boolean {
  return host === "::1" || /^127\./.test(host);
}

/**
 * Waits until the engine answers at `url`, or its terminal ends (then its
 * output is the error). Over HTTP it asks for health with the token the
 * engine writes on its first start; over HTTPS, whose certificate names a
 * host rather than the bind address, it only checks that the engine answers.
 */
async function waitUntilUp(
  context: CliContext,
  runtime: NodeRuntime,
  terminal: TerminalInfo,
  url: string,
  https: boolean,
): Promise<Health | undefined> {
  const fetcher = context.fetch ?? fetch;
  const timeout = context.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const poll = context.startPollMs ?? DEFAULT_START_POLL_MS;
  const until = Date.now() + timeout;
  const tokenPath = join(context.configDir, "token");
  for (;;) {
    const token = https ? undefined : await readFile(tokenPath, "utf8").catch(() => undefined);
    try {
      const response = await fetcher(`${url}/v1/health`, {
        ...(token ? { headers: { authorization: `Bearer ${token.trim()}` } } : {}),
        ...(https ? { tls: { rejectUnauthorized: false } } : {}),
      });
      if (response.ok) return (await response.json()) as Health;
      // Without the token a 401 still says the engine is up.
      if (response.status === 401 && token === undefined) return undefined;
      if (response.status === 401) {
        throw new CliError(`the engine at ${url} refuses the token in ${tokenPath}`);
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      // Not listening yet.
    }
    const now = (await runtime.list("self", { [ENGINE_LABEL]: "1" }).catch(runtimeError)).find(
      (t) => t.address === terminal.address,
    );
    if (!now || now.state === "finished") {
      const output = await runtime
        .read(terminal.address, 50)
        .then((r) => r.text.trim())
        .catch(() => "");
      const how = now?.exitCode != null ? ` with exit code ${now.exitCode}` : "";
      throw new CliError(
        `board-engine in terminal ${terminal.address} ended${how}${output ? `:\n${output}` : ""}`,
      );
    }
    if (Date.now() >= until) {
      throw new CliError(
        `board-engine in terminal ${terminal.address} didn't answer at ${url} within ` +
          `${Math.round(timeout / 1000)} s; look at the terminal (hc read ${terminal.address})`,
      );
    }
    await Bun.sleep(poll);
  }
}

async function engineStatus(args: ParsedArgs, context: CliContext): Promise<number> {
  positionals(args, [], ENGINE_USAGE);
  const lines: string[] = [];
  let terminal: TerminalInfo | undefined;
  let terminalError: string | null = null;
  /** No herdr-core on this machine at all: nothing here can run an engine. */
  let hcMissing = false;
  let global: Awaited<ReturnType<typeof loadGlobalConfig>> | undefined;
  try {
    global = await loadGlobalConfig(context.configDir);
    const runtime = runtimeFor(context, Topology.fromConfig(global));
    const terminals = await engineTerminals(runtime);
    terminal = terminals.find((t) => t.state === "live") ?? terminals[0];
  } catch (error) {
    terminalError = error instanceof Error ? error.message : String(error);
    hcMissing = error instanceof RuntimeError && error.kind === "hc_missing";
  }
  // A client of an engine on a node (install or move made it one) has no
  // engine terminal of its own, and shouldn't start one.
  const remote = terminal
    ? undefined
    : await remoteEngine(context, global ?? {}, bindHost(global, context.home));
  const url = await engineUrl(context);
  let health: Health | undefined;
  let engineError: string | null = null;
  try {
    health = await (await EngineClient.connect(context)).get<Health>("/v1/health");
  } catch (error) {
    engineError = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
  }
  // An engine answers and no terminal here is seen to run it: an engine on
  // this machine (hc failing, or started outside herdr-core) holds the data
  // folder's lock (§5.6); otherwise this machine is a client of one elsewhere,
  // reached through client.toml (an SSH tunnel, say). /v1/health reports no
  // host, so the URL says where.
  const answersElsewhere = !remote && !terminal && health !== undefined;
  const localDataDir = answersElsewhere && global ? dataDirOf(global, context) : undefined;
  const local = localDataDir !== undefined && lockedHere(localDataDir);
  const client = answersElsewhere && !local;
  const unsure = client && terminalError !== null && !hcMissing;
  if (remote) {
    lines.push(
      `Terminal: none here; the engine runs on ${remote.node} and this machine is its client ` +
        `(${remote.path})`,
    );
  } else if (local) {
    lines.push(
      terminalError
        ? `Terminal: unknown (${terminalError}); an engine on this machine holds the data ` +
            `folder ${localDataDir}`
        : `Terminal: none; an engine on this machine runs outside herdr-core (it holds the ` +
            `data folder ${localDataDir})`,
    );
  } else if (unsure) {
    lines.push(
      `Terminal: unknown (${terminalError}); this machine is probably a client of the engine ` +
        `at ${url}`,
    );
  } else if (client) {
    lines.push(`Terminal: none here; this machine is a client of the engine at ${url}`);
  } else if (terminal) {
    const ended =
      terminal.state === "finished"
        ? ` (ended${terminal.exitCode != null ? ` with exit code ${terminal.exitCode}` : ""})`
        : "";
    lines.push(`Terminal: ${terminal.address}, ${terminal.state}${ended}`);
  } else {
    lines.push(
      terminalError
        ? `Terminal: unknown (${terminalError})`
        : "Terminal: none on this machine (start it with: board engine start)",
    );
  }
  const skew = health ? healthSkew(health) : undefined;
  if (health) {
    const range = describeContractRange(healthContract(health));
    lines.push(
      `Engine: ${health.status} at ${url}, version ${health.version} (contract ${range}), since ${health.started_at}`,
    );
    lines.push(...updateLines(health));
    lines.push(`This board: version ${ENGINE_VERSION} (contract ${BOARD_CONTRACT})`);
    if (skew !== undefined) {
      lines.push(
        ...skewMessage(skew, { ...healthContract(health), version: health.version }, url).split(
          "\n",
        ),
      );
    }
    lines.push(
      health.node_reachability === "checked"
        ? `Nodes: checked at ${health.nodes_checked_at}`
        : "Nodes: not checked yet",
    );
    for (const f of health.problems.invalid_files) {
      lines.push(`  invalid file ${f.path}${f.line ? `:${f.line}` : ""}: ${f.message}`);
    }
    for (const n of health.problems.unreachable_nodes) {
      // The list holds workers that are reachable but not ready too (D89).
      lines.push(
        n.message.startsWith("not ready:")
          ? `  node ${n.node} ${n.message}`
          : `  node ${n.node} unreachable: ${n.message}`,
      );
    }
    for (const p of health.problems.stopped_parts ?? []) {
      lines.push(`  the engine's ${p.part} didn't start (it keeps trying): ${p.message}`);
    }
  } else {
    lines.push(`Engine: not answering at ${url} (${engineError})`);
  }
  report(
    context,
    {
      terminal: terminal
        ? { address: terminal.address, state: terminal.state, exit_code: terminal.exitCode }
        : null,
      terminal_error: remote || (client && !unsure) ? null : terminalError,
      engine_node: remote?.node ?? null,
      client_of: remote || client ? url : null,
      url,
      engine: health ?? null,
      engine_error: engineError,
      board: { version: ENGINE_VERSION, contract: BOARD_CONTRACT },
      contract_skew: skew ?? null,
    },
    lines,
  );
  return health ? 0 : 1;
}

/** The version kept, the channel, and how the last update went (spec §4.6). */
export function updateLines(health: Health): string[] {
  const { update } = health;
  if (!update) return [];
  const lines = [
    `Update channel: ${update.channel}` +
      (update.previous ? `; previous version kept: v${update.previous}` : ""),
  ];
  if (update.state === "switching") {
    lines.push(
      update.changes_held
        ? "Update: switching now; changes are taken once the new engine is healthy"
        : "Update: the new engine has yet to prove healthy; changes are taken already",
    );
  }
  const { last } = update;
  if (last) {
    const result = {
      updated: `updated from v${last.from} to v${last.to}`,
      rolled_back: `v${last.to} was rolled back to v${last.from}`,
      refused: `the switch from v${last.from} to v${last.to} didn't happen`,
    }[last.result];
    lines.push(`Last update: ${result} at ${last.at}${last.reason ? `: ${last.reason}` : ""}`);
  }
  return lines;
}

function report(context: CliContext, json: unknown, lines: readonly string[]): void {
  if (context.json) context.out(JSON.stringify(json));
  else for (const line of lines) context.out(line);
}

/** The host this machine's engine would listen on; `undefined` for settings it would refuse. */
function bindHost(
  global: Awaited<ReturnType<typeof loadGlobalConfig>> | undefined,
  home: string,
): string | undefined {
  if (global === undefined) return undefined;
  try {
    return checkServeSettings(serveSettings(global, home)).hostname;
  } catch {
    return undefined;
  }
}

function runtimeError(error: unknown): never {
  if (error instanceof RuntimeError) {
    throw new CliError(`herdr-core: ${error.message}${error.hint ? ` (${error.hint})` : ""}`);
  }
  throw error;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
