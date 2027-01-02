/**
 * `board-engine`: the engine, compiled into one binary per platform (plan
 * M10, spec §4.5) from `bin.ts`, which runs {@link main}. It reads the global config (§12.1), opens
 * the data folder (§5.1), moves tickets out of states their workflow no
 * longer has (§6.4), prunes the stored inbox (§11), loads or creates the
 * human token (§13.2), starts the node checks (§4.3), serves the API
 * (§13.1) and the web board (§3.4), reconciles and tracks runs (§7.8) and
 * dispatches (§7.1) until it is stopped.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_PROFILES,
  CONFIG_DEFAULTS,
  engineVersionLine,
  type GlobalConfig,
  parseGlobalConfig,
} from "@herdr-board/core";
import type { WebBundle } from "@herdr-board/web/bundle";
import { type ResolvedBind, resolveBind } from "./api/bind.ts";
import { ENGINE_CONTRACT } from "./api/contract.ts";
import { WriteGate } from "./api/gate.ts";
import { ENGINE_VERSION } from "./api/health.ts";
import { type EngineServer, startServer } from "./api/server.ts";
import { HumanAuth, SESSIONS_FILE } from "./api/session.ts";
import { loadTls } from "./api/tls.ts";
import { loadOrCreateHumanToken } from "./api/token.ts";
import { accountEnvPaths } from "./dispatch/accounts.ts";
import { ChatService } from "./dispatch/chats.ts";
import { Dispatcher } from "./dispatch/dispatcher.ts";
import { agentEngineUrl } from "./dispatch/engine-url.ts";
import { checkLimit } from "./dispatch/handoff.ts";
import { checkSignIn, signedOutRuns } from "./dispatch/sign-in.ts";
import { RunTracker, type RunTrackerOptions } from "./dispatch/tracker.ts";
import { GitHubAppService, type GitHubAppServiceOptions } from "./forge/github/credentials.ts";
import { PullRequestFollower } from "./forge/pull-requests.ts";
import { NodesService } from "./nodes/service.ts";
import { type NodeSpec, Topology } from "./nodes/topology.ts";
import { HcRuntime } from "./runtime/hc-runtime.ts";
import type { NodeRuntime } from "./runtime/types.ts";
import { Scheduler } from "./schedule/scheduler.ts";
import { GlobalSettings } from "./settings/global.ts";
import { isNotFound } from "./store/keys.ts";
import { DATA_FORMAT } from "./store/migrate.ts";
import { Store, type StoreOptions } from "./store/store.ts";
import { SyncService, type SyncServiceOptions } from "./sync/service.ts";
import { waitingClients } from "./update/contracts.ts";
import { PINNED_KEYS } from "./update/keys.ts";
import {
  askSelf,
  GO_BACK_AFTER_MS,
  HEALTHY_FOR_MS,
  HEALTHY_WITHIN_MS,
  type ProbationTimes,
  probation,
  RECORD_WITHIN_MS,
  wait,
} from "./update/probation.ts";
import { GO_BACK_TERMINAL_NAME, START_SCRIPT_NAME, UPDATE_LABEL } from "./update/rules.ts";
import {
  defaultUpdateStateFile,
  switchAbility,
  UpdateService,
  type UpdateServiceOptions,
} from "./update/service.ts";
import { type EngineWork, Switcher, type SwitcherOptions } from "./update/switch.ts";
import { keepSwitched, switchBack } from "./update/switch-back.ts";
import { EngineParts } from "./update/work.ts";
import { pruneStoredInbox } from "./views/inbox.ts";
import { embeddedWebBundle } from "./web-bundle.ts" with { type: "macro" };

export { resolveBind };

/** The web board (§3.4), built when this module is bundled or loaded. */
const WEB_BUNDLE: WebBundle = embeddedWebBundle();

