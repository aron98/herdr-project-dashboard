/**
 * `board setup` (§4.7): the guided first step on the person's machine. It
 * asks where the engine runs (here, or an always-on machine over SSH) and
 * how workers and this machine reach it (the same network, Tailscale, or SSH
 * tunnels), then installs and starts the engine and writes `client.toml`.
 *
 * - Here: creates the config with the address to listen on (asked first),
 *   lays out the data folder (`board init`) and starts the engine (`board
 *   engine start`); `client.toml` gets the address when it isn't the default.
 * - On a machine over SSH: with tunnels, first a key on this machine that
 *   may only reach the engine's port there (its restricted line in the
 *   machine's `authorized_keys`) and a service that keeps the tunnel open;
 *   then `board engine install`, which writes `client.toml`. An engine
 *   `client.toml` names there already, which answers, isn't installed again
 *   (`board engine update` updates it).
 *
 * With `--tailscale-serve`, an engine on `127.0.0.1` also gets Tailscale's
 * HTTPS proxy in front of its web board (`setup/serve.ts`), and is restarted
 * when it runs without the `web_url` that needs. For an engine that is set up
 * already, the address comes from its own config, and what works (the
 * install, this machine's tunnel, `client.toml`) isn't touched. `web_url` is
 * written only once the running engine has said that it knows the setting: an
 * older one would refuse its config, and never start again.
 *
 * Workers come next, one `board nodes add` each. Every change (keys and
 * `known_hosts` entries included) is shown first and made only with a yes
 * (`--yes` agrees to all); run again with nothing changed, it asks nothing.
 * A step that fails (a write over SSH, the engine's install) is said with
 * why and left to do; the steps that need it are left to do too, and the
 * command exits with 1 at the end.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import {
  CLIENT_CONFIG_DEFAULTS,
  CONFIG_DEFAULTS,
  type GlobalConfig,
  type RestartPending,
} from "@herdr-board/core";
import {
  DataFolder,
  ENGINE_ID_HEADER,
  parseLockHolder,
  settingsVersion,
} from "@herdr-board/engine";
import { expandHome, loadGlobalConfig, resolveBind } from "@herdr-board/engine/main";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, engineToken, loadClientConfig, tokenFile } from "../client.ts";
import { isCompiled } from "../compiled.ts";
import type { CliContext } from "../context.ts";
import { execFor, progressFor } from "../progress.ts";
import { type Asker, askerFor } from "../setup/ask.ts";
import {
  DEFAULT_PORT,
  engineForwardTarget,
  keyLimitsOf,
  parseTunnelService,
  restrictedKey,
  safeComment,
  serviceArgv,
  startTunnelScript,
  type Tunnel,
  tunnelKeyPath,
  tunnelServiceFile,
  tunnelServicePath,
} from "../setup/files.ts";
import {
  ask,
  askText,
  facts,
  type Host,
  LocalHost,
  replaceKeyScript,
  SshHost,
  writeFileScript,
} from "../setup/hosts.ts";
import { configOf, proxyTarget, servableBind, servablePort, setUpServe } from "../setup/serve.ts";
import { type ClearWay, loginWorked, replaceHandMade } from "../setup/services.ts";
import {
  checkStart,
  DEFAULT_START_POLL_MS,
  DEFAULT_START_TIMEOUT_MS,
  engineCommand,
  engineRunsHere,
  initCommand,
  restartByHand,
  restartEngineHere,
} from "./engine.ts";
import {
  BIN,
  CONFIG,
  checkNodeName,
  clientNode,
  engineInstall,
  HEALTH_TIMEOUT_MS,
  needsBin,
  START_SCRIPT,
  shQuote,
  why,
} from "./engine-install.ts";
import { spawnExec } from "./nodes.ts";

export const SETUP_GUIDE_USAGE = `Usage: board setup [--engine here|<ssh-host>] [--reach network|tailscale|tunnel]
                   [--bind <ip:port>] [--bin <path>] [--tailscale-serve] [--yes]

Sets up the engine, guided (spec §4.7). It asks where the engine runs and how
workers and this machine reach it, then installs and starts it and writes
~/.config/herdr-board/client.toml. Add workers next: board nodes add. Every
change is shown first and made only if you agree.

--engine  here (this machine), or the SSH host of an always-on machine (a
          host, user@host or a Host from ~/.ssh/config; it must log in with
          a key).
--reach   How workers and this machine reach the engine: network (a private
          network; a LAN address needs tls_cert and tls_key, spec §13.1),
          tailscale (the engine listens on the machine's Tailscale address),
          or tunnel (the engine listens on 127.0.0.1; each machine keeps an
          SSH tunnel to it).
--bind    Where the engine listens (default: from --reach).
--bin     The engine binary for the machine (see board engine install).
--tailscale-serve
          Also open the web board to your tailnet at
          https://<machine>.<tailnet>.ts.net, through tailscale serve on the
          engine's machine; the engine stays on 127.0.0.1 (--reach tunnel, the
          default with this option) and workers keep their tunnels. Needs
          HTTPS certificates turned on for the tailnet. Everyone the tailnet
          lets reach the machine can open the sign-in page; signing in still
          takes the human token. What the port serves already is left alone,
          and Tailscale Funnel (the public internet) is never used. To add
          it to an engine that is set up already, run board setup --engine
          <where> --tailscale-serve: it takes the address from the engine's
          config (127.0.0.1 with any port; another address is refused,
          localhost too, which isn't 127.0.0.1 everywhere) and
          changes nothing else that works. Here is refused when the engine
          that answers here is another machine's, through a tunnel. To turn
          it off:
          tailscale serve --https=443 off on that machine, remove web_url
          from its config.toml and restart the engine.
          With --reach tailscale instead, the engine itself listens on the
          machine's Tailscale address, for workers too, without tunnels.
--yes     Make every change without asking.`;

const COMMAND = "board setup";
const REACHES = ["network", "tailscale", "tunnel"] as const;
type Reach = (typeof REACHES)[number];
/** The engine's token file on its machine, from the home folder. */
const TOKEN = ".config/herdr-board/token";
/** The first line of a `client.toml` setup wrote for an engine here. */
export const SETUP_CLIENT_HEADER = "# Written by board setup (spec §4.7, §12.4).";

