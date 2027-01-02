/**
 * `board engine move --to <node>` (§4.5): moves a single-node setup to an
 * always-on node, the remote-control topology.
 *
 * 1. Checks this machine: its data folder is a git repository and no run is
 *    in progress (a run's agent runs under this machine's herdr-core, which
 *    the node's engine can't follow).
 * 2. Prepares the node as `board engine install` does (binary, config,
 *    start script and startup entry), and checks that its data folder is
 *    empty, holds only what an engine without projects made, or already
 *    holds this history (an earlier move). The node's global config must
 *    hold this machine's settings (agent profiles, `[review]`, limits,
 *    `[nodes.*]` …), or none, so they are carried over; only where the
 *    engine is reached, its data folder and its self-update (`[update]`)
 *    are the node's own ({@link planNodeConfig}).
 * 3. Stops the engine here (its terminal is hung up, and it commits what is
 *    pending as it stops), then opens the data folder once to commit what
 *    changed while nothing watched (§5.6), which also shows that no engine
 *    holds it any more.
 * 4. Copies the data folder to the node: its history as a git bundle, which
 *    the node clones (the push), and `runtime/` (run records, inbox, state
 *    entries, schedules, attach sessions), which git doesn't hold. The
 *    global `workflow.toml` is copied as it is. A folder already there is
 *    moved aside, never deleted.
 * 5. Starts the engine there and makes this machine its client, as
 *    `install` does.
 *
 * Running it again after a move copies nothing: the node holds the history.
 * When a step after the engine here stopped fails, the error says how to go
 * on: run the move again, or start the engine here.
 */
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_DEFAULTS,
  formatGlobalConfig,
  type GlobalConfig,
  isRunInProgress,
  parseGlobalConfig,
  type Run,
} from "@herdr-board/core";
import {
  DataFolder,
  EngineLockedError,
  git,
  HcRuntime,
  LOCK_FILE,
  loadRuns,
  RuntimeError,
  Store,
  Topology,
} from "@herdr-board/engine";
import { expandHome, loadGlobalConfig } from "@herdr-board/engine/main";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError } from "../client.ts";
import type { CliContext } from "../context.ts";
import { ENGINE_LABEL } from "./engine.ts";
import {
  CONFIG,
  checkNodeName,
  connectClient,
  installSummary,
  type Node,
  type PreparedNode,
  prepareNode,
  STOP_ENGINE,
  sayFor,
  shQuote,
  startOnNode,
} from "./engine-install.ts";

export const MOVE_USAGE = `Usage: board engine move --to <node> [--bin <path>] [--bind <ip:port>] [--url <url>]
                         [--update stable|off]

Moves the engine from this machine to an always-on node (spec §4.5): installs
it there as board engine install does, stops the engine here, copies the data
folder there (its git history, and runtime/ with the run records and the
inbox) with the global workflow.toml and the settings of config.toml, starts
the engine there and points client.toml at it. Refused while runs are in
progress, when the node's data folder holds other data, or when its
config.toml or workflow.toml has other settings. The data folder here is
kept as it was.

--to    The node, as ssh reaches it (a host, user@host or a Host from
        ~/.ssh/config); it must log in with a key and have git.
--bin   The engine binary for the node's platform (from bun run
        build:binaries or a release); default: compiled from this checkout
        (a release's board has none, so it needs --bin).
--bind  Where the engine listens, when the node has no config yet.
--url   The engine's address from this machine; default: the node config's
        public_url, else its bind address; for a loopback one (an SSH
        tunnel), the address client.toml has for this node.
--update  The node's update channel, as for board engine install.`;

/** Where the copy waits on the node, from its home folder. */
const STAGING = ".cache/herdr-board/move";
const BUNDLE = "data.bundle";
const WORKFLOW = "workflow.toml";
const NODE_WORKFLOW = `.config/herdr-board/${WORKFLOW}`;