export const USAGE = `Usage: board-engine [--version | --help]

Runs the Herdr board engine: reads ~/.config/herdr-board/config.toml, opens
the data folder and serves the API until it gets SIGINT, SIGTERM or SIGHUP.
Start it with \`board engine start\`.`;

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
  /** The engine's version; this build's by default. Tests run two versions. */
  version?: string;
  /** Overrides the config's `bind` (tests use port 0). */
  bind?: string;
  /** Start-up warnings; stderr by default. */
  onWarning?: (message: string) => void;
  /** The node runtime (§4.4); herdr-core through `hc` by default. Tests pass a fake. */
  runtime?: (topology: Topology) => NodeRuntime;
  /** Milliseconds between node checks (§4.3); 30 s by default. */
  nodeCheckInterval?: number;
  /** Options for the store, for tests (commit interval, watching). */
  store?: Pick<StoreOptions, "commitInterval" | "watch" | "watchDebounce" | "dataFormat">;
  /** The clock; the real one by default. */
  now?: () => Date;
  /** Tracker timings, for tests (stop grace, reconnect delay). */
  tracker?: Pick<RunTrackerOptions, "stopGraceMs" | "reconnectMs">;
  /** Milliseconds between dispatcher passes besides those after changes (§7.1); 30 s by default. */
  dispatchInterval?: number;
  /** GitHub's API for the board's App (§8.6); tests point it at a fake GitHub. */
  github?: Pick<GitHubAppServiceOptions, "apiUrl" | "fetch">;
  /** Milliseconds between the pull requests' follower's passes besides those after changes (§8.5). */
  pullRequestInterval?: number;
  /** Issue sync timings, for tests (the gap between creates, the first retry). */
  sync?: Pick<SyncServiceOptions, "createIntervalMs" | "retryFirstMs" | "settleMs">;
  /**
   * The update check (§4.6), for tests: a fake release server's `fetch`,
   * test keys, whether the engine may switch, the first check's delay.
   * `false` starts no checks.
   */
  update?:
    | false
    | (Partial<
        Pick<
          UpdateServiceOptions,
          | "fetch"
          | "keys"
          | "canSwitch"
          | "platform"
          | "firstCheckMs"
          | "binDir"
          | "stateFile"
          | "runVersion"
        >
      > & {
        /** The switch's and the probation's timings. */
        switching?: Pick<SwitcherOptions, "quietPollMs" | "handoverMs">;
        /** Milliseconds before parts of the engine that didn't start are tried again. */
        partRetryMs?: number;
        probation?: ProbationTimes;
      });
}

export interface Engine {
  store: Store;
  server: EngineServer;
  nodes: NodesService;
  /** Starts runs for ready tickets (§7.1, §7.6). */
  dispatcher: Dispatcher;
  /** Creates tickets from recurring schedules (§10). */
  scheduler: Scheduler;
  /** Follows runs' agents and reconciles runs (§7.8). */
  tracker: RunTracker;
  chats: ChatService;
  /** Moves pull requests along with their tickets, and follows the forge (§8.5). */
  pullRequests: PullRequestFollower;
  /** The issue sync (§14). */
  sync: SyncService;
  /** The update check (§4.6); absent when the options turned it off. */
  updater?: UpdateService | undefined;
  /**
   * Settles once a new engine's probation after a switch is over (§4.6);
   * at once for any other start.
   */
  probation: Promise<void>;
  stop(): Promise<void>;
}

/**
 * Starts the engine: config, data folder, start-up housekeeping (removed
 * states, inbox), human token, node checks, API server, dispatcher.
 */
