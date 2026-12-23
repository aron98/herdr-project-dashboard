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
 * when it runs without the `web_url` that needs.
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
import { CONFIG_DEFAULTS, type RestartPending } from "@herdr-board/core";
import { expandHome, loadGlobalConfig, resolveBind } from "@herdr-board/engine/main";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, engineToken, engineUrl } from "../client.ts";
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
  facts,
  type Host,
  LocalHost,
  replaceKeyScript,
  SshHost,
  writeFileScript,
} from "../setup/hosts.ts";
import { setUpServe } from "../setup/serve.ts";
import { type ClearWay, loginWorked, replaceHandMade } from "../setup/services.ts";
import { engineCommand, initCommand, restartEngineHere } from "./engine.ts";
import {
  CONFIG,
  checkNodeName,
  clientNode,
  engineInstall,
  HEALTH_TIMEOUT_MS,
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
          and Tailscale Funnel (the public internet) is never used. Run it
          again on an engine that is set up to add this. To turn it off:
          tailscale serve --https=443 off on that machine, remove web_url
          from its config.toml and restart the engine.
          With --reach tailscale instead, the engine itself listens on the
          machine's Tailscale address, for workers too, without tunnels.
--yes     Make every change without asking.`;

const COMMAND = "board setup";
const REACHES = ["network", "tailscale", "tunnel"] as const;
type Reach = (typeof REACHES)[number];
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
  const bind = await chooseBind(args.strings.get("bind"), reach, host, here, asker, context);
  if (serve && !/^(127\.0\.0\.1|localhost):/.test(bind)) {
    throw new UsageError(
      `--tailscale-serve needs an engine on 127.0.0.1 (--reach tunnel), not on ${bind}`,
    );
  }
  say(`The engine: ${here ? "this machine" : where}, listening on ${bind} (${reach})`);

  const code = here
    ? await setUpHere(bind, reach, serve, host, asker, context)
    : await setUpThere(
        where,
        host as SshHost,
        bind,
        reach,
        args.strings.get("bin"),
        asker,
        context,
      );
  if (code !== 0) return code;
  if (serve && !here) await serveThere(where, host, asker, context);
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

/** The engine on this machine: config, data folder, start, `client.toml`. */
async function setUpHere(
  bind: string,
  reach: Reach,
  serve: boolean,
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

  let code = await initCommand([], { ...context, json: false, out: say });
  if (code !== 0) return code;
  // Before the engine starts, so a new one reads web_url at once.
  const engineAt = `http://${bind}`;
  let webUrl: string | undefined;
  if (serve && (await takesWebUrl(engineAt, "this machine", asker, context))) {
    webUrl = await setUpServe({
      host,
      config: shQuote(configPath),
      configName: configPath,
      asker,
    });
  }
  code = await progressFor(context).step(
    "Starting board-engine on this machine",
    () => engineCommand(["start"], { ...context, json: false, out: say }),
    // It throws when the engine ends at start-up; a non-zero exit is a failure too.
    { usualMs: 20_000, waitingFor: "board-engine to answer", failed: (exit) => exit !== 0 },
  );
  if (code !== 0) return code;
  if (webUrl !== undefined) await useWebUrl(webUrl, engineAt, host, asker, context);

  // client.toml: only when the engine isn't at the default address.
  if (bind !== CONFIG_DEFAULTS.bind) {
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
  const engineAt = await engineUrl(context);
  if (!(await takesWebUrl(engineAt, node, asker, context))) return;
  const webUrl = await setUpServe({
    host,
    config: `"$HOME/${CONFIG}"`,
    configName: `~/${CONFIG}`,
    asker,
  });
  if (webUrl !== undefined) await useWebUrl(webUrl, engineAt, host, asker, context);
}

/** Asks the engine at `url` with this machine's token; `undefined` when it doesn't answer. */
async function askEngine<T>(
  url: string,
  path: string,
  context: CliContext,
): Promise<T | undefined> {
  try {
    const response = await (context.fetch ?? fetch)(`${url}${path}`, {
      headers: { authorization: `Bearer ${await engineToken(context)}` },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return response.ok ? ((await response.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the engine may be given a `web_url`: one from before that setting
 * would refuse its config at its next start. One that doesn't answer isn't
 * running yet.
 */
async function takesWebUrl(
  url: string,
  machine: string,
  asker: Asker,
  context: CliContext,
): Promise<boolean> {
  const schema = await askEngine<{ settings: { setting: string }[] }>(
    url,
    "/v1/settings/schema",
    context,
  );
  if (!schema || schema.settings.some((s) => s.setting === "web_url")) return true;
  const rest = `update the engine on ${machine} (board engine update), then run board setup again with --tailscale-serve`;
  asker.fail(rest);
  asker.say(
    `Failed: the engine on ${machine} is from before web_url, so tailscale serve isn't set up: ${rest}.`,
  );
  return false;
}

/** Offers to restart an engine that runs without the `web_url` its config has. */
async function useWebUrl(
  webUrl: string,
  engineAt: string,
  host: Host,
  asker: Asker,
  context: CliContext,
): Promise<void> {
  const settings = await askEngine<{ restart_pending: RestartPending[] }>(
    engineAt,
    "/v1/settings",
    context,
  );
  if (settings?.restart_pending.some((p) => p.setting === "web_url") ?? true) {
    const byHand = host.local
      ? "restart the engine here: hc kill board-engine, then board engine start"
      : `ssh ${host.name} ${START_SCRIPT}`;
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