const DEFAULT_STOP_WAIT_MS = 20_000;
/** How long the node may take to clone the history and put the copy in place. */
export const COPY_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_STOP_POLL_MS = 250;

/** The node's data folder, as {@link nodeDataState} finds it. */
export type NodeDataState =
  /** Missing or empty. */
  | "empty"
  /**
   * Not empty, but without projects: what an engine `board engine install`
   * started made, or anything else without `projects/` content. It is moved
   * aside, never deleted.
   */
  | "fresh"
  /** It holds this machine's history already (an earlier move). */
  | "moved"
  /** It holds other data. */
  | "other";

export async function engineMove(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {
    to: "string",
    bin: "path",
    bind: "string",
    url: "string",
    update: "string",
  });
  positionals(args, [], MOVE_USAGE);
  const name = args.strings.get("to");
  if (!name) throw new UsageError(`engine move needs --to <node>\n\n${MOVE_USAGE}`);
  checkNodeName(name, "--to");
  const say = sayFor(context);

  // 1. This machine.
  const global = await loadGlobalConfig(context.configDir);
  const configPath = join(context.configDir, "config.toml");
  const dataDir = expandHome(global.data_dir ?? CONFIG_DEFAULTS.data_dir, context.home);
  if (!(await isDirectory(join(dataDir, ".git")))) {
    throw new CliError(`${dataDir} isn't a data folder (no git repository there); nothing to move`);
  }
  await refuseRunsInProgress(dataDir, "");
  const workflowPath = join(context.configDir, WORKFLOW);
  const workflow = await readOptional(workflowPath);

  // 2. The node.
  const prepared = await prepareNode(name, args, context, say);
  const { node, facts } = prepared;
  if (!facts.git) {
    throw new CliError(
      `git isn't installed on ${name} (no git on the PATH there); install it first`,
    );
  }
  const remoteDir = expandHome(prepared.global.data_dir ?? CONFIG_DEFAULTS.data_dir, facts.home);
  const before = await nodeDataState(node, remoteDir, await head(dataDir));
  if (before === "other") throw otherData(name, remoteDir);
  const nodeWorkflow = await nodeFile(node, NODE_WORKFLOW);
  if (workflow !== undefined && nodeWorkflow !== undefined && nodeWorkflow !== workflow) {
    throw new CliError(
      `~/${NODE_WORKFLOW} on ${name} differs from ${workflowPath}; make them the same ` +
        "(or remove the one on the node) and run board engine move again",
    );
  }
  const config = planNodeConfig(global, prepared.global);
  if (config.action === "differs") {
    throw new CliError(
      `~/${CONFIG} on ${name} has other settings than ${configPath} (${config.keys.join(", ")}); ` +
        `make them the same (only ${NODE_OWN_NAMES} may differ) and run board engine move again`,
    );
  }

  // 3. The engine here.
  const stopped = await stopLocalEngine(context, global, dataDir, workflowPath, workflow);
  say(
    stopped > 0
      ? `Stopped the engine here; ${dataDir} is committed`
      : `The engine isn't running here; ${dataDir} is committed`,
  );
  await refuseRunsInProgress(dataDir, "board engine start, wait for them to finish, then ");
  const localHead = await head(dataDir);
  if (localHead === "") throw new CliError(`${dataDir} has no commit yet; nothing to move`);
  if ((await git(dataDir, ["status", "--porcelain"])).trim() !== "") {
    throw new CliError(
      `${dataDir} has changes that aren't committed; start the engine here (board engine start) ` +
        "so it commits them, then run board engine move again",
    );
  }

  try {
    // The node's config is written only once the engine here has stopped,
    // so a move that stops earlier leaves the node as it was.
    const absolute = config.action === "carry" ? absolutePaths(config.config) : [];
    if (config.action === "carry") {
      await copyText(node, config.text, CONFIG, { keepOld: true });
      prepared.global = config.config;
      say(
        `Carried the settings of ${configPath} (${config.keys.join(", ")}) over to ~/${CONFIG} on ` +
          `${name}; ${NODE_OWN_NAMES} are the node's own` +
          ` (the file it replaced is ~/${CONFIG}${BEFORE_MOVE})`,
      );
      if (absolute.length > 0) {
        say(
          `Check these settings on ${name}: they name absolute paths of this machine, carried as ` +
            `they are (a leading ~ is each node's own home folder): ` +
            absolute.map((a) => `${a.setting} = ${a.path}`).join(", "),
        );
      }
    }

    // 4. The data folder on the node.
    const state = await nodeDataState(node, remoteDir, localHead);
    let copied = false;
    let movedAside: string | null = null;
    if (state === "moved") {
      say(`${name}:${remoteDir} holds this history already; nothing copied`);
    } else if (state === "other") {
      throw otherData(name, remoteDir);
    } else {
      movedAside = await copyDataFolder(prepared, dataDir, remoteDir, localHead);
      copied = true;
      say(`Copied ${dataDir} to ${name}:${remoteDir} (history and runtime/)`);
      if (movedAside) say(`The folder that was there is now ${name}:${movedAside}`);
    }
    let workflowCopied = false;
    if (workflow !== undefined && nodeWorkflow === undefined) {
      // Copied byte for byte, so the next move finds the same file.
      await copyText(node, workflow, NODE_WORKFLOW, { keepOld: false });
      workflowCopied = true;
      say(`Copied ${workflowPath} to ${name}:~/${NODE_WORKFLOW}`);
    }

    // 5. The engine there, and this machine as its client.
    const engine = await startOnNode(prepared, context, say, {
      restart: copied || workflowCopied || config.action === "carry",
    });
    const local = await connectClient(context, prepared, engine.token, say);
    say(
      `The engine now runs on ${name}. ${dataDir} here is kept as it was; board engine ` +
        "start refuses to run an engine here while client.toml points there.",
    );
    if (context.json) {
      context.out(
        JSON.stringify({
          ...installSummary(prepared, engine, local),
          data_dir: remoteDir,
          data: copied ? "copied" : "present",
          moved_aside: movedAside,
          head: localHead,
          workflow: workflowCopied ? "copied" : workflow === undefined ? null : "present",
          settings: config.action === "carry" ? "carried" : "same",
          absolute_paths: absolute,
          local_engine: stopped > 0 ? "stopped" : "not running",
        }),
      );
    }
  } catch (error) {
    // The engine here is stopped: say how to go on.
    throw stoppedHere(error, name, dataDir);
  }
  return 0;
}