export async function startEngine(options: EngineOptions = {}): Promise<Engine> {
  const startedAt = performance.now();
  const home = options.home ?? homedir();
  const now = options.now ?? (() => new Date());
  const version = options.version ?? ENGINE_VERSION;
  const configDir = options.configDir ?? defaultConfigDir(home);
  const global = await loadGlobalConfig(configDir);
  const topology = Topology.fromConfig(global);
  const dataDir = expandHome(global.data_dir ?? CONFIG_DEFAULTS.data_dir, home);
  const globalWorkflowPath = join(configDir, "workflow.toml");
  const store = await Store.open({
    ...options.store,
    dataDir,
    global,
    globalWorkflow: await readOptional(globalWorkflowPath),
    globalWorkflowPath,
    now,
    // Moves after a hand edit of a workflow raise notices; drop the ones that
    // no longer hold (§11), as after a workflow PUT.
    onRemapped: async (opened, at) => {
      await pruneStoredInbox(opened, at);
    },
  });
  let nodes: NodesService | undefined;
  let settings: GlobalSettings | undefined;
  let updater: UpdateService | undefined;
  let switcher: Switcher | undefined;
  // The installed binary, the one kept and the start script (§4.5, §4.6).
  const binDir =
    (options.update ? options.update.binDir : undefined) ?? join(home, ".local", "bin");
  const gate = new WriteGate();
  const ending = new AbortController();
  const scheduler = new Scheduler({ store, now });
  try {
    // The update check (§4.6): `[update]` as config.toml has it now.
    if (options.update !== false) {
      updater = await UpdateService.open({
        version,
        config: () => store.global?.update,
        canSwitch:
          options.update?.canSwitch ??
          switchAbility({ version, env: process.env, execPath: process.execPath, binDir }),
        binDir,
        stateFile: options.update?.stateFile ?? defaultUpdateStateFile(home),
        keys: options.update?.keys ?? PINNED_KEYS,
        // Update items have no project; open views reload the inbox (§13.1).
        onItemsChanged: () => store.changes.record({ kind: "inbox" }),
        now,
        switchTo: async (ready, context) => {
          if (!switcher) throw new Error("the engine is still starting");
          await switcher.switchTo(ready, context);
        },
        waitingFor: (ready) =>
          waitingClients(ready, ready.version, {
            nodes: nodes?.latest(),
            contractsOf: (node) => nodes?.contractsOf(node),
            // Runs of a removed project are no longer followed (§7.8).
            runs: store.runs().filter((run) => store.project(run.project) !== undefined),
          }),
        ...(options.onWarning ? { log: options.onWarning } : {}),
        ...(options.update?.fetch ? { fetch: options.update.fetch } : {}),
        ...(options.update?.platform ? { platform: options.update.platform } : {}),
        ...(options.update?.firstCheckMs !== undefined
          ? { firstCheckMs: options.update.firstCheckMs }
          : {}),
        ...(options.update?.runVersion ? { runVersion: options.update.runVersion } : {}),
      });
    }
    const onProbation = updater?.probation() !== undefined;
    // A new engine that migrated the data folder changes nothing in it until
    // it is healthy, so going back has nothing to carry over (§4.6).
    const held = onProbation && store.migration.before !== undefined;
    if (held) gate.close();
    // Workflows changed while the engine was stopped (§6.4), then notices
    // that no longer hold, the moves' included (§11).
    const housekeeping = async () => {
      const at = now();
      await store.remapRemovedStates(at);
      await pruneStoredInbox(store, at);
    };
    if (!held) await housekeeping();
    const tokenFile = join(configDir, "token");
    const humanToken = await HumanAuth.open({
      token: await loadOrCreateHumanToken(tokenFile),
      tokenFile,
      sessionsFile: join(configDir, SESSIONS_FILE),
      now,
    });
    const runtime = options.runtime?.(topology) ?? new HcRuntime(topology);
    nodes = new NodesService(topology, runtime, {
      now,
      omac: (spec) => omacCanRunOn(store, spec),
      // A login that stopped a run is looked at again at every check (§7.8).
      lookAgain: (node, last) => signedOutRuns(store, topology, node, { node, ...last }).length > 0,
      // Account env folders missing on a worker are warnings (§7.11).
      accountPaths: () => accountEnvPaths(store.global),
      agentCheck: {
        worktreeRoot: global.worktree_root ?? CONFIG_DEFAULTS.worktree_root,
        agents: agentCommands(global),
      },
      // A check after a node's change, or one asked for, is named on the feed (§13.1).
      onChecking: () => store.changes.record({ kind: "nodes" }),
      // An update that waits for the workers' clients looks again (§4.6).
      onChecked: () => void updater?.reconsider(),
    });
    // config.toml, read and written through the API and watched (§12.5).
    settings = await GlobalSettings.open({
      configDir,
      store,
      topology,
      nodes,
      running: global,
      // A changed `[update] interval` moves the next check at once (§12.5).
      onApplied: () => updater?.configChanged(),
      holdCopy: held,
      watch: options.store?.watch ?? true,
      ...(options.store?.watchDebounce !== undefined
        ? { watchDebounce: options.store.watchDebounce }
        : {}),
    });
    // The board's GitHub App (§8.6): `[github]` as config.toml has it now.
    const github = new GitHubAppService({
      config: () => store.global?.github,
      home,
      now,
      ...options.github,
    });
    await github.state();
    // The issue sync (§14): links a project to a repository's issues.
    const sync = new SyncService({
      store,
      github,
      now,
      moves: { runtime, nodes },
      onWarning: options.onWarning ?? ((message) => console.warn(`warning: ${message}`)),
      ...options.sync,
    });
    let url: URL | undefined;
    const dispatcher = new Dispatcher({
      github,
      store,
      runtime,
      nodes,
      configDir,
      engineUrl: (node) =>
        agentEngineUrl(topology, node, {
          // A changed public_url applies to runs that start after it (§12.5).
          publicUrl: store.global?.public_url,
          listenUrl: (url as URL).origin,
        }),
      now,
      onChatRun: (run, delivered) => chats.started(run, delivered),
      ...(options.dispatchInterval !== undefined ? { intervalMs: options.dispatchInterval } : {}),
    });
    const chats = new ChatService({ store, runtime, starter: dispatcher, now });
    const pullRequests = new PullRequestFollower({
      store,
      runtime,
      github,
      now,
      ...(options.pullRequestInterval !== undefined
        ? { intervalMs: options.pullRequestInterval }
        : {}),
    });
    const limits = nodes;
    const tracker = new RunTracker({
      store,
      runtime,
      topology,
      now,
      // A usage limit ends the run for its hand-off, which the dispatcher starts at once (§7.11).
      limitCheck: async (run, terminal, seen) =>
        (await checkLimit(
          {
            store,
            runtime,
            now,
            utcOffset: (node) => limits.utcOffset(node),
            onLimit: () => dispatcher.poke(),
            onError: (error) => console.error(`usage limit check of run ${run.id}:`, error),
          },
          run,
          terminal,
          seen,
        )) !== undefined,
      signInCheck: (run, terminal) =>
        checkSignIn(
          {
            store,
            runtime,
            now,
            onError: (error) => console.error(`sign-in check of run ${run.id}:`, error),
          },
          run,
          terminal,
        ),
      onChat: (run, observation) => chats.observe(run, observation),
      ...(options.tracker ?? {}),
    });
    const warn = options.onWarning ?? ((message: string) => console.warn(message));
    const parts = new EngineParts(
      [
        // Runs left from before are reconciled before new ones start (§7.8).
        {
          name: "run tracker",
          first: true,
          start: () => tracker.start(),
          stop: () => tracker.stop(),
        },
        // Messages wait for agents the tracker knows of, and for no new run (§9.3).
        { name: "project chats", start: () => chats.start(), stop: () => chats.stop() },
        { name: "dispatcher", start: () => dispatcher.start(), stop: () => dispatcher.stop() },
        {
          name: "pull request follower",
          start: () => pullRequests.start(),
          stop: () => pullRequests.stop(),
        },
        // The first check makes the runs missed while the engine was stopped (§10).
        { name: "scheduler", start: () => scheduler.start(), stop: () => scheduler.stop() },
        // Links cut short by a stop go on (§14.6).
        { name: "issue sync", start: () => sync.start(), stop: () => sync.stop() },
      ],
      {
        log: warn,
        ...(options.update && options.update.partRetryMs !== undefined
          ? { retryMs: options.update.partRetryMs }
          : {}),
      },
    );
    const server = startServer({
      store,
      scheduler,
      humanToken,
      nodes,
      settings,
      runtime,
      now,
      dispatcher,
      tracker,
      chats,
      github,
      pullRequests,
      sync,
      updater,
      parts,
      gate,
      ...(options.version !== undefined
        ? { contract: { ...ENGINE_CONTRACT, version: options.version } }
        : {}),
      web: WEB_BUNDLE,
      ...serveSettings(global, home, options.bind),
      ...(options.onWarning ? { onWarning: options.onWarning } : {}),
    });
    url = server.url;
    // Only once the server is up: a refused bind starts no checks.
    nodes.start(options.nodeCheckInterval);
    // Projects that run unsandboxed while sets are configured (§7.12).
    for (const warning of store.permissionWarnings()) warn(`warning: ${warning.message}`);
    const started = nodes;
    const watched = settings;
    const work: EngineWork = {
      busy: () => {
        if (store.runs().some((run) => run.state === "starting")) return "a run is starting";
        if (store.awaitsBridge(now())) return "a run's board-bridge is starting";
        if (dispatcher.busy) return "the dispatcher is at work";
        if (pullRequests.busy) return "pull requests are being followed";
        return undefined;
      },
      hold: () => parts.hold(),
      release: () => parts.resume(),
    };
    if (updater) {
      const service = updater;
      switcher = new Switcher({
        version,
        binDir,
        home,
        store,
        runtime,
        gate,
        work,
        updater: () => service,
        now,
        log: warn,
        ...(options.update ? options.update.switching : {}),
      });
      // A run that held an update back may have ended (§4.6).
      store.changes.subscribe(() => void service.reconsider());
    }
    if (!held) {
      try {
        await parts.start();
      } catch (error) {
        await parts.stop().catch(() => {});
        await server.stop();
        throw error;
      }
    }
    // Once the switch is recorded as done nothing goes back any more, so from
    // there on nothing may fail for good: changes are taken first, then the
    // work starts, each part tried until it does. The first check comes a
    // minute after the engine listens, then every interval (§4.6); after a
    // switch, once this engine is healthy.
    const onHealthy = async () => {
      gate.open();
      updater?.start();
      if (held) await parts.resume();
    };
    const times = options.update ? options.update.probation : undefined;
    const probationOver =
      updater && onProbation
        ? endProbation(
            updater,
            {
              startedAt,
              check: async () => {
                await askSelf(server.url, humanToken.current);
                await runtime.machines();
              },
              signal: ending.signal,
              ...times,
              // What can fail on migrated data comes before the record, while
              // the start script still goes back.
              prepare: async () => {
                if (!held) return;
                await housekeeping();
                await watched.writeCopy();
              },
            },
            warn,
          )
        : Promise.resolve(false);
    const probationDone = probationOver.then((healthy) =>
      healthy && !ending.signal.aborted ? onHealthy() : undefined,
    );
    // Not healthy: the start script goes back; should it be gone, this does.
    if (onProbation) {
      void probationOver.then(async (healthy) => {
        if (healthy) return;
        await goBack({
          runtime,
          script: join(binDir, START_SCRIPT_NAME),
          home,
          at: startedAt + (times?.goBackMs ?? GO_BACK_AFTER_MS),
          signal: ending.signal,
          log: warn,
        });
      });
    }
    if (!onProbation) updater?.start();
    return {
      store,
      server,
      nodes: started,
      dispatcher,
      scheduler,
      tracker,
      chats,
      pullRequests,
      updater,
      sync,
      probation: probationDone,
      stop: async () => {
        ending.abort();
        await probationDone;
        await switcher?.stop();
        await updater?.stop();
        await parts.stop();
        // What the run tracker wrote after the sync had stopped (§14.4).
        await sync.records.settled();
        started.stop();
        await watched.close();
        await server.stop();
        await store.close();
      },
    };
  } catch (error) {
    ending.abort();
    await updater?.stop();
    nodes?.stop();
    await settings?.close();
    await scheduler.stop();
    await store.close();
    throw error;
  }
}