export async function setupCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {
    engine: "string",
    reach: "string",
    bind: "string",
    bin: "path",
    "tailscale-serve": "boolean",
    yes: "boolean",
  });
  positionals(args, [], SETUP_GUIDE_USAGE);
  const asker = askerFor(context, args.booleans.has("yes"));
  const { say } = asker;

  const where =
    args.strings.get("engine") ??
    (await asker.text(
      "Where does the engine run? here (this machine), or the SSH host of an always-on machine [here]:",
      "here",
    )) ??
    "here";
  const here = where === "here";
  if (!here) checkNodeName(where, "--engine");
  let serve = args.booleans.has("tailscale-serve");
  const reachAnswer =
    args.strings.get("reach") ??
    (serve ? "tunnel" : undefined) ??
    (await asker.text(
      `How do workers${here ? "" : " and this machine"} reach it? network, tailscale or tunnel [${here ? "network" : "tunnel"}]:`,
      here ? "network" : "tunnel",
    ));
  const reach = REACHES.find((r) => r === reachAnswer);
  if (!reach) throw new UsageError(`--reach is network, tailscale or tunnel, not ${reachAnswer}`);
  if (serve && reach !== "tunnel") {
    throw new UsageError(
      `--tailscale-serve needs an engine on 127.0.0.1 (--reach tunnel, or leave --reach out), not --reach ${reach}`,
    );
  }
  if (!serve && reach === "tunnel" && !args.strings.has("reach")) {
    const answer = await asker.text(
      "Open the web board to your tailnet with tailscale serve? yes or no [no]:",
      "no",
    );
    serve = /^y(es)?$/i.test(answer ?? "");
  }
  const host: Host = here
    ? new LocalHost(execFor(context, spawnExec))
    : new SshHost(where, execFor(context, spawnExec));
  const given = args.strings.get("bind");
  // Before anything is changed: what stands in the way of an engine that is
  // set up already is said here.
  const already = serve ? await setUpAlready(where, host, given, context) : undefined;
  if (already?.runs && args.strings.has("bin")) {
    throw new UsageError(
      `--bin isn't used: the engine runs on ${host.name} already (board engine update updates it)`,
    );
  }
  const bind = already?.bind ?? (await chooseBind(given, reach, host, here, asker, context));
  if (serve && servablePort(bind) === undefined) {
    throw new UsageError(
      `--tailscale-serve needs an engine on 127.0.0.1 (--reach tunnel), not on ${bind}; use --bind ${servableBind(bind)}`,
    );
  }
  say(`The engine: ${here ? "this machine" : where}, listening on ${bind} (${reach})`);

  let code = 0;
  if (here) {
    code = await setUpHere(bind, reach, serve, already?.runs ?? false, host, asker, context);
  } else if (already?.runs) {
    say(`The engine runs on ${where} already, and this machine reaches it at ${already.url}.`);
    await addServe(already.url, host, asker, context);
  } else {
    const bin = args.strings.get("bin");
    code = await setUpThere(where, host as SshHost, bind, reach, bin, asker, context);
    if (code === 0 && serve) await serveThere(where, host, asker, context);
  }
  if (code !== 0) return code;
  say(
    `\nNext, add each worker: board nodes add <name> ${reach === "tunnel" ? "--tunnel (run it on the worker, or with --ssh <worker>)" : "--ssh <worker>"}; then check everything with board doctor.`,
  );
  if (asker.todo.length > 0) {
    const failed = asker.failed > 0 ? ` (${asker.failed} of them failed)` : "";
    say(`${asker.todo.length} step(s) left to do by hand${failed} (above).`);
  }
  // A step that failed (rather than was declined) is an error, but the
  // command went on with the rest.
  return asker.failed > 0 ? 1 : 0;
}

/** An engine that is set up already, for `--tailscale-serve`. */
interface EngineThere {
  /** Where it listens, from its config. */
  bind: string;
  /** Where this machine reaches it, or will. */
  url: string;
  /** It answers this machine at `url`, and knows `web_url`. */
  runs: boolean;
}

/**
 * The engine `--tailscale-serve` is added to, from its own config; `undefined`
 * when the machine has none yet. Only looks. Throws for one that can't have
 * it: on another address than 127.0.0.1, serving HTTPS itself, too old, or on
 * another machine and set up from here but not answering (its tunnel and its
 * install are the person's to look at, not to be made again). Also when `here`
 * is really another machine, whose engine this one reaches (through a tunnel).
 */
async function setUpAlready(
  where: string,
  host: Host,
  given: string | undefined,
  context: CliContext,
): Promise<EngineThere | undefined> {
  const configName = configNameOn(host, context);
  let text: string | undefined;
  let tokenThere = "";
  if (host.local) {
    text = await readOptional(configName);
    await refuseClientOf(context);
  } else {
    // The token file first (one line, empty without it), then the config.
    const read = await readThere(
      host,
      `token=
if [ -e "$HOME/${TOKEN}" ]; then token=$(head -n 1 "$HOME/${TOKEN}") || exit 1; fi
echo "token=$token"
${READ_CONFIG}`,
    );
    const [token = "", ...rest] = read.split("\n");
    tokenThere = token.slice("token=".length).trim();
    text = configIn(rest.join("\n"));
  }
  if (text === undefined) {
    // A first engine here needs the port: something may have it already.
    const bind = given ?? CONFIG_DEFAULTS.bind;
    if (host.local && servablePort(bind) !== undefined) {
      const problem = await webUrlProblem(`http://${bind}`, host, context);
      if (problem && !problem.down) throw refusal(problem);
    }
    return undefined;
  }
  const global = configOf(text, configName, host);
  const target = proxyTarget(global, configName, host);
  if (host.local) await refuseUnstartable(context);
  const bind = global.bind ?? CONFIG_DEFAULTS.bind;
  if (given !== undefined && given !== bind) {
    throw new CliError(
      `${configName} on ${host.name} has bind = ${JSON.stringify(bind)}, not ${JSON.stringify(given)}; leave --bind out to add tailscale serve to that engine`,
    );
  }

  let url = target;
  let fromHere = false;
  if (!host.local) {
    // This machine's own way to it, whatever its tunnel is: client.toml, when
    // install wrote it for that machine or the engine there has its token.
    const client = await readOptional(join(context.configDir, "client.toml"));
    const token = (await readOptional(await tokenFile(context)))?.trim();
    const named = client !== undefined && clientNode(client) === where;
    if (!named && !(token && token === tokenThere)) return { bind, url, runs: false };
    fromHere = client !== undefined;
    url = await clientUrl(context);
  }
  const problem = await webUrlProblem(url, host, context);
  if (!problem) return { bind, url, runs: true };
  if (problem.down && !fromHere) return { bind, url: target, runs: false };
  throw refusal(problem);
}