/**
 * Settings that are the node's own: where its engine listens and is reached,
 * its data folder, and whether and from where it updates itself (`[update]`,
 * §4.6). Every other setting of the global config is carried over.
 */
export const NODE_OWN = [
  "data_dir",
  "bind",
  "public_url",
  "web_url",
  "allow_public_bind",
  "tls_cert",
  "tls_key",
  "update",
] as const satisfies readonly (keyof GlobalConfig)[];

/** {@link NODE_OWN} as `config.toml` writes them, for messages. */
const NODE_OWN_NAMES = NODE_OWN.map((key) => (key === "update" ? "[update]" : key)).join(", ");

/** Where a file the move replaced on the node is kept, after its name. */
const BEFORE_MOVE = ".before-move";

/** What to do with the node's global config, as {@link planNodeConfig} decides. */
export type NodeConfigPlan =
  /** It holds this machine's settings already. */
  | { action: "same" }
  /** It holds none of its own: write `text`, this machine's settings with the node's own. */
  | { action: "carry"; config: GlobalConfig; text: string; keys: string[] }
  /** It holds other settings (`keys`); the move is refused. */
  | { action: "differs"; keys: string[] };

/**
 * Compares this machine's global config with the node's, leaving out the
 * {@link NODE_OWN} settings. A node config with nothing else (as `install`
 * writes it) takes this machine's settings; one with the same settings is
 * kept; one with other settings is a person's, and the move is refused.
 */