/**
 * A new engine's probation (§4.6): resolves with whether it is healthy,
 * recorded in `update.json` for the start script. One that isn't in time
 * says why and runs on, reading only if it migrated: the script goes back
 * to the previous engine.
 */
async function endProbation(
  updater: UpdateService,
  options: Parameters<typeof probation>[0] & {
    /** The last of the probation; may run more than once. */
    prepare: () => Promise<void>;
  },
  log: (message: string) => void,
): Promise<boolean> {
  const problem = await probation(options).catch(String);
  if (options.signal.aborted) return false;
  if (problem !== undefined) {
    log(`board-engine: not healthy in time after the update: ${problem}`);
    return false;
  }
  // Without the record the script goes back, so it is worth trying again, but
  // only while the script surely still waits for it.
  const until =
    options.startedAt +
    (options.withinMs ?? HEALTHY_WITHIN_MS) +
    (options.forMs ?? HEALTHY_FOR_MS) +
    (options.recordMs ?? RECORD_WITHIN_MS);
  for (;;) {
    try {
      await options.prepare();
      if (options.signal.aborted) return false;
      if (performance.now() > until) throw new Error("it took too long");
      await updater.healthy();
      return true;
    } catch (error) {
      if (options.signal.aborted) return false;
      log(`board-engine: can't finish the update: ${String(error)}`);
      if (performance.now() + (options.pollMs ?? 1_000) > until) return false;
      await wait(options.pollMs ?? 1_000, options.signal).catch(() => {});
    }
  }
}