function refusal(problem: WebUrlProblem): CliError {
  return new CliError(`${problem.message}. Nothing was changed; ${problem.fix}`);
}

/**
 * Refuses an engine here that couldn't start (again), which it has to for
 * `web_url`: found out later, it would be stopped by then.
 */
async function refuseUnstartable(context: CliContext): Promise<void> {
  try {
    await checkStart(context);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw new CliError(
      `Nothing was changed: the engine here has to start again to read web_url, and it couldn't: ${error.message}`,
    );
  }
}

/**
 * Refuses `here` on a machine that is the client of an engine on another one
 * (`client.toml`, as install or move wrote it) and runs none itself: starting
 * one, or serving the port its tunnel listens on, would be the wrong machine.
 */
async function refuseClientOf(context: CliContext): Promise<void> {
  const client = await readOptional(join(context.configDir, "client.toml"));
  const node = client === undefined ? undefined : clientNode(client);
  if (node === undefined || (await engineRunsHere(context))) return;
  throw new CliError(
    `the engine runs on ${node}, not on this machine: ${join(context.configDir, "client.toml")} points at it, and no engine runs here. Nothing was changed; run board setup --engine ${node} --tailscale-serve`,
  );
}

/** How messages name the engine's config on `host`; on this machine, its path. */
function configNameOn(host: Host, context: CliContext): string {
  return host.local ? join(context.configDir, "config.toml") : `~/${CONFIG}`;
}

/** Shell lines that print the engine's config, or that there is none; {@link configIn} reads them. */
const READ_CONFIG = `if [ -e "$HOME/${CONFIG}" ]; then echo config=yes; cat "$HOME/${CONFIG}"; else echo config=no; fi
`;

function configIn(output: string): string | undefined {
  const yes = "config=yes\n";
  return output.startsWith(yes) ? output.slice(yes.length) : undefined;
}

async function readThere(host: Host, script: string): Promise<string> {
  const read = await ask(host, script, { step: `Reading the engine's config on ${host.name}` });
  if (read.code === 0) return read.stdout;
  throw new CliError(
    `can't read the engine's config on ${host.name} over SSH (${why(read)}), so nothing was changed; make this machine log in to ${host.name} with a key (for example: ssh-copy-id ${host.name}), then run board setup again`,
  );
}

/** Where `client.toml` says the engine is, else the default. */
async function clientUrl(context: CliContext): Promise<string> {
  const { url } = await loadClientConfig(context.configDir);
  return (url ?? CLIENT_CONFIG_DEFAULTS.url).replace(/\/+$/, "");
}

/** The address the engine listens on: `--bind`, else what `reach` implies. */
async function chooseBind(
  given: string | undefined,
  reach: Reach,
  host: Host,
  here: boolean,
  asker: Asker,
  context: CliContext,
): Promise<string> {
  if (given !== undefined) return given;
  if (reach === "tunnel") return CONFIG_DEFAULTS.bind;
  if (here) {
    // An engine that runs here may keep the config it has.
    try {
      const global = await loadGlobalConfig(context.configDir);
      if (global.bind && global.bind !== CONFIG_DEFAULTS.bind) return global.bind;
    } catch {}
  }
  if (reach === "tailscale") {
    const found = await host.run("tailscale ip -4 2>/dev/null | head -n 1\n", {
      step: `Asking ${host.name} for its Tailscale address`,
    });
    const ip = found.stdout.trim();
    if (found.code === 0 && isIP(ip) === 4) return `${ip}:${DEFAULT_PORT}`;
    const answer = await asker.text(
      `Couldn't ask Tailscale on ${host.name} for its address (tailscale ip -4). The engine's Tailscale address and port (100.x.y.z:${DEFAULT_PORT}):`,
    );
    if (!answer) throw new CliError("the engine needs an address to listen on: pass --bind");
    return answer;
  }
  const answer = await asker.text(
    `The engine's address on the private network, with a port (for example 192.168.1.10:${DEFAULT_PORT}; a LAN address needs tls_cert and tls_key in the config):`,
  );
  if (!answer) throw new CliError("the engine needs an address to listen on: pass --bind");
  return answer;
}

/**
 * The engine on this machine: config, data folder, start (unless it `runs`),
 * `client.toml`, then `tailscale serve`.
 */