export function planNodeConfig(local: GlobalConfig, node: GlobalConfig): NodeConfigPlan {
  const localSettings = settingsOf(local);
  const nodeSettings = settingsOf(node);
  const keys = [...new Set([...Object.keys(localSettings), ...Object.keys(nodeSettings)])]
    .filter((key) => !Bun.deepEquals(localSettings[key], nodeSettings[key]))
    .sort();
  if (keys.length === 0) return { action: "same" };
  if (Object.keys(nodeSettings).length > 0) return { action: "differs", keys };
  const own: Record<string, unknown> = {};
  for (const key of NODE_OWN) if (node[key] !== undefined) own[key] = node[key];
  const config = { ...own, ...localSettings } as GlobalConfig;
  const text =
    "# The board's global config (spec §12.1). board engine move carried its settings\n" +
    `# over from the machine the engine ran on before; ${NODE_OWN_NAMES}\n` +
    "# are this node's own.\n" +
    formatGlobalConfig(config);
  const parsed = parseGlobalConfig(text);
  if (!parsed.ok)
    throw new Error(`the carried config doesn't read back: ${parsed.issues[0]?.message}`);
  return { action: "carry", config: parsed.value, text, keys };
}

/** A carried setting that names an absolute path, as {@link absolutePaths} finds it. */
export interface AbsolutePath {
  /** The setting, as a dotted key: `worktree_root`, `agents.fast.argv`. */
  setting: string;
  path: string;
}

/**
 * The carried settings (all but {@link NODE_OWN}) that name absolute paths,
 * such as `worktree_root = "/Users/…"` or an agent's `argv`: they are this
 * machine's, and may not exist on the node.
 */
export function absolutePaths(config: GlobalConfig): AbsolutePath[] {
  const found: AbsolutePath[] = [];
  const walk = (value: unknown, setting: string): void => {
    if (typeof value === "string") {
      if (value.startsWith("/")) found.push({ setting, path: value });
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, setting);
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        walk(item, setting ? `${setting}.${key}` : key);
      }
    }
  };
  walk(settingsOf(config), "");
  return found;
}

function settingsOf(config: GlobalConfig): Record<string, unknown> {
  const settings: Record<string, unknown> = { ...config };
  for (const key of NODE_OWN) delete settings[key];
  return settings;
}

/**
 * The error of a step after the engine here stopped, with how to go on: the
 * engine here is stopped and `client.toml` still points here.
 */
function stoppedHere(error: unknown, node: string, dataDir: string): CliError {
  const message = error instanceof Error ? error.message : String(error);
  return new CliError(
    `${message}\nThe engine here is stopped and client.toml still points here, so no engine ` +
      `is running for this board. Run board engine move --to ${node} again to finish the move ` +
      `(it picks up where it stopped), or board engine start to run the engine here again on ` +
      `${dataDir}.`,
  );
}

/**
 * Writes `text` byte for byte to a path from the node's home folder, through
 * `scp` and a file next to it that is moved into place. With `keepOld`, a
 * file already there is kept with {@link BEFORE_MOVE} after its name.
 */