/**
 * The way back of an engine that isn't healthy and that nothing has ended by
 * `at`: the script that should is gone (it crashed, or was ended by hand).
 * Starts the start script as a plain start, which finds the unfinished
 * switch, ends this engine and goes back; again every minute until it does.
 */
async function goBack(options: {
  runtime: NodeRuntime;
  script: string;
  home: string;
  /** When, as `performance.now()` has it. */
  at: number;
  signal: AbortSignal;
  log: (message: string) => void;
}): Promise<void> {
  const { signal, log } = options;
  let ms = Math.max(0, options.at - performance.now());
  while (!signal.aborted) {
    await wait(ms, signal).catch(() => {});
    if (signal.aborted) return;
    log("board-engine: the update wasn't finished or undone in time; going back now");
    await options.runtime
      .start("self", ["sh", options.script], {
        name: GO_BACK_TERMINAL_NAME,
        labels: { [UPDATE_LABEL]: "1" },
        cwd: options.home,
      })
      .catch((error: unknown) => log(`board-engine: can't go back: ${String(error)}`));
    ms = 60_000;
  }
}

/** Where and how the engine serves the API, from the global config (§12.1, §13.1). */
export interface ServeSettings {
  bind: string;
  allowPublicBind: boolean;
  /** `tls_cert` and `tls_key` with `~` expanded; only one of them set is kept, so it is refused. */
  tls?: { cert: string; key: string };
  /** `web_url`: the web board's outside address (§13.2). */
  webUrl?: string;
}