async function setUpHere(
  bind: string,
  reach: Reach,
  serve: boolean,
  runs: boolean,
  host: Host,
  asker: Asker,
  context: CliContext,
): Promise<number> {
  const { say } = asker;
  const configPath = join(context.configDir, "config.toml");
  const existing = await readOptional(configPath);
  if (existing === undefined) {
    try {
      resolveBind(bind, { tls: false });
    } catch (error) {
      throw new CliError(
        `${(error as Error).message}\nWrite ${configPath} with bind = ${JSON.stringify(bind)}, tls_cert and tls_key first (spec §12.1, §13.1), then run board setup again.`,
      );
    }
    const text =
      "# The board's global config (spec §12.1), written by board setup.\n" +
      "# Every other setting has its default.\n" +
      `data_dir = ${JSON.stringify(CONFIG_DEFAULTS.data_dir)}\n` +
      `bind = ${JSON.stringify(bind)}\n`;
    say(`The engine's config, ${configPath}:`);
    if (!(await asker.confirm(`Create it?`, text, `create ${configPath} as shown`))) return 1;
    await mkdir(context.configDir, { recursive: true });
    await writeFile(configPath, text, { flag: "wx" });
  } else {
    const global = await loadGlobalConfig(context.configDir);
    const configured = global.bind ?? CONFIG_DEFAULTS.bind;
    if (configured !== bind) {
      throw new CliError(
        `${configPath} has bind = ${JSON.stringify(configured)}; set it to ${JSON.stringify(bind)} there, or run board setup --bind ${configured}`,
      );
    }
    say(`Kept ${configPath} (bind = ${configured}).`);
  }

  if (!runs) {
    let code = await initCommand([], { ...context, json: false, out: say });
    if (code !== 0) return code;
    code = await progressFor(context).step(
      "Starting board-engine on this machine",
      () => engineCommand(["start"], { ...context, json: false, out: say }),
      // It throws when the engine ends at start-up; a non-zero exit is a failure too.
      { usualMs: 20_000, waitingFor: "board-engine to answer", failed: (exit) => exit !== 0 },
    );
    if (code !== 0) return code;
  }

  // client.toml: only when the engine isn't at the default address. Adding
  // tailscale serve keeps one that works, however it is written.
  if (bind !== CONFIG_DEFAULTS.bind && !(serve && (await clientWorks(context)))) {
    const global = await loadGlobalConfig(context.configDir);
    const scheme = global.tls_cert ? "https" : "http";
    const url = `${scheme}://${bind}`;
    const clientPath = join(context.configDir, "client.toml");
    const text = `${SETUP_CLIENT_HEADER}\nurl = ${JSON.stringify(url)}\n`;
    const current = await readOptional(clientPath);
    if (current === text) {
      say(`Kept ${clientPath} (url = ${url}).`);
    } else if (
      await asker.confirm(
        `${current === undefined ? "Write" : "Replace"} ${clientPath} so this machine's board and the mods use ${url}?`,
        text,
        `write ${clientPath} with url = "${url}"`,
      )
    ) {
      await writeFile(clientPath, text);
      say(`Wrote ${clientPath}.`);
    }
  }
  if (reach === "tunnel") {
    say(
      "Workers reach this engine through SSH tunnels to this machine: it needs an SSH server they can log in to (board nodes add --tunnel sets up each).",
    );
  }
  // Last, once the engine runs: only then can it say whether it knows web_url.
  if (serve) await addServe(`http://${bind}`, host, asker, context);
  return 0;
}

/** `tailscale serve` in front of the engine on another machine, once this machine reaches it. */
async function serveThere(
  node: string,
  host: Host,
  asker: Asker,
  context: CliContext,
): Promise<void> {
  if (!(await installedThere(node, undefined, context))) {
    const rest = `once the engine on ${node} runs and this machine reaches it, run board setup again with --tailscale-serve`;
    asker.todo.push(rest);
    asker.say(`tailscale serve isn't set up yet: ${rest}.`);
    return;
  }
  await addServe(await clientUrl(context), host, asker, context);
}

/** Puts `tailscale serve` in front of the engine this machine reaches at `url`. */
async function addServe(url: string, host: Host, asker: Asker, context: CliContext): Promise<void> {
  const problem = await webUrlProblem(url, host, context).catch((error: unknown) => {
    // The machine's config can't be read any more, or is another one by now.
    if (!(error instanceof CliError)) throw error;
    return {
      message: error.message,
      fix: "once that is settled, run board setup again with --tailscale-serve",
    };
  });
  if (problem) {
    asker.fail(problem.fix);
    asker.say(
      `Failed: ${problem.message}, so tailscale serve isn't set up. To do it by hand:\n    ${problem.fix}`,
    );
    return;
  }
  const configName = configNameOn(host, context);
  const webUrl = await setUpServe({
    host,
    config: host.local ? shQuote(configName) : `"$HOME/${CONFIG}"`,
    configName,
    asker,
  });
  if (webUrl !== undefined) await useWebUrl(webUrl, url, host, asker, context);
}

/**
 * Asks the engine at `url` with this machine's token, if it has one; throws
 * when it can't connect. The token of an engine `here` is the one it wrote,
 * whichever engine `client.toml` names.
 */
async function askEngine(
  url: string,
  path: string,
  context: CliContext,
  here = false,
): Promise<Response> {
  const own = here ? (await readOptional(join(context.configDir, "token")))?.trim() : undefined;
  const token = own || (await engineToken(context).catch(() => undefined));
  return (context.fetch ?? fetch)(`${url}${path}`, {
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
  });
}

/** Whether the engine `client.toml` names answers with this machine's token. */
async function clientWorks(context: CliContext): Promise<boolean> {
  try {
    return (await askEngine(await clientUrl(context), "/v1/health", context)).ok;
  } catch {
    return false;
  }
}

/** Why an engine can't be given a `web_url` now. */
interface WebUrlProblem {
  message: string;
  /** What to do about it. */
  fix: string;
  /** Nothing accepts a connection there: it isn't running (or its tunnel isn't). */
  down: boolean;
}

/** What is read here of `GET /v1/settings`. */
interface EngineSettings {
  /** Of its `config.toml`'s text ({@link settingsVersion}). */
  version: string | null;
  settings: { web_url?: string };
  restart_pending: RestartPending[];
}