async function copyText(
  node: Node,
  text: string,
  path: string,
  options: { keepOld: boolean },
): Promise<void> {
  const local = await mkdtemp(join(tmpdir(), "board-move-"));
  try {
    const file = join(local, "file");
    await writeFile(file, text);
    const dir = path.slice(0, path.lastIndexOf("/"));
    await node.sh(`mkdir -p "$HOME/${dir}"\nrm -f "$HOME/${path}.new"\n`, `making ~/${dir}`);
    await node.copy(file, `${path}.new`);
    const keep = options.keepOld
      ? `if [ -f "$HOME/${path}" ]; then cp -p "$HOME/${path}" "$HOME/${path}${BEFORE_MOVE}"; fi\n`
      : "";
    await node.sh(`${keep}mv -f "$HOME/${path}.new" "$HOME/${path}"\n`, `writing ~/${path}`);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
}

function otherData(node: string, dir: string): CliError {
  return new CliError(
    `${node}:${dir} holds other data (projects with a history that isn't this machine's); ` +
      "move it aside there, or set another data_dir in the node's config, and run " +
      "board engine move again",
  );
}

/** Refuses while the data folder records runs in progress. */
async function refuseRunsInProgress(dataDir: string, then: string): Promise<void> {
  const runs = (await loadRuns(new DataFolder(dataDir), () => {})).filter((r) =>
    isRunInProgress(r),
  );
  if (runs.length === 0) return;
  throw new CliError(
    `runs are in progress here: ${runs.map(describeRun).join(", ")}. Their agents run under ` +
      `this machine's herdr-core, which the engine on the node can't follow; ${then}` +
      "wait for them to finish (or stop them) and run board engine move again",
  );
}

function describeRun(run: Run): string {
  return `${run.id} (${run.ticket ?? `${run.kind} in ${run.project}`}, ${run.state})`;
}

/** The data folder's commit, or "" before its first one. */
async function head(dataDir: string): Promise<string> {
  try {
    return (await git(dataDir, ["rev-parse", "--verify", "--quiet", "HEAD"])).trim();
  } catch {
    return "";
  }
}

/**
 * Ends the engine's terminals here, then waits until the data folder's lock
 * is free and opens it once, which commits what is pending. Returns how many
 * terminals it ended.
 */
async function stopLocalEngine(
  context: CliContext,
  global: Awaited<ReturnType<typeof loadGlobalConfig>>,
  dataDir: string,
  workflowPath: string,
  workflow: string | undefined,
): Promise<number> {
  const topology = Topology.fromConfig(global);
  const runtime = context.runtime?.(topology) ?? new HcRuntime(topology);
  let ended = 0;
  try {
    const terminals = await runtime.list("self", { [ENGINE_LABEL]: "1" });
    for (const terminal of terminals.filter((t) => t.state === "live")) {
      await runtime.kill(terminal.address);
      ended++;
    }
  } catch (error) {
    // Without a herdr-core here there is no engine terminal; the lock tells
    // whether an engine runs some other way.
    if (!(error instanceof RuntimeError)) throw error;
  }
  const timeout = context.startTimeoutMs ?? DEFAULT_STOP_WAIT_MS;
  const poll = context.startPollMs ?? DEFAULT_STOP_POLL_MS;
  const until = Date.now() + timeout;
  for (;;) {
    try {
      const store = await Store.open({
        dataDir,
        global,
        globalWorkflow: workflow ?? null,
        globalWorkflowPath: workflowPath,
        watch: false,
      });
      await store.close();
      return ended;
    } catch (error) {
      if (!(error instanceof EngineLockedError)) throw error;
      if (Date.now() >= until) {
        throw new CliError(
          `${error.message}; stop that engine and run board engine move again` +
            (ended > 0 ? " (its terminal was hung up, but it hasn't let go yet)" : ""),
        );
      }
    }
    await Bun.sleep(poll);
  }
}

/** What the node's data folder holds, compared with this machine's commit `localHead`. */
export async function nodeDataState(
  node: Node,
  dir: string,
  localHead: string,
): Promise<NodeDataState> {
  const commit =
    localHead === ""
      ? ""
      : `git -C "$d" merge-base --is-ancestor ${shQuote(localHead)} HEAD >/dev/null 2>&1 && echo moved && exit 0\n`;
  const out = await node.sh(
    `d=${shQuote(dir)}\n` +
      `if [ ! -e "$d" ] || [ -z "$(ls -A "$d" 2>/dev/null)" ]; then echo empty; exit 0; fi\n` +
      `if [ -z "$(ls -A "$d/projects" 2>/dev/null)" ]; then echo fresh; exit 0; fi\n` +
      commit +
      "echo other\n",
    `looking at ${dir}`,
  );
  const state = out.trim();
  if (state === "empty" || state === "fresh" || state === "moved") return state;
  return "other";
}

/** A file from the node's home folder, or `undefined` when it is missing. */
async function nodeFile(node: Node, path: string): Promise<string | undefined> {
  const out = await node.sh(
    `if [ -f "$HOME/${path}" ]; then echo present; cat "$HOME/${path}"; else echo missing; fi\n`,
    `reading ~/${path}`,
  );
  if (out.startsWith("missing")) return undefined;
  return out.slice(out.indexOf("\n") + 1);
}

/**
 * Copies the data folder to the node: the history as a bundle the node
 * clones, and `runtime/` without the lock. Assembled next to the target and
 * moved into place, so a failed copy leaves nothing half done; a folder
 * already there is moved aside. Returns where, if one was.
 */
async function copyDataFolder(
  prepared: PreparedNode,
  dataDir: string,
  remoteDir: string,
  localHead: string,
): Promise<string | null> {
  const { node, facts } = prepared;
  const local = await mkdtemp(join(tmpdir(), "board-move-"));
  try {
    const bundle = join(local, BUNDLE);
    await git(dataDir, ["bundle", "create", "--quiet", bundle, "--all"]);
    const runtime = new DataFolder(dataDir).runtime;
    const files: string[] = [];
    for (const entry of await readdir(runtime, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || entry.name === LOCK_FILE || isTempFile(entry.name)) continue;
      files.push(entry.name);
    }
    await node.sh(
      `rm -rf "$HOME/${STAGING}"\nmkdir -p "$HOME/${STAGING}/runtime"\n`,
      "making a folder for the copy",
    );
    await node.copy(bundle, `${STAGING}/${BUNDLE}`);
    for (const file of files) await node.copy(join(runtime, file), `${STAGING}/runtime/${file}`);
    const script = [
      "set -e",
      `PATH="$HOME/.local/bin:$PATH"`,
      `HC=${shQuote(facts.hc)}`,
      `s="$HOME/${STAGING}"`,
      `d=${shQuote(remoteDir)}`,
      // An engine an earlier install started there lets go of the folder.
      `set +e\n${STOP_ENGINE}set -e`,
      `rm -rf "$d.moving"`,
      `mkdir -p "$(dirname "$d")"`,
      `git -c core.hooksPath=/dev/null clone --quiet "$s/${BUNDLE}" "$d.moving"`,
      `git -C "$d.moving" remote remove origin`,
      `mkdir -p "$d.moving/runtime"`,
      `for f in "$s"/runtime/* "$s"/runtime/.[!.]*; do if [ -f "$f" ]; then cp -p "$f" "$d.moving/runtime/"; fi; done`,
      `if [ -f "$d.moving/runtime/runs.jsonl" ]; then chmod 600 "$d.moving/runtime/runs.jsonl"; fi`,
      `if [ -e "$d" ]; then a="$d.before-move-$(date +%Y%m%d-%H%M%S)"; mv "$d" "$a"; echo "aside=$a"; fi`,
      `mv "$d.moving" "$d"`,
      `rm -rf "$s"`,
      `echo "head=$(git -C "$d" rev-parse --verify --quiet HEAD || true)"`,
    ];
    // The clone of a long history on a slow node can take longer than a
    // script's usual minute.
    const out = await node.sh(`${script.join("\n")}\n`, `copying the data folder to ${remoteDir}`, {
      timeoutMs: COPY_TIMEOUT_MS,
    });
    const reported = new Map(
      out
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
    );
    if ((reported.get("head") ?? "") !== localHead) {
      throw new CliError(
        `the copy on ${node.name} is at ${reported.get("head") || "no commit"}, not ${localHead}`,
      );
    }
    return reported.get("aside") ?? null;
  } finally {
    await rm(local, { recursive: true, force: true });
  }
}

/** A half-written file of an interrupted atomic write (`.*.board-tmp`, `atomic.ts`). */
function isTempFile(name: string): boolean {
  return name.startsWith(".") && name.endsWith(".board-tmp");
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}