export function serveSettings(global: GlobalConfig, home: string, bind?: string): ServeSettings {
  const cert = global.tls_cert ? expandHome(global.tls_cert, home) : "";
  const key = global.tls_key ? expandHome(global.tls_key, home) : "";
  return {
    bind: bind ?? global.bind ?? CONFIG_DEFAULTS.bind,
    allowPublicBind: global.allow_public_bind ?? false,
    ...(cert !== "" || key !== "" ? { tls: { cert, key } } : {}),
    ...(global.web_url !== undefined ? { webUrl: global.web_url } : {}),
  };
}

/**
 * Checks the settings as the server will (§13.1), without listening: throws
 * a `BindError` or `TlsError` for what the engine would refuse at start-up.
 * Returns the address and whether it serves HTTPS.
 */
export function checkServeSettings(settings: ServeSettings): ResolvedBind & { https: boolean } {
  const https = loadTls(settings.tls) !== undefined;
  const address = resolveBind(settings.bind, {
    allowPublicBind: settings.allowPublicBind,
    tls: https,
  });
  return { ...address, https };
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * Runs `board-engine` with its arguments; resolves with the exit code once
 * stopped. `options` are for tests (a fake runtime, a temporary home).
 */
export async function main(argv: readonly string[], options: EngineOptions = {}): Promise<number> {
  const [first, ...rest] = argv;
  const version = options.version ?? ENGINE_VERSION;
  if (first === "--version" || first === "-v") {
    console.log(engineVersionLine(version, ENGINE_CONTRACT, DATA_FORMAT));
    return 0;
  }
  if (first === "--help" || first === "-h") {
    console.log(USAGE);
    return 0;
  }
  // The start script's (§4.6): not for people, so not in the usage.
  if (first === "--switch-back" || first === "--keep-switched") {
    const stateFile = defaultUpdateStateFile(options.home ?? homedir());
    try {
      if (first === "--keep-switched") await keepSwitched(stateFile);
      else {
        const reason = await Bun.stdin.text();
        const dataFormat = options.store?.dataFormat?.newest;
        console.log(
          await switchBack({
            stateFile,
            version,
            id: rest[0] ?? "",
            reason,
            ran: rest[1] === "ran",
            ...(dataFormat !== undefined ? { dataFormat } : {}),
          }),
        );
      }
      return 0;
    } catch (error) {
      console.error(`board-engine: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (first !== undefined || rest.length > 0) {
    console.error(`board-engine: unknown argument ${first}\n\n${USAGE}`);
    return 2;
  }
  let engine: Engine;
  try {
    engine = await startEngine(options);
  } catch (error) {
    console.error(`board-engine: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log(`board-engine ${version} listening on ${engine.server.url.href}`);
  const signal = await new Promise<string>((resolve) => {
    process.once("SIGINT", () => resolve("SIGINT"));
    process.once("SIGTERM", () => resolve("SIGTERM"));
    // `hc kill` hangs the terminal up first (§4.5): stop as cleanly, so
    // pending changes are committed (§5.6).
    process.once("SIGHUP", () => resolve("SIGHUP"));
  });
  console.log(`board-engine: ${signal}, stopping`);
  await engine.stop();
  return 0;
}

/**
 * The commands of the global config's agent profiles that run on a worker
 * as they are (not in an omac sandbox, §7.9), for `board nodes check`
 * (§4.7); a built-in profile the config doesn't replace runs `claude`.
 */
export function agentCommands(global: GlobalConfig): string[] {
  const commands = new Set<string>();
  const profiles = global.agents ?? {};
  for (const name of BUILTIN_PROFILES) {
    if (!profiles[name]) commands.add("claude");
  }
  for (const profile of Object.values(profiles)) {
    const command = profile.argv[0];
    if (command && profile.sandbox !== "omac") commands.add(command);
  }
  return [...commands];
}

/**
 * Whether a `sandbox = "omac"` profile, of the global config or a project,
 * can run on the node (§7.9): the node is a worker with every capability the
 * profile requires (§7.3).
 */
export function omacCanRunOn(store: Pick<Store, "global" | "projects">, spec: NodeSpec): boolean {
  if (!spec.roles.includes("worker")) return false;
  const profiles = [
    ...Object.values(store.global?.agents ?? {}),
    ...store.projects().flatMap((p) => Object.values(p.agents ?? {})),
  ];
  return profiles.some(
    (profile) =>
      profile.sandbox === "omac" &&
      (profile.requires ?? []).every((c) => spec.capabilities?.includes(c) ?? false),
  );
}