async function engineSettings(
  url: string,
  host: Host,
  context: CliContext,
): Promise<EngineSettings | undefined> {
  try {
    const response = await askEngine(url, "/v1/settings", context, host.local);
    return response.ok ? ((await response.json()) as EngineSettings) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The id (`Board-Engine-Id`) of the engine at `url`, from a sign-in without a
 * token; `undefined` when none answers there.
 */
async function engineIdAt(url: string, context: CliContext): Promise<string | undefined> {
  try {
    const response = await (context.fetch ?? fetch)(`${url}/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      redirect: "manual",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return response.headers.get(ENGINE_ID_HEADER) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The id the engine that took the data folder on `host` last wrote into its
 * lock file (§5.6): random at each start, so only that engine answers with it.
 */
async function engineIdOn(
  host: Host,
  global: GlobalConfig,
  context: CliContext,
): Promise<string | undefined> {
  const dataDir = global.data_dir ?? CONFIG_DEFAULTS.data_dir;
  if (host.local) {
    const { lock } = new DataFolder(expandHome(dataDir, context.home));
    return parseLockHolder((await readOptional(lock)) ?? "")?.id;
  }
  // From the home folder, where the engine starts there.
  const { lock } = new DataFolder(expandHome(dataDir, "."));
  const read = await askText(
    host,
    `cd "$HOME" && cat -- ${shQuote(lock)} 2>/dev/null || true\n`,
    "looking for the engine that runs",
  );
  return parseLockHolder(read)?.id;
}

/** Whether the engine on another machine can be restarted from here: by the script install wrote. */
async function hasStartScript(host: Host): Promise<boolean> {
  const answer = await askText(
    host,
    `if [ -r "$HOME/${START_SCRIPT}" ]; then echo yes; else echo no; fi\n`,
    "looking for the engine's start script",
  );
  return answer.trim() === "yes";
}

/**
 * Asks at `target` on another machine itself, where `tailscale serve` there
 * will look for the engine: its id, or why there is none.
 */
async function engineIdThere(
  host: Host,
  target: string,
): Promise<{ id: string } | { why: string; noCurl?: boolean }> {
  const NO_CURL = 127;
  const asked = await host.run(
    `command -v curl >/dev/null 2>&1 || exit ${NO_CURL}
curl -q -sS --noproxy '*' --max-time 10 -D - -o /dev/null -X POST -H 'Content-Type: application/json' --data '{}' ${shQuote(`${target}/v1/session`)} </dev/null
`,
    { step: `Asking the engine at ${target} on ${host.name}`, timeoutMs: 20_000, mayFail: true },
  );
  if (asked.code === NO_CURL) return { why: "it has no curl to ask with", noCurl: true };
  if (asked.code !== 0) return { why: why(asked) };
  const id = new RegExp(`^${ENGINE_ID_HEADER}:\\s*(\\S+)`, "im").exec(asked.stdout)?.[1];
  return id === undefined ? { why: "what answers there isn't an engine" } : { id };
}

/**
 * Why the engine at `url` can't be given a `web_url`; `undefined` when it is
 * the engine on `host`, answers there where `tailscale serve` will look for
 * it, and says that it knows the setting. One from before it (its schema
 * lacks it, or it has no schema at all, 404) would refuse its config at its
 * next start. What answers can be another machine's engine, through a tunnel:
 * the one on `host` has the id that is in the data folder there, and has read
 * the config there.
 */
async function webUrlProblem(
  url: string,
  host: Host,
  context: CliContext,
): Promise<WebUrlProblem | undefined> {
  const again = "then run board setup again with --tailscale-serve";
  const look = `look at it with board doctor, ${again}`;
  const engine = `the engine on ${host.name}`;
  let response: Response;
  try {
    response = await askEngine(url, "/v1/settings/schema", context, host.local);
  } catch (error) {
    if (host.local && (await engineRunsHere(context))) {
      const byHand = await restartByHand(context);
      return {
        message: `an engine runs here, but doesn't answer at ${url}, the address in ${configNameOn(host, context)} (${(error as Error).message})`,
        fix: `if it has only just started, wait until it answers; if bind changed since it started, restart it (${byHand ?? "the way it was started"}), ${again}`,
        down: false,
      };
    }
    // One that takes the connection and never answers is running. On this
    // machine, one that ends it can be a tunnel whose engine is down.
    const { name, code } = error as Error & { code?: string };
    const down = host.local ? code === "ECONNREFUSED" : name !== "TimeoutError";
    return {
      message: `${engine} doesn't answer at ${url} (${(error as Error).message})`,
      fix: `start it${host.local ? " (board engine start)" : ", or this machine's tunnel to it"}; ${look}`,
      down,
    };
  }
  const elsewhere: WebUrlProblem = {
    message: host.local
      ? `what answers at ${url} isn't an engine on this machine (none here has read ${configNameOn(host, context)} and holds its data folder); an SSH tunnel probably leads there to the engine's machine`
      : `the engine that answers at ${url} isn't the one on ${host.name}: it doesn't have the data folder and the settings of ${configNameOn(host, context)} there`,
    fix: host.local
      ? "name that machine: board setup --engine <its SSH host> --tailscale-serve"
      : `see where this machine's tunnel leads (board doctor), ${again}`,
    down: false,
  };
  if (host.local && !(await engineRunsHere(context))) return elsewhere;
  let known: boolean | undefined;
  if (response.status === 404) known = false;
  else if (response.ok) {
    const schema = (await response.json().catch(() => undefined)) as
      | { settings?: { setting: string }[] }
      | undefined;
    if (Array.isArray(schema?.settings)) {
      known = schema.settings.some((s) => s.setting === "web_url");
    }
  }
  if (known === true) {
    const has = await engineSettings(url, host, context);
    const configName = configNameOn(host, context);
    const text = host.local
      ? await readOptional(configName)
      : configIn(await readThere(host, READ_CONFIG));
    if (has?.version !== settingsVersion(text)) return elsewhere;
    // An engine can run without a config: then it has every default.
    const global = text === undefined ? {} : configOf(text, configName, host);
    const target = proxyTarget(global, configName, host);
    const id = await engineIdAt(url, context);
    if (id === undefined || id !== (await engineIdOn(host, global, context))) return elsewhere;
    // Here, `url` is the target.
    if (host.local) return undefined;
    const restartable = await hasStartScript(host);
    const inUse =
      has?.settings.web_url !== undefined &&
      !has.restart_pending.some((p) => p.setting === "web_url");
    if (!restartable && !inUse) {
      return {
        message: `${engine} has to start again to read web_url, and this machine can't restart it: ~/${START_SCRIPT}, which board engine install writes, isn't there`,
        fix: `run this on ${host.name} itself: board setup --engine here --tailscale-serve`,
        down: false,
      };
    }
    const there = await engineIdThere(host, target);
    if ("id" in there && there.id === id) return undefined;
    const reason = "id" in there ? "another engine answers there" : there.why;
    if ("noCurl" in there) {
      return {
        message: `can't check on ${host.name} that the engine answers at ${target}, where tailscale serve looks for it: ${reason}`,
        fix: `install curl on ${host.name}, ${again}`,
        down: false,
      };
    }
    return {
      message: `${engine} doesn't answer at ${target} there, where tailscale serve looks for it (${reason})`,
      fix: `if bind changed in ${configName} there since the engine started, restart it (${restartable ? `ssh ${host.name} ${START_SCRIPT}` : "the way it was started"}), ${again}`,
      down: false,
    };
  }
  if (known === false) {
    return {
      message: `${engine} is too old for tailscale serve: it is from before web_url, and wouldn't start with it in its config`,
      fix: `update the engine on ${host.name} (board engine update), ${again}`,
      down: false,
    };
  }
  return {
    message: `${engine} didn't say at ${url} whether it knows web_url (it answered ${response.status})`,
    fix: look,
    down: false,
  };
}

/** What the engine at `url` makes of `webUrl`; `undefined` when it doesn't say. */
async function webUrlUse(
  url: string,
  webUrl: string,
  host: Host,
  context: CliContext,
): Promise<"used" | "pending" | "missing" | undefined> {
  const has = await engineSettings(url, host, context);
  if (!has) return undefined;
  const { web_url } = has.settings;
  if (web_url === undefined || new URL(web_url).origin !== webUrl) return "missing";
  return has.restart_pending.some((p) => p.setting === "web_url") ? "pending" : "used";
}

/**
 * Offers to restart an engine that runs without the `web_url` its config has,
 * and says where the board is only once the engine uses it.
 */
async function useWebUrl(
  webUrl: string,
  engineAt: string,
  host: Host,
  asker: Asker,
  context: CliContext,
): Promise<void> {
  let use = await webUrlUse(engineAt, webUrl, host, context);
  if (use === "pending" || use === undefined) {
    const restart = host.local ? await restartByHand(context) : `ssh ${host.name} ${START_SCRIPT}`;
    if (restart === undefined) {
      const rest =
        "restart the engine here the way it was started, then run board setup again with --tailscale-serve";
      asker.fail(rest);
      asker.say(
        `Failed: the engine here runs without web_url = ${webUrl}, so signing in there is refused, and it isn't in a terminal board engine start made, so setup can't restart it. To do it by hand:\n    ${rest}`,
      );
      return;
    }
    const byHand = host.local ? `restart the engine here: ${restart}` : restart;
    if (
      !(await asker.confirm(
        `Restart the engine on ${host.name} to read web_url? Agent runs keep going.`,
        undefined,
        byHand,
      ))
    ) {
      return;
    }
    const restarted = await asker.attempt(
      `restarting the engine on ${host.name}`,
      byHand,
      async () => {
        if (host.local) {
          await progressFor(context).step(
            "Restarting board-engine on this machine",
            () => restartEngineHere({ ...context, json: false, out: asker.say }),
            { usualMs: 20_000, waitingFor: "board-engine to answer" },
          );
        } else {
          const out = await host.sh(`sh "$HOME/${START_SCRIPT}"\n`, "restarting the engine", {
            timeoutMs: 120_000,
          });
          asker.say(out.trim() || "Restarted the engine.");
        }
        return true;
      },
    );
    if (restarted === undefined) return;
    // The start script doesn't wait for an engine that is slow to start.
    const until = Date.now() + (context.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
    for (;;) {
      use = await webUrlUse(engineAt, webUrl, host, context);
      if (use === "used" || use === "missing" || Date.now() >= until) break;
      await Bun.sleep(context.startPollMs ?? DEFAULT_START_POLL_MS);
    }
  }
  if (use !== "used") {
    const state = {
      missing: `doesn't have web_url = ${webUrl} in its settings, though ${configNameOn(host, context)} on ${host.name} names it`,
      pending: `still runs without web_url = ${webUrl}`,
      none: "doesn't say whether it uses web_url",
    }[use ?? "none"];
    const byHand = `look at the engine with board doctor and board engine status, then run board setup again with --tailscale-serve`;
    asker.fail(byHand);
    asker.say(
      `Failed: the engine at ${engineAt} ${state}, so signing in at ${webUrl} is refused. To do it by hand:\n    ${byHand}`,
    );
    return;
  }
  asker.say(
    `The web board is at ${webUrl} for your tailnet; sign in with the human token (~/.config/herdr-board/token).`,
  );
}

/** The engine on another machine: this machine's tunnel to it, then `board engine install`. */
async function setUpThere(
  node: string,
  host: SshHost,
  bind: string,
  reach: Reach,
  bin: string | undefined,
  asker: Asker,
  context: CliContext,
): Promise<number> {
  const port = Number(bind.slice(bind.lastIndexOf(":") + 1)) || DEFAULT_PORT;
  let url: string | undefined;
  if (reach === "tunnel") {
    url = `http://127.0.0.1:${port}`;
    let engineAt: string;
    try {
      engineAt = engineForwardTarget(bind);
    } catch {
      throw new UsageError(`--bind ${bind}: a tunnel forwards to an IPv4 address and port`);
    }
    if (
      bin === undefined &&
      isCompiled(context) &&
      (await hasNoEngine(host)) &&
      !(await installedThere(node, url, context))
    ) {
      // Said before the tunnel's key and service are made, not after.
      throw new CliError(needsBin(node));
    }
    if (!(await clientTunnel(node, host, port, engineAt, asker, context))) {
      // board engine install would point client.toml at a tunnel that isn't there.
      const rest = `once the tunnel is complete, run board setup again: it installs the engine on ${node} (board engine install --on ${node} --bind ${bind} --url ${url}) and writes client.toml`;
      asker.todo.push(rest);
      asker.say(`The tunnel isn't complete, so the engine isn't installed yet; ${rest}.`);
      return 0;
    }
  }
  if (await installedThere(node, url, context)) {
    asker.say(
      `The engine runs on ${node} already, and this machine reaches it (client.toml); board engine update updates it.`,
    );
    return 0;
  }
  if (bin === undefined && isCompiled(context)) throw new CliError(needsBin(node));
  const install = [
    "--on",
    node,
    "--bind",
    bind,
    ...(url ? ["--url", url] : []),
    ...(bin ? ["--bin", expandHome(bin, context.home)] : []),
  ];
  asker.say(
    `Next: board engine install ${install.join(" ")}\n` +
      `It copies the engine to ${node} (~/.local/bin/board-engine), creates its config there if missing, adds a startup entry, starts it, copies the token here and writes client.toml.`,
  );
  if (
    !(await asker.confirm(
      `Install the engine on ${node}?`,
      undefined,
      `board engine install ${install.join(" ")}`,
    ))
  ) {
    return 0;
  }
  await asker.attempt(
    `installing the engine on ${node}`,
    `board engine install ${install.join(" ")}`,
    async () => {
      const code = await engineInstall(install, {
        ...context,
        json: false,
        out: asker.say,
        // --yes asks nothing: the node's update channel is then off (§4.6).
        ...(asker.yes ? { ask: async () => undefined } : {}),
      });
      if (code !== 0) throw new CliError(`board engine install exited with ${code}`);
    },
  );
  return 0;
}

/** Whether the node has no engine binary yet; a node that can't be asked isn't known to lack it. */
async function hasNoEngine(host: SshHost): Promise<boolean> {
  const look = await host.run(`[ -e "$HOME/${BIN}" ] || echo missing\n`, {
    step: `Looking for board-engine on ${host.name}`,
  });
  return look.code === 0 && look.stdout.trim() === "missing";
}

/**
 * This machine's tunnel to the engine's machine: a key that may only reach
 * the engine's port there, and a service that keeps the tunnel open.
 */
async function clientTunnel(
  node: string,
  host: SshHost,
  port: number,
  engineAt: string,
  asker: Asker,
  context: CliContext,
): Promise<boolean> {
  const { say } = asker;
  // Every step that is declined or fails leaves something to do by hand.
  const todoBefore = asker.todo.length;
  const local = new LocalHost(execFor(context, spawnExec));
  const os = (context.platform ?? process.platform) === "darwin" ? "Darwin" : "Linux";
  const id = "engine";
  const keyPath = tunnelKeyPath(id);
  const mine = facts(
    await local.sh(
      `echo "pub=$(cat "$HOME/${keyPath}.pub" 2>/dev/null)"
echo "ssh=$(command -v ssh || true)"
`,
      "looking for the tunnel's key",
    ),
  );
  const authorized = await host.run('cat "$HOME/.ssh/authorized_keys" 2>/dev/null || true\n', {
    step: `Reading authorized_keys on ${node}`,
  });
  if (authorized.code !== 0) {
    const rest = `make this machine log in to ${node} with a key (for example: ssh-copy-id ${node}), then run board setup again`;
    asker.fail(rest);
    say(
      `Failed: can't run commands on ${node} over SSH (${why(authorized)}), so nothing of the tunnel is set up there. To do it by hand:\n    ${rest}`,
    );
    return false;
  }
  let publicKey = mine.get("pub") ?? "";
  const ssh = mine.get("ssh") || "/usr/bin/ssh";
  if (!publicKey) {
    const keygen = `mkdir -p ~/.ssh && chmod 700 ~/.ssh\nssh-keygen -t ed25519 -N "" -C "board-tunnel client" -f ~/${keyPath}`;
    say(
      "The tunnel needs its own key on this machine, without a passphrase (its service starts it unattended):",
    );
    if (
      !(await asker.confirm(
        `Make it (~/${keyPath})?`,
        keygen,
        `${keygen.replace("\n", " && ")}; then run board setup again`,
      ))
    ) {
      say("The rest of the tunnel needs its key; run board setup again once it is made.");
      return false;
    }
    const made = await asker.attempt(
      "making the tunnel's key",
      `${keygen.replace("\n", " && ")}; then run board setup again`,
      () =>
        local.sh(
          `k="$HOME/${keyPath}"
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
[ -f "$k" ] || ssh-keygen -q -t ed25519 -N "" -C "board-tunnel client" -f "$k"
cat "$k.pub"
`,
          "making the tunnel's key",
        ),
    );
    if (made === undefined) return false;
    publicKey = made.trim();
    say(`Made ~/${keyPath}.`);
  }
  // This machine may be a worker too (board nodes add --tunnel): its key is
  // the same, and its line allows the engine and the worker's SSH server's
  // forward. A line that is exactly the restricted one for the engine (with
  // what it may listen on, and its comment) is kept; any other line of the
  // key, looser or hand-edited, is replaced by it, keeping what it may
  // listen on and its comment.
  const was = keyLimitsOf(authorized.stdout, publicKey);
  const keepsListen = (was?.listen.length ?? 0) > 0;
  const line = restrictedKey(publicKey, {
    open: [engineAt],
    listen: was?.listen ?? [],
    comment: safeComment(was?.comment ?? "", "board-tunnel client"),
  });
  const blob = publicKey.split(/\s+/)[1] as string;
  // Without the line there, the tunnel's key can't log in: the first login
  // and the service wait for it.
  let lineThere = true;
  if (authorized.stdout.split("\n").some((l) => l.trim() === line)) {
    say(
      `~/.ssh/authorized_keys on ${node} has this machine's tunnel key already${keepsListen ? ", which a worker's tunnel from here uses too" : ""}.`,
    );
  } else {
    say(
      `~/.ssh/authorized_keys on ${node} needs this line, which lets this machine's tunnel key only reach the engine at ${engineAt} there${keepsListen ? ` (and forward ${was?.listen.join(", ")}, as it does for a worker's tunnel from here)` : ""}${was ? " (it replaces the key's line there)" : ""}:`,
    );
    const byHand = `add this line to ~/.ssh/authorized_keys on ${node}: ${line}`;
    if (await asker.confirm(`Add it to ~/.ssh/authorized_keys on ${node}?`, line, byHand)) {
      const added = await asker.attempt(
        `changing ~/.ssh/authorized_keys on ${node}`,
        `${byHand}; then run board setup again`,
        () => host.sh(replaceKeyScript(line, blob), "changing authorized_keys"),
      );
      if (added !== undefined) say("Added it.");
      else lineThere = false;
    } else {
      lineThere = false;
    }
  }
  const home = (await local.sh('echo "$HOME"\n', "looking up the home folder")).trim();
  const tunnel: Tunnel = {
    id,
    host: node,
    key: `${home}/${keyPath}`,
    local: [{ listen: `127.0.0.1:${port}`, to: engineAt }],
    remote: [],
  };
  const file = tunnelServiceFile(tunnel, os, ssh, home, COMMAND);
  const path = tunnelServicePath(id, os);
  // Unchanged, or a tunnel board nodes add made here (this machine is a
  // worker too), which forwards the engine already: kept.
  const current = await readOptional(join(home, path));
  // A login with the tunnel's key along a route, the way its service
  // connects; the first one accepts the machine's host key, so the service
  // never has to ask.
  const loginTo = (to: string, proxy?: string) =>
    `"${ssh}" -i "$HOME/${keyPath}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 ${proxy ? `-o ${shQuote(`ProxyCommand=${proxy}`)} ` : ""}-- ${shQuote(to)} true`;
  // Whether the board's route works; when it doesn't, says so and leaves it to do.
  let noRoute = false;
  const routeWorks = async (to: string, proxy?: string) => {
    const tried = await local.run(`${loginTo(to, proxy)}\n`, {
      timeoutMs: 60_000,
      step: `Logging in to ${to} with the tunnel's key`,
      usualMs: 15_000,
      waitingFor: proxy ? `${to} to answer through its ProxyCommand` : `${to} to answer over SSH`,
      // The key's line runs /bin/false: a login that works ends with 1.
      mayFail: true,
    });
    if (loginWorked(tried)) return true;
    noRoute = true;
    const rest = `make ssh here reach ${to} with ~/${keyPath}, then run board setup again`;
    asker.fail(rest);
    say(
      `Failed: this machine can't log in to ${to} with the tunnel's key (${why(tried)}), so the board's tunnel service isn't written or changed, and no tunnel made by hand is replaced. To fix it:\n    ${rest}`,
    );
    return false;
  };
  // A tunnel service made by hand (autossh, say) that forwards the same port
  // would keep the board's from listening: replaced with a yes, and only
  // once the board's route is known to work, so this machine is never left
  // without either. The first write checks it before; a kept service, here.
  const clearWay = (restart?: string, check?: () => Promise<boolean>) =>
    replaceHandMade({
      host: local,
      os,
      ours: tunnel,
      command: "board setup",
      ...(restart ? { restart } : {}),
      ...(check ? { routeWorks: check } : {}),
      asker,
    });
  // The board's tunnel can't listen while a hand-made one on its port runs
  // (a failed scan or route said why itself).
  const blocked = (result: ClearWay) => {
    if (result === "in the way" && !noRoute) {
      say(
        "The board's tunnel can't listen while that one runs; run board setup again once it is replaced.",
      );
    }
  };
  if (current === file) {
    say(`Kept ~/${path}: it is this tunnel already.`);
    blocked(await clearWay(startTunnelScript(id, os), () => routeWorks(node)));
    return asker.todo.length === todoBefore;
  }
  const running = current === undefined ? undefined : parseTunnelService(current);
  if (
    current !== undefined &&
    running?.local.some((f) => f.listen === `127.0.0.1:${port}` && f.to === engineAt) &&
    running.remote.length > 0
  ) {
    say(`Kept ~/${path}: its tunnel reaches the engine at 127.0.0.1:${port} already.`);
    const check = () => routeWorks(running.host, running.proxy);
    // One an older board nodes add wrote lacks today's ssh options (it would
    // take longer to come back after sleep or an outage): rewritten with a
    // yes, the same tunnel, once its route works.
    const program = serviceArgv(current)?.[0] ?? ssh;
    const today = tunnelServiceFile(
      { id, key: `${home}/${keyPath}`, ...running },
      os,
      program,
      home,
      COMMAND,
    );
    const argv = (text: string) => JSON.stringify(serviceArgv(text) ?? []);
    if (argv(today) !== argv(current)) {
      say(
        `~/${path} has older ssh options; with today's (ConnectTimeout=20, ServerAliveInterval=15, ServerAliveCountMax=3) it comes back within about a minute after sleep or an outage:`,
      );
      if (!(await check())) return asker.todo.length === todoBefore;
      if (
        await asker.confirm(
          "Update it and restart the tunnel?",
          today,
          `write ~/${path} as shown, then: ${startTunnelScript(id, os).trim().replaceAll("\n", "; ")}`,
        )
      ) {
        const result = await clearWay();
        if (result === "clear") {
          await local.sh(
            `${writeFileScript(path, today, "644")}${startTunnelScript(id, os)}`,
            "updating the tunnel",
          );
          say(`Updated ~/${path}; the tunnel runs.`);
        } else {
          blocked(result);
        }
      } else {
        blocked(await clearWay(startTunnelScript(id, os)));
      }
      return asker.todo.length === todoBefore;
    }
    blocked(await clearWay(startTunnelScript(id, os), check));
    return asker.todo.length === todoBefore;
  }
  if (!lineThere) {
    say(
      `The first login with the tunnel's key and the tunnel's service here are left to do: they need its key's line on ${node} first; run board setup again once it is there.`,
    );
    return false;
  }
  const firstLogin = loginTo(node);
  say(
    `The tunnel's ${os === "Darwin" ? "launchd agent" : "systemd user unit"}, ~/${path}, after a login to ${node} with the tunnel's key that adds its host key to ~/.ssh/known_hosts here:`,
  );
  if (
    await asker.confirm(
      "Log in once, write it and start the tunnel?",
      `${firstLogin}\n\n${file}`,
      `${firstLogin}; write ~/${path} as shown, then: ${startTunnelScript(id, os).trim().replaceAll("\n", "; ")}`,
    )
  ) {
    // A hand-made tunnel is replaced only once the board's route is known
    // to work, so this machine is never left without either.
    if (!(await routeWorks(node))) return false;
    const result = await clearWay();
    if (result !== "clear") {
      if (result === "in the way") {
        say(
          "The board's tunnel service couldn't listen while that one runs, so it isn't written; run board setup again once it is replaced.",
        );
      }
      return false;
    }
    const started = await asker.attempt(
      "writing and starting the tunnel's service",
      `write ~/${path} as shown, then: ${startTunnelScript(id, os).trim().replaceAll("\n", "; ")}; then run board setup again`,
      () =>
        local.sh(
          `${writeFileScript(path, file, "644")}${startTunnelScript(id, os)}`,
          "starting the tunnel",
        ),
    );
    if (started === undefined) return false;
    say(`The tunnel runs: 127.0.0.1:${port} here reaches the engine on ${node}.`);
  }
  return asker.todo.length === todoBefore;
}

/**
 * Whether the engine on `node` is installed and reached already: this
 * machine's `client.toml` names it (at `url`, when given) and it answers
 * `/v1/health` with this machine's token.
 */
async function installedThere(
  node: string,
  url: string | undefined,
  context: CliContext,
): Promise<boolean> {
  const text = await readOptional(join(context.configDir, "client.toml"));
  if (text === undefined || clientNode(text) !== node) return false;
  const at = /^url\s*=\s*"([^"]+)"/m.exec(text)?.[1];
  if (!at || (url !== undefined && at !== url)) return false;
  try {
    const token = await engineToken(context);
    // An engine that doesn't answer is an answer too (not installed there), not a failed step.
    const response = await progressFor(context).step(
      `Asking the engine at ${at} whether it runs`,
      () =>
        (context.fetch ?? fetch)(`${at}/v1/health`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        }),
      { usualMs: 2_000, waitingFor: `the engine at ${at} to answer` },
    );
    return response.ok;
  } catch {
    return false;
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
