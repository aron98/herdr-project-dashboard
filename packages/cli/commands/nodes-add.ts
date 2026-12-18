/**
 * `board nodes add <name>` (§4.7): adds a worker in one guided command.
 *
 * 1. The control node: asks it (over SSH, or here when the engine runs here)
 *    for its herdr-core, its SSH key, its machines and its config.
 * 2. The worker (over SSH with `--ssh`, else this machine): checks and, with
 *    the person's yes, fixes what runs need: `~/.local/bin` on the
 *    non-interactive `PATH`, herdr-core (the control node's version), `board`
 *    (as `board nodes setup`), git's identity, and each agent's command,
 *    login and trust of `worktree_root` (`board nodes check`).
 * 3. With `--tunnel`, for a worker the control node can't reach (behind NAT
 *    or a VPN): a key on the worker, its restricted line in the control
 *    node's `authorized_keys` (forwarding only, to and from two addresses),
 *    the control node's key in the worker's (from loopback only), a service
 *    on the worker (systemd or launchd) that keeps the tunnel open (the
 *    worker's SSH server at `127.0.0.1:<port>` on the control node, the
 *    engine's API at `127.0.0.1:<api port>` on the worker), and each side's
 *    `known_hosts` entry for the other. The port is one no other worker's
 *    tunnel or machine uses. The service connects to the control node as
 *    the worker reaches it (asked for a worker over `--ssh`), and is written
 *    only after a login from the worker that way worked.
 * 4. The control node's side: `hc machine add`, the worker's `[nodes.<name>]`
 *    section, and a restart of the engine through its start script.
 *
 * Every change is shown first and made only with a yes (`--yes` agrees to
 * all), keys and `known_hosts` entries included; one declined is printed as
 * what to do by hand. Running it again with nothing changed changes nothing
 * and asks nothing.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DEFAULTS, type GlobalConfig, parseGlobalConfig } from "@herdr-board/core";
import { agentCommands } from "@herdr-board/engine/main";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError } from "../client.ts";
import type { CliContext } from "../context.ts";
import { type Asker, askerFor, indent } from "../setup/ask.ts";
import {
  DEFAULT_PORT,
  engineForwardTarget,
  freeTunnelPort,
  hasKey,
  hasNodeSection,
  isProxyCommand,
  type NodeSection,
  nodeAddition,
  PATH_LINE,
  parseTunnelService,
  replacementMachine,
  restrictedKey,
  sameSshTarget,
  startTunnelScript,
  tunnelKeyPath,
  tunnelLoginKey,
  tunnelPorts,
  tunnelServiceFile,
  tunnelServicePath,
  updateNodeSection,
} from "../setup/files.ts";
import {
  appendLineScript,
  facts,
  type Host,
  hostFor,
  replaceKeyScript,
  writeFileScript,
} from "../setup/hosts.ts";
import {
  CONFIG,
  checkNodeName,
  clientNode,
  type RunOptions,
  START_SCRIPT,
  shQuote,
  why,
} from "./engine-install.ts";
import { BOARD_BIN, nodesSetup, runningCompiled } from "./nodes-setup.ts";

export const ADD_USAGE = `Usage: board nodes add <name> (--ssh <target> | --tunnel) [--control <host>]
                       [--tunnel-host <host>] [--tunnel-proxy <command>]
                       [--port <port>] [--bin <path>] [--yes]

Adds a worker (spec §4.7). On the worker it checks, and with your yes fixes,
what agent runs need: ~/.local/bin on the PATH of non-interactive shells,
herdr-core, board (as board nodes setup), git's identity, and each agent's
command, login and trust of worktree_root. On the control node it adds the
worker's machine to herdr-core (hc machine add) and its [nodes.<name>]
section to the config, and restarts the engine. With --tunnel it makes the
worker keep an SSH tunnel to the control node, with a key that may only
forward (a restricted line in authorized_keys). Every change is shown first
and made only if you agree.

<name>         The node's name in the engine's config (letters, digits, _, -).
--ssh          How SSH reaches the worker, from here and from the control node
               (a host, user@host[:port] or a Host from ~/.ssh/config); without
               it, the worker is this machine.
--tunnel       The control node can't reach the worker: the worker keeps an
               SSH tunnel to it (a systemd user unit or a launchd agent).
--control      How SSH reaches the control node from here; default: the node
               client.toml names (board setup or board engine install wrote
               it); without one, the engine runs on this machine.
--tunnel-host  How SSH reaches the control node from the worker (a host or
               user@host it resolves, or a Host from its ~/.ssh/config).
               Default: on this machine, --control; on another worker, the
               one its tunnel uses already, else it asks. The worker logs in
               that way before its tunnel's service is written.
--tunnel-proxy A ProxyCommand ssh on the worker needs for --tunnel-host (AWS
               SSM's, say).
--port         The control node's loopback port for the worker's SSH server
               (default: from the name, 20000 to 29999, or the next one no
               other worker uses).
--bin          The board binary for the worker (see board nodes setup).
--yes          Make every change without asking.`;

const COMMAND = "board nodes add";
/** The tunnel's id: one tunnel per machine, to the engine's machine. */
const TUNNEL_ID = "engine";

interface ControlFacts {
  home: string;
  user: string;
  hcVersion: string;
  /** Its SSH public key (`~/.ssh/id_*.pub`), for the worker's `authorized_keys`. */
  publicKey: string;
  /** herdr-core's machines there; `via`: reached through a command rather than ssh. */
  machines: { name: string; target: string; via: boolean }[];
  configText: string;
  global: GlobalConfig;
}

interface WorkerFacts {
  home: string;
  user: string;
  os: string;
  /** The shell's startup file a non-interactive SSH shell reads (`.bashrc`, `.zshenv`), or "". */
  rc: string;
  hcOnPath: boolean;
  hc: string;
  hcVersion: string;
  boardOnPath: boolean;
  localBin: { hc: boolean; board: boolean };
  ssh: string;
  gitName: string;
  gitEmail: string;
  linger: string;
}

export async function nodesAdd(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {
    ssh: "string",
    tunnel: "boolean",
    control: "string",
    "tunnel-host": "string",
    "tunnel-proxy": "string",
    port: "string",
    bin: "path",
    yes: "boolean",
  });
  const [name] = positionals(args, ["<name>"], ADD_USAGE) as [string];
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name) || name === "self") {
    throw new UsageError(
      `${JSON.stringify(name)} can't be a worker's name: use letters, digits, _ and - (and not self)`,
    );
  }
  const sshTarget = args.strings.get("ssh");
  const tunnel = args.booleans.has("tunnel");
  if (sshTarget === undefined && !tunnel) {
    throw new UsageError(`nodes add needs --ssh <target> or --tunnel\n\n${ADD_USAGE}`);
  }
  if (sshTarget !== undefined) checkNodeName(sshTarget, "--ssh");
  const controlTarget = args.strings.get("control") ?? (await clientToml(context));
  if (controlTarget !== undefined) checkNodeName(controlTarget, "--control");
  const tunnelHost = args.strings.get("tunnel-host") ?? controlTarget;
  if (tunnel && tunnelHost === undefined) {
    throw new UsageError(
      "--tunnel needs the control node's SSH host: --tunnel-host <host> (or --control)",
    );
  }
  if (tunnelHost !== undefined) checkNodeName(tunnelHost, "--tunnel-host");
  const tunnelProxy = args.strings.get("tunnel-proxy");
  if (tunnelProxy !== undefined && !isProxyCommand(tunnelProxy)) {
    throw new UsageError("--tunnel-proxy is one line: the ProxyCommand ssh on the worker needs");
  }
  const givenRoute: { host: string; proxy?: string } | undefined =
    tunnelHost !== undefined && (args.strings.has("tunnel-host") || tunnelProxy !== undefined)
      ? { host: tunnelHost, ...(tunnelProxy ? { proxy: tunnelProxy } : {}) }
      : undefined;
  const givenPort = args.strings.has("port") ? Number(args.strings.get("port")) : undefined;
  if (
    givenPort !== undefined &&
    (!Number.isInteger(givenPort) || givenPort < 1024 || givenPort > 65535)
  ) {
    throw new UsageError(`--port must be a port from 1024 to 65535`);
  }

  const asker = askerFor(context, args.booleans.has("yes"));
  const { say } = asker;
  const control = hostFor(controlTarget, context);
  const worker = hostFor(sshTarget, context);
  if (control.local && worker.local) {
    throw new CliError(
      "the engine runs on this machine, which is the control node already; name the worker with --ssh <target>",
    );
  }

  // 1. The control node.
  const c = await probeControl(control);
  const bind = c.global.bind ?? CONFIG_DEFAULTS.bind;
  const apiPort = bindPort(bind);
  say(`Control node: ${control.name} (herdr-core ${c.hcVersion || "?"})`);
  const engineAt = tunnel ? tunnelEngineTarget(bind, c.global, control) : "";

  // 2. The worker.
  let w = await probeWorker(worker);
  say(`Worker ${name}: ${worker.name}, ${w.os}, user ${w.user}`);
  if (!w.hc) {
    throw new CliError(
      `herdr-core isn't installed on ${worker.name} (no hc); install it there first (the same version as the control node's: ${c.hcVersion || "see hc --version there"})`,
    );
  }
  if (c.hcVersion && w.hcVersion && c.hcVersion !== w.hcVersion) {
    say(
      `Warning: herdr-core on ${worker.name} is ${w.hcVersion}, on the control node ${c.hcVersion}; install the same version on both`,
    );
  }
  await fixPath(worker, w, asker);
  await installBoard(name, worker, sshTarget, args.strings.get("bin"), w, context, asker);
  w = await probeWorker(worker);
  await fixGitIdentity(name, worker, w, asker);
  await checkAgents(worker, c.global, asker);

  // 3. The tunnel.
  let machineTarget = sshTarget as string;
  let engineUrl: string | undefined;
  let port: number | undefined;
  let complete = true;
  // Whether herdr-core can reach the worker at its new target, as far as
  // this run knows: through a tunnel, only after a login through it worked.
  let reachable = true;
  if (tunnel) {
    let loggedIn: boolean;
    ({ port, complete, loggedIn } = await setUpTunnel({
      name,
      worker,
      w,
      control,
      c,
      tunnelHost: tunnelHost as string,
      givenRoute,
      givenPort,
      apiPort,
      engineAt,
      asker,
    }));
    reachable = loggedIn;
    machineTarget = `${w.user}@127.0.0.1:${port}`;
    engineUrl = `http://127.0.0.1:${apiPort}`;
  } else {
    // An engine_url set by hand (a Tailscale address, say) is kept; one on
    // loopback is a tunnel's, which this worker no longer has.
    const was = c.global.nodes?.[name]?.engine_url;
    if (was !== undefined && !isLoopbackUrl(was)) engineUrl = was;
  }

  // 4. The control node's side: only through a tunnel that is all there,
  // or herdr-core and the engine would get a worker they can't reach.
  if (complete) {
    const changed = await addToControl(
      name,
      machineTarget,
      engineUrl,
      reachable,
      control,
      c,
      asker,
    );
    if (changed) await restartEngine(control, asker);
  } else {
    const rest = `once the tunnel is complete, run board nodes add again: it adds ${name} to the control node's herdr-core (hc machine add --name ${name} ${machineTarget}), adds [nodes.${name}] to ~/${CONFIG} there and restarts the engine`;
    asker.todo.push(rest);
    say(`The tunnel isn't complete, so ${name} isn't added to the control node yet; ${rest}.`);
  }

  if (asker.todo.length > 0) {
    say(`\n${asker.todo.length} step(s) left to do by hand (above); then run board doctor.`);
  } else {
    say(`\nDone. Check it with: board doctor`);
  }
  if (context.json) {
    context.out(
      JSON.stringify({
        node: name,
        machine: machineTarget,
        tunnel,
        port: port ?? null,
        todo: asker.todo,
      }),
    );
  }
  return 0;
}

async function clientToml(context: CliContext): Promise<string | undefined> {
  try {
    return clientNode(await readFile(join(context.configDir, "client.toml"), "utf8"));
  } catch {
    return undefined;
  }
}

const CONFIG_MARK = "----board-config----";

async function probeControl(control: Host): Promise<ControlFacts> {
  const result = await control.run(
    `PATH="$HOME/.local/bin:$PATH"
echo "home=$HOME"
echo "user=$(id -un)"
echo "hc_version=$(hc --version 2>/dev/null | head -n 1)"
for k in id_ed25519 id_ecdsa id_rsa; do
  if [ -f "$HOME/.ssh/$k.pub" ]; then echo "pubkey=$(cat "$HOME/.ssh/$k.pub")"; break; fi
done
echo "machines=$(hc machine ls --json 2>/dev/null | tr -d '\\n')"
echo ${CONFIG_MARK}
cat "$HOME/${CONFIG}" 2>/dev/null || true
`,
    { step: `Looking at the control node ${control.name}` },
  );
  if (result.code !== 0) {
    throw new CliError(`can't run commands on the control node (${control.name}): ${why(result)}`);
  }
  const at = result.stdout.indexOf(`${CONFIG_MARK}\n`);
  const head = facts(at === -1 ? result.stdout : result.stdout.slice(0, at));
  const configText = at === -1 ? "" : result.stdout.slice(at + CONFIG_MARK.length + 1);
  const parsed = parseGlobalConfig(configText);
  if (!parsed.ok) {
    throw new CliError(
      `the engine's config on ${control.name} (~/${CONFIG}) isn't valid: ${parsed.issues.map((i) => i.message).join("; ")}`,
    );
  }
  let machines: ControlFacts["machines"] = [];
  try {
    const list = JSON.parse(head.get("machines") || "{}") as {
      machines?: { name?: string; target?: string; via?: boolean }[];
    };
    machines = (list.machines ?? [])
      .map((m) => ({ name: m.name ?? "", target: m.target ?? "", via: m.via === true }))
      .filter((m) => m.name);
  } catch {}
  return {
    home: head.get("home") ?? "",
    user: head.get("user") ?? "",
    hcVersion: head.get("hc_version") ?? "",
    publicKey: head.get("pubkey") ?? "",
    machines,
    configText,
    global: parsed.value,
  };
}

/**
 * What the worker has, as a non-interactive SSH shell there sees it: over
 * SSH that is the shell the script runs in; on this machine it is mimicked
 * with a clean environment that reads the same startup file sshd's shell
 * would (`.bashrc` for bash, `.zshenv` for zsh).
 */
async function probeWorker(worker: Host): Promise<WorkerFacts> {
  const nonInteractive = worker.local
    ? `case "$(basename "\${SHELL:-sh}")" in
  bash) s=bash rc='[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc" >/dev/null 2>&1' ;;
  zsh) s=zsh rc='[ -f "$HOME/.zshenv" ] && . "$HOME/.zshenv" >/dev/null 2>&1' ;;
  *) s=sh rc=: ;;
esac
p=$(env -i HOME="$HOME" USER="$USER" PATH=/usr/local/bin:/usr/bin:/bin "$s" -c "$rc"'; echo "h=$(command -v hc)"; echo "b=$(command -v board)"' 2>/dev/null)
echo "hc_on_path=$(printf '%s\\n' "$p" | sed -n 's/^h=//p')"
echo "board_on_path=$(printf '%s\\n' "$p" | sed -n 's/^b=//p')"
`
    : `echo "hc_on_path=$(command -v hc || true)"
echo "board_on_path=$(command -v board || true)"
`;
  const result = await worker.run(
    `${nonInteractive}case "$(basename "\${SHELL:-sh}")" in
  bash) echo "rc=.bashrc" ;;
  zsh) echo "rc=.zshenv" ;;
  *) echo "rc=" ;;
esac
echo "local_hc=$([ -x "$HOME/.local/bin/hc" ] && echo yes)"
echo "local_board=$([ -x "$HOME/${BOARD_BIN}" ] && echo yes)"
PATH="$HOME/.local/bin:$PATH"
echo "home=$HOME"
echo "user=$(id -un)"
echo "os=$(uname -s)"
echo "hc=$(command -v hc || true)"
echo "hc_version=$(hc --version 2>/dev/null | head -n 1)"
echo "ssh=$(command -v ssh || true)"
echo "git_name=$(git config --global --get user.name 2>/dev/null || true)"
echo "git_email=$(git config --global --get user.email 2>/dev/null || true)"
if [ "$(uname -s)" = Linux ]; then
  echo "linger=$(loginctl show-user "$(id -un)" --property=Linger --value 2>/dev/null || true)"
fi
`,
    { step: `Looking at the worker ${worker.name}` },
  );
  if (result.code !== 0) {
    throw new CliError(
      `can't run commands on ${worker.name}: ${why(result)}` +
        (worker.local
          ? ""
          : `\nboard nodes add logs in with a key (for example: ssh-copy-id ${worker.name}).`),
    );
  }
  const f = facts(result.stdout);
  const home = f.get("home") ?? "";
  if (!home.startsWith("/")) throw new CliError(`${worker.name} didn't say its home folder`);
  return {
    home,
    user: f.get("user") ?? "",
    os: f.get("os") ?? "",
    rc: f.get("rc") ?? "",
    hcOnPath: (f.get("hc_on_path") ?? "") !== "",
    hc: f.get("hc") ?? "",
    hcVersion: f.get("hc_version") ?? "",
    boardOnPath: (f.get("board_on_path") ?? "") !== "",
    localBin: { hc: f.get("local_hc") === "yes", board: f.get("local_board") === "yes" },
    ssh: f.get("ssh") ?? "",
    gitName: f.get("git_name") ?? "",
    gitEmail: f.get("git_email") ?? "",
    linger: f.get("linger") ?? "",
  };
}

/** `~/.local/bin` (where hc and board go) on the `PATH` of non-interactive SSH shells. */
async function fixPath(worker: Host, w: WorkerFacts, asker: Asker): Promise<void> {
  const missing = (w.localBin.hc && !w.hcOnPath) || (w.localBin.board && !w.boardOnPath);
  if (!missing) return;
  if (!w.rc) {
    asker.say(
      `Warning: a non-interactive shell on ${worker.name} doesn't find ~/.local/bin; put it on the PATH herdr-core runs agents with there`,
    );
    return;
  }
  asker.say(
    `A non-interactive SSH shell on ${worker.name} doesn't find ~/.local/bin (where hc and board are). This line goes at the top of ~/${w.rc}:`,
  );
  const file = `"$HOME"/${shQuote(w.rc)}`;
  const script = `touch ${file}
if ! grep -qxF ${shQuote(PATH_LINE)} ${file}; then
  { printf '%s\\n' ${shQuote(PATH_LINE)}; cat ${file}; } > ${file}.board-new
  cat ${file}.board-new > ${file}
  rm -f ${file}.board-new
fi
`;
  if (
    await asker.confirm(
      `Add it to ~/${w.rc} on ${worker.name}?`,
      PATH_LINE,
      `put this line at the top of ~/${w.rc} on ${worker.name}: ${PATH_LINE}`,
    )
  ) {
    await worker.sh(script, `changing ~/${w.rc}`);
    asker.say(`Added it to ~/${w.rc} on ${worker.name}.`);
  }
}

/** `board` on the worker: `board nodes setup` over SSH; on this machine, this binary. */
async function installBoard(
  name: string,
  worker: Host,
  sshTarget: string | undefined,
  bin: string | undefined,
  w: WorkerFacts,
  context: CliContext,
  asker: Asker,
): Promise<void> {
  if (sshTarget !== undefined) {
    if (w.boardOnPath) {
      asker.say(
        `board is on the PATH on ${worker.name}; board nodes setup --on ${sshTarget} updates it.`,
      );
      return;
    }
    if (
      !(await asker.confirm(
        `Install board on ${worker.name} (~/${BOARD_BIN}, as board nodes setup)?`,
        undefined,
        `board nodes setup --on ${sshTarget}`,
      ))
    ) {
      return;
    }
    const code = await nodesSetup(["--on", sshTarget, ...(bin ? ["--bin", bin] : [])], {
      ...context,
      json: false,
      out: (text) => asker.say(text.replace(/^Not ready yet: /, "Note: ")),
    });
    if (code !== 0) throw new CliError(`board nodes setup --on ${sshTarget} failed`);
    return;
  }
  if (w.boardOnPath || w.localBin.board) return;
  const self = bin ?? ((context.compiled ?? runningCompiled()) ? process.execPath : undefined);
  if (!self) {
    asker.todo.push(
      `put a board binary at ~/${BOARD_BIN} on this machine (bun run build:binaries, then copy dist/board-<platform>)`,
    );
    asker.say(
      `board isn't on this machine's PATH for non-interactive shells, and this board runs from a checkout; build one with bun run build:binaries and copy it to ~/${BOARD_BIN} (or pass --bin)`,
    );
    return;
  }
  if (
    await asker.confirm(
      `Copy ${self} to ~/${BOARD_BIN} on ${worker.name} (${name})?`,
      undefined,
      `cp ${self} ~/${BOARD_BIN}`,
    )
  ) {
    await worker.sh(
      `mkdir -p "$HOME/.local/bin"\ncp ${shQuote(self)} "$HOME/${BOARD_BIN}.new"\nchmod 755 "$HOME/${BOARD_BIN}.new"\nmv -f "$HOME/${BOARD_BIN}.new" "$HOME/${BOARD_BIN}"\n`,
      `copying board to ~/${BOARD_BIN}`,
    );
    asker.say(`Copied board to ~/${BOARD_BIN}.`);
  }
}

async function fixGitIdentity(
  name: string,
  worker: Host,
  w: WorkerFacts,
  asker: Asker,
): Promise<void> {
  if (w.gitName && w.gitEmail) {
    asker.say(`git on ${worker.name} commits as ${w.gitName} <${w.gitEmail}>.`);
    return;
  }
  const byHand = `on ${worker.name}: git config --global user.name "Name" && git config --global user.email "name@example.com" (or [nodes.${name}] git_author = "Name <email>" in the engine's config)`;
  const answer = await asker.text(
    `git on ${worker.name} has no identity, which agents' commits need. Their author (Name <email>), or empty to skip:`,
  );
  const match = answer ? /^\s*(.+?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(answer) : null;
  if (!match) {
    asker.todo.push(byHand);
    asker.say(`Not done. To do it by hand:\n    ${byHand}`);
    return;
  }
  const [, gitName, gitEmail] = match as unknown as [string, string, string];
  const script = `git config --global user.name ${shQuote(gitName)}\ngit config --global user.email ${shQuote(gitEmail)}\n`;
  if (await asker.confirm(`Set it on ${worker.name}?`, script, byHand)) {
    await worker.sh(script, "setting git's identity");
    asker.say(`git on ${worker.name} commits as ${gitName} <${gitEmail}>.`);
  }
}

/** Each agent's command, login and trust of `worktree_root`, by `board nodes check` there. */
async function checkAgents(worker: Host, global: GlobalConfig, asker: Asker): Promise<void> {
  const root = global.worktree_root ?? CONFIG_DEFAULTS.worktree_root;
  const agents = agentCommands(global);
  if (agents.length === 0) return;
  const check = `PATH="$HOME/.local/bin:$PATH"\nboard --json nodes check --worktree-root ${shQuote(root)} --agent ${shQuote(agents.join(","))}`;
  const findings = await runCheck(worker, check);
  if (findings === undefined) {
    asker.say(
      `Note: couldn't check the agents on ${worker.name} (board isn't there yet); board doctor checks them once it is.`,
    );
    return;
  }
  for (const f of findings) asker.say(`${f.ok ? "ok" : "Not ready yet"}: ${f.message}`);
  if (findings.some((f) => !f.ok && f.check.startsWith("trust "))) {
    if (
      await asker.confirm(
        `Make claude on ${worker.name} trust ${root} (in ~/.claude.json there)?`,
        undefined,
        `on ${worker.name}: board nodes check --trust --worktree-root ${root}`,
      )
    ) {
      const after = await runCheck(worker, `${check} --trust`);
      const left = (after ?? []).filter((f) => !f.ok && f.check.startsWith("trust "));
      if (after === undefined || left.length > 0) {
        const why = left.map((f) => f.message).join("; ") || "board nodes check didn't answer";
        asker.todo.push(`on ${worker.name}: board nodes check --trust --worktree-root ${root}`);
        asker.say(`Warning: claude on ${worker.name} doesn't trust ${root} yet: ${why}`);
      } else {
        asker.say(`claude on ${worker.name} trusts ${root}.`);
      }
    }
  }
}

async function runCheck(
  worker: Host,
  script: string,
): Promise<{ check: string; ok: boolean; message: string }[] | undefined> {
  const result = await worker.run(`${script}\n`, {
    step: `Checking what agent runs need on ${worker.name}`,
    // `board nodes check` exits with an error when a check isn't met: an answer.
    mayFail: true,
  });
  const line = result.stdout.trim().split("\n").at(-1) ?? "";
  try {
    return (JSON.parse(line) as { findings: { check: string; ok: boolean; message: string }[] })
      .findings;
  } catch {
    return undefined;
  }
}

/**
 * Where a worker's tunnel reaches the engine on the control node: the
 * address the engine listens on. An engine with TLS is refused: its
 * certificate doesn't name 127.0.0.1, where the worker's end of the tunnel
 * is.
 */
function tunnelEngineTarget(bind: string, global: GlobalConfig, control: Host): string {
  if (global.tls_cert) {
    throw new CliError(
      `the engine on ${control.name} serves HTTPS on ${bind} (tls_cert), and its certificate doesn't name 127.0.0.1, where a worker's tunnel arrives; reach this worker without --tunnel (--ssh over the network), or listen on 127.0.0.1 or a Tailscale address without TLS`,
    );
  }
  try {
    return engineForwardTarget(bind);
  } catch {
    throw new CliError(
      `the engine on ${control.name} listens on ${bind}, which a tunnel can't forward to; listen on an IPv4 address (bind in ~/${CONFIG} there)`,
    );
  }
}

/** The tunnel, each change asked for; the control node's loopback port for the worker's SSH server. */
async function setUpTunnel(options: {
  name: string;
  worker: Host;
  w: WorkerFacts;
  control: Host;
  c: ControlFacts;
  tunnelHost: string;
  /** `--tunnel-host` (and `--tunnel-proxy`): how the worker reaches the control node. */
  givenRoute: Route | undefined;
  givenPort: number | undefined;
  apiPort: number;
  /** The engine's address on the control node (`ip:port`). */
  engineAt: string;
  asker: Asker;
}): Promise<TunnelResult> {
  const {
    name,
    worker,
    w,
    control,
    c,
    tunnelHost,
    givenRoute,
    givenPort,
    apiPort,
    engineAt,
    asker,
  } = options;
  const { say } = asker;
  // Every step that is declined leaves the tunnel incomplete.
  let complete = true;
  if (!w.ssh) throw new CliError(`ssh isn't installed on ${worker.name}`);
  if (w.os !== "Linux" && w.os !== "Darwin") {
    throw new CliError(`tunnels are set up on Linux and macOS; ${worker.name} is ${w.os}`);
  }

  // The port: one no other worker's tunnel or machine uses.
  const authorized = await control.sh(
    'cat "$HOME/.ssh/authorized_keys" 2>/dev/null || true\n',
    "reading authorized_keys",
  );
  const ports = tunnelPorts(name, authorized, c.machines);
  if (givenPort !== undefined && ports.used.has(givenPort)) {
    throw new CliError(
      `port ${givenPort} on ${control.name} is another worker's tunnel or machine already; pick another --port`,
    );
  }
  const port =
    givenPort ??
    (ports.own !== undefined && !ports.used.has(ports.own)
      ? ports.own
      : freeTunnelPort(name, ports.used));

  // The worker's key.
  const keyPath = tunnelKeyPath(TUNNEL_ID);
  const existing = await worker.run(`cat "$HOME/${keyPath}.pub" 2>/dev/null\n`, {
    step: `Looking for the tunnel's key on ${worker.name}`,
    mayFail: true,
  });
  let publicKey = existing.code === 0 ? existing.stdout.trim() : "";
  if (publicKey) {
    say(`The tunnel's key on ${worker.name}: ~/${keyPath}`);
  } else {
    const keygen = `mkdir -p ~/.ssh && chmod 700 ~/.ssh\nssh-keygen -t ed25519 -N "" -C ${shQuote(`board-tunnel ${name}`)} -f ~/${keyPath}`;
    say(
      `The tunnel needs its own key on ${worker.name}, without a passphrase (its service starts it unattended):`,
    );
    if (
      !(await asker.confirm(
        `Make it (~/${keyPath} on ${worker.name})?`,
        keygen,
        `on ${worker.name}: ${keygen.replace("\n", " && ")}; then run board nodes add again`,
      ))
    ) {
      say(`The rest of the tunnel needs its key; run board nodes add again once it is made.`);
      return { port, complete: false, loggedIn: false };
    }
    publicKey = (
      await worker.sh(
        `k="$HOME/${keyPath}"
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
[ -f "$k" ] || ssh-keygen -q -t ed25519 -N "" -C ${shQuote(`board-tunnel ${name}`)} -f "$k"
cat "$k.pub"
`,
        "making the tunnel's key",
      )
    ).trim();
    say(`Made ~/${keyPath} on ${worker.name}.`);
  }

  // Its restricted line on the control node.
  const line = restrictedKey(publicKey, {
    open: [engineAt],
    listen: [`127.0.0.1:${port}`],
    comment: `board-tunnel ${name}`,
  });
  const blob = publicKey.split(/\s+/)[1] as string;
  // The line board setup wrote for this key (this machine is the person's
  // client too) allows only the engine; this one allows that and more.
  let lineThere = true;
  if (authorized.split("\n").some((l) => l.trim() === line)) {
    say(`The control node's ~/.ssh/authorized_keys has the tunnel's key already.`);
  } else {
    const replace = hasKey(authorized, publicKey);
    say(
      `The control node's ~/.ssh/authorized_keys needs this line, which lets the key only forward the worker's SSH server to 127.0.0.1:${port} there and reach the engine at ${engineAt}${replace ? " (it replaces the key's line there)" : ""}:`,
    );
    if (
      await asker.confirm(
        `Add it to ~/.ssh/authorized_keys on ${control.name}?`,
        line,
        `add this line to ~/.ssh/authorized_keys on the control node: ${line}`,
      )
    ) {
      await control.sh(replaceKeyScript(line, blob), "changing authorized_keys");
      say(`Added it.`);
    } else {
      complete = false;
      lineThere = false;
    }
  }

  // The control node's key, accepted by the worker from the tunnel only.
  let controlKey = c.publicKey;
  if (!controlKey) {
    if (
      await asker.confirm(
        `The control node has no SSH key for herdr-core to log in to ${worker.name} with. Make one there (~/.ssh/id_ed25519)?`,
        undefined,
        `on the control node: ssh-keygen -t ed25519`,
      )
    ) {
      controlKey = (
        await control.sh(
          `mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"\nssh-keygen -q -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519"\ncat "$HOME/.ssh/id_ed25519.pub"\n`,
          "making an SSH key",
        )
      ).trim();
    } else {
      complete = false;
    }
  }
  if (controlKey) {
    const login = tunnelLoginKey(controlKey, `board control ${c.user || "engine"}`);
    const workerKeys = await worker.sh(
      'cat "$HOME/.ssh/authorized_keys" 2>/dev/null || true\n',
      "reading authorized_keys",
    );
    if (hasKey(workerKeys, controlKey)) {
      say(`~/.ssh/authorized_keys on ${worker.name} has the control node's key already.`);
    } else {
      say(
        `herdr-core on the control node logs in to ${worker.name} through the tunnel; ~/.ssh/authorized_keys on ${worker.name} needs its key, accepted from the tunnel (127.0.0.1) only:`,
      );
      if (
        await asker.confirm(
          `Add it to ~/.ssh/authorized_keys on ${worker.name}?`,
          login,
          `add this line to ~/.ssh/authorized_keys on ${worker.name}: ${login}`,
        )
      ) {
        await worker.sh(
          appendLineScript(".ssh/authorized_keys", login, controlKey.split(/\s+/)[1] as string),
          "changing authorized_keys",
        );
        say(`Added it.`);
      } else {
        complete = false;
      }
    }
  }

  // The tunnel's service on the worker, which connects to the control node
  // as the worker reaches it: a name this machine's ~/.ssh/config gives the
  // control node may mean nothing there. First a login from the worker,
  // which checks that route and accepts the control node's host key, so
  // the service never has to ask; the service is written only once it works.
  const path = tunnelServicePath(TUNNEL_ID, w.os);
  const current = await worker.run(`cat "$HOME/${path}" 2>/dev/null\n`, {
    step: `Reading the tunnel's service on ${worker.name}`,
    mayFail: true,
  });
  const written = current.code === 0 ? parseTunnelService(current.stdout) : undefined;
  let route: Route | undefined =
    givenRoute ??
    (written
      ? { host: written.host, ...(written.proxy ? { proxy: written.proxy } : {}) }
      : undefined);
  route ??= worker.local
    ? { host: tunnelHost }
    : ((await askRoute(worker, tunnelHost, asker)) ?? { host: tunnelHost });
  const unitFor = (r: Route) =>
    tunnelServiceFile(
      {
        id: TUNNEL_ID,
        host: r.host,
        ...(r.proxy ? { proxy: r.proxy } : {}),
        key: `${w.home}/${keyPath}`,
        local: [{ listen: `127.0.0.1:${apiPort}`, to: engineAt }],
        remote: [{ listen: `127.0.0.1:${port}`, to: "127.0.0.1:22" }],
      },
      w.os,
      w.ssh,
      w.home,
      COMMAND,
    );
  if (current.code === 0 && current.stdout === unitFor(route)) {
    // A rerun asks nothing, but the route is checked again: a unit written
    // before routes were checked may name a host the worker can't reach.
    const tried = await worker.run(`${routeLogin(w, keyPath, route)}\n`, {
      timeoutMs: 60_000,
      ...routeStep(worker, route),
    });
    if (tried.code === 255) {
      const rest = `on ${worker.name}: make ssh reach the control node as ${route.host}, or run board nodes add again with --tunnel-host and --tunnel-proxy`;
      say(
        `~/${path} on ${worker.name} is this tunnel already, but ${worker.name} can't log in to the control node as ${route.host} (${why(tried)}). To fix it:\n    ${rest}`,
      );
      asker.todo.push(rest);
      complete = false;
    } else {
      say(`~/${path} on ${worker.name} is this tunnel already.`);
    }
  } else if (!lineThere) {
    say(
      `The tunnel's service on ${worker.name} needs its key's line on the control node first; run board nodes add again once it is there.`,
    );
    complete = false;
  } else {
    complete = (await startTunnel(worker, w, keyPath, path, route, unitFor, asker)) && complete;
  }
  // The control node accepts the worker's host key through the tunnel.
  const login = await acceptWorkerHostKey(name, worker, w, control, port, asker);
  return {
    port,
    complete: complete && login !== "declined",
    loggedIn: login === "known" || login === "ok",
  };
}

/** How the worker's ssh reaches the control node: a host, and a `ProxyCommand` if it needs one. */
interface Route {
  host: string;
  proxy?: string;
}

/** The progress step of a login from the worker to the control node along `route`. */
function routeStep(worker: Host, route: Route): RunOptions {
  return {
    step: `Logging in from ${worker.name} to the control node as ${route.host}`,
    usualMs: 15_000,
    waitingFor: route.proxy
      ? `${route.host} to answer through its ProxyCommand`
      : `${route.host} to answer over SSH`,
  };
}

/**
 * A login from the worker to the control node with the tunnel's key, the
 * way its service connects: it checks the route and accepts the control
 * node's host key. The key's line runs /bin/false: a login that works ends
 * with 1; ssh's own failures with 255.
 */
function routeLogin(w: WorkerFacts, keyPath: string, route: Route): string {
  const proxy = route.proxy ? `-o ${shQuote(`ProxyCommand=${route.proxy}`)} ` : "";
  return `"${w.ssh}" -i "$HOME/${keyPath}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 ${proxy}-- ${shQuote(route.host)} true`;
}

/**
 * Asks how the worker reaches the control node over SSH; `fallback` for an
 * empty answer (none: an empty answer stops). `undefined` when nothing usable
 * was given.
 */
async function askRoute(
  worker: Host,
  fallback: string | undefined,
  asker: Asker,
): Promise<Route | undefined> {
  if (asker.yes) {
    // --yes asks nothing: the route comes from --tunnel-host and --tunnel-proxy.
    if (fallback) return { host: fallback };
    asker.say(
      `--yes doesn't ask how ${worker.name} reaches the control node; pass --tunnel-host (and --tunnel-proxy if it needs a ProxyCommand).`,
    );
    return undefined;
  }
  for (let tries = 0; tries < 3; tries++) {
    const host = await asker.text(
      `How does ${worker.name} reach the control node over SSH? A host or user@host it resolves, or a Host from its ~/.ssh/config${fallback ? ` [${fallback}]` : " (empty to stop)"}:`,
      fallback,
    );
    if (host === undefined) return undefined;
    if (!/^[A-Za-z0-9._@:[\]-]+$/.test(host) || host.startsWith("-")) {
      asker.say(`${JSON.stringify(host)} isn't an SSH host.`);
      continue;
    }
    const proxy = await asker.text(
      `A ProxyCommand ssh on ${worker.name} needs for ${host} (AWS SSM's, say), or empty for none:`,
    );
    if (proxy !== undefined && !isProxyCommand(proxy)) {
      asker.say("A ProxyCommand is one line.");
      continue;
    }
    return { host, ...(proxy ? { proxy } : {}) };
  }
  return undefined;
}

/**
 * Logs in from the worker to the control node with the tunnel's key, which
 * checks the route and accepts the control node's host key, then writes and
 * starts the service; asked first. A route that doesn't work is reported,
 * and another asked for; whether the tunnel runs.
 */
async function startTunnel(
  worker: Host,
  w: WorkerFacts,
  keyPath: string,
  path: string,
  first: Route,
  unitFor: (route: Route) => string,
  asker: Asker,
): Promise<boolean> {
  const { say } = asker;
  let route: Route | undefined = first;
  for (let tries = 0; route !== undefined && tries < 3; tries++) {
    const file = unitFor(route);
    const firstLogin = routeLogin(w, keyPath, route);
    say(
      `The tunnel's ${w.os === "Darwin" ? "launchd agent" : "systemd user unit"} on ${worker.name}, ~/${path}, after a login to ${route.host} with the tunnel's key that checks ${worker.name} reaches the control node that way and adds its host key to ~/.ssh/known_hosts on ${worker.name}:`,
    );
    if (
      !(await asker.confirm(
        `Log in once, write it and start the tunnel on ${worker.name}?`,
        `${firstLogin}\n\n${file}`,
        `on ${worker.name}: ${firstLogin}; write ~/${path} as shown, then: ${startTunnelScript(TUNNEL_ID, w.os).trim().replaceAll("\n", "; ")}`,
      ))
    ) {
      return false;
    }
    const tried = await worker.run(`${firstLogin}\n`, {
      timeoutMs: 60_000,
      ...routeStep(worker, route),
    });
    if (tried.code === 255) {
      say(
        `${worker.name} can't log in to the control node as ${route.host} (${why(tried)}), so the tunnel's service isn't written.`,
      );
      route = tries < 2 ? await askRoute(worker, undefined, asker) : undefined;
      continue;
    }
    await worker.sh(
      `${writeFileScript(path, file, "644")}${startTunnelScript(TUNNEL_ID, w.os)}`,
      "starting the tunnel",
    );
    say(`The tunnel runs: ${worker.name} → ${route.host}.`);
    if (w.os === "Linux" && w.linger !== "yes") {
      say(
        `Note: ${worker.name} runs user services only while ${w.user} is logged in; to keep the tunnel up without a login: sudo loginctl enable-linger ${w.user}`,
      );
    }
    return true;
  }
  const rest = `on ${worker.name}: make ssh reach the control node (a host it resolves, a Host in its ~/.ssh/config, or --tunnel-host and --tunnel-proxy), then run board nodes add again`;
  asker.todo.push(rest);
  say(`Not done. To do it by hand:\n    ${rest}`);
  return false;
}

/** What the tunnel's setup left. */
interface TunnelResult {
  port: number;
  /** No step of it was declined. */
  complete: boolean;
  /** The control node logs in to the worker through it (or did before). */
  loggedIn: boolean;
}

/**
 * The worker's host key in the control node's `known_hosts`, as
 * `[127.0.0.1]:<port>`, so herdr-core's logins through the tunnel never ask:
 * one login through the tunnel, asked for first. Says whether it was known
 * already, the login worked, was declined or failed.
 */
async function acceptWorkerHostKey(
  name: string,
  worker: Host,
  w: WorkerFacts,
  control: Host,
  port: number,
  asker: Asker,
): Promise<"known" | "ok" | "declined" | "failed"> {
  const known = await control.run(
    `ssh-keygen -F ${shQuote(`[127.0.0.1]:${port}`)} -f "$HOME/.ssh/known_hosts" >/dev/null 2>&1\n`,
    { step: `Looking for ${worker.name}'s host key on the control node`, mayFail: true },
  );
  if (known.code === 0) {
    asker.say(`The control node knows ${worker.name}'s host key (as [127.0.0.1]:${port}) already.`);
    return "known";
  }
  const login = `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5 -p ${port} ${shQuote(`${w.user}@127.0.0.1`)} true`;
  asker.say(
    `The control node logs in to ${worker.name} (${name}) through the tunnel; a first login adds its host key to ~/.ssh/known_hosts on the control node:`,
  );
  if (
    !(await asker.confirm(
      `Log in through the tunnel from the control node once?`,
      login,
      `on the control node, once the tunnel is up: ${login}`,
    ))
  ) {
    return "declined";
  }
  const through = await control.run(
    `i=0
while [ "$i" -lt 15 ]; do
  if ${login} 2>/dev/null; then echo ok; exit 0; fi
  sleep 2
  i=$((i + 1))
done
${login}
`,
    {
      timeoutMs: 120_000,
      step: `Logging in to ${worker.name} through the tunnel from the control node`,
      usualMs: 30_000,
      waitingFor: `the tunnel from ${worker.name} to come up`,
    },
  );
  if (through.code === 0) {
    asker.say(`The control node logs in to ${worker.name} through the tunnel.`);
    return "ok";
  }
  asker.say(
    `Warning: the control node can't log in to ${worker.name} through the tunnel yet (${why(through)}); is the worker's SSH server listening on 127.0.0.1:22, and is the tunnel up? board doctor checks again`,
  );
  return "failed";
}

/** `hc machine add` and `[nodes.<name>]` on the control node; whether the config changed. */
async function addToControl(
  name: string,
  target: string,
  engineUrl: string | undefined,
  reachable: boolean,
  control: Host,
  c: ControlFacts,
  asker: Asker,
): Promise<boolean> {
  const add = `hc machine add --name ${shQuote(name)} ${shQuote(target)}`;
  const known = c.machines.find((m) => m.name === name);
  if (known && (known.via || !known.target || sameSshTarget(known.target, target, c.user))) {
    asker.say(
      known.via
        ? `herdr-core on the control node knows ${name} already, reached through a command (--via); it is kept.`
        : `herdr-core on the control node knows ${name} already.`,
    );
  } else if (known && !reachable) {
    // Replacing it now could leave herdr-core with a target it can't reach.
    asker.todo.push(
      `once the control node logs in to ${name} through the tunnel, run board nodes add again: it replaces ${name} (now ${known.target}) in the control node's herdr-core with ${target}`,
    );
    asker.say(
      `herdr-core on the control node knows ${name} as ${known.target}; it is kept, since the control node couldn't log in to ${name} through the tunnel. Once it can, run board nodes add again to replace it with ${target}.`,
    );
  } else if (known) {
    await replaceMachine(name, known.target, target, control, c, asker);
  } else if (
    await asker.confirm(
      `Add ${name} to the control node's herdr-core?`,
      add,
      `on the control node: ${add}`,
    )
  ) {
    await control.sh(`PATH="$HOME/.local/bin:$PATH"\n${add} </dev/null\n`, "hc machine add", {
      timeoutMs: 180_000,
    });
    asker.say(`herdr-core on the control node knows ${name}.`);
  }
  const section = { name, runtime: name, ...(engineUrl ? { engineUrl } : {}) };
  if (hasNodeSection(c.configText, name)) {
    return replaceNodeSection(section, control, c, asker);
  }
  const hasControl = Object.values(c.global.nodes ?? {}).some((n) => n.roles.includes("control"));
  const addition = nodeAddition(c.configText, hasControl, section, COMMAND);
  // Never write a config the engine would refuse at its next start.
  const after = parseGlobalConfig(c.configText + addition);
  if (!after.ok) {
    throw new CliError(
      `adding [nodes.${name}] would make the engine's config invalid: ${after.issues.map((i) => i.message).join("; ")}`,
    );
  }
  asker.say(
    `The engine's config (~/${CONFIG} on the control node) needs the worker${hasControl ? "" : ", and the control node declared with it"}:`,
  );
  if (
    !(await asker.confirm(
      `Add it to ~/${CONFIG} on ${control.name}?`,
      addition.replace(/^\n+/, ""),
      `add to ~/${CONFIG} on the control node:\n${addition.replace(/^\n+/, "")}`,
    ))
  ) {
    return false;
  }
  await control.sh(
    `printf '%s' ${shQuote(addition)} >> "$HOME/${CONFIG}"\n`,
    "changing the engine's config",
  );
  asker.say(`Added [nodes.${name}].`);
  return true;
}

/**
 * herdr-core on the control node knows the worker under another target (an
 * `--ssh` one, say, now that it is reached through a tunnel): both are
 * shown, and it is replaced only with a yes. The new target is added under
 * a temporary name first, so a target that can't be added never costs the
 * old one; then the old machine is forgotten and the new one renamed.
 */
async function replaceMachine(
  name: string,
  was: string,
  target: string,
  control: Host,
  c: ControlFacts,
  asker: Asker,
): Promise<void> {
  const temp = replacementMachine(name);
  const steps = [
    `hc machine add --name ${shQuote(temp)} ${shQuote(target)}`,
    `hc machine rm ${shQuote(name)}`,
    `hc machine rename ${shQuote(temp)} ${shQuote(name)}`,
  ];
  asker.say(
    `herdr-core on the control node knows ${name} as ${was}, but this run reaches it as ${target}. Replacing it adds the new target as ${temp}, forgets the old machine and renames the new one (when herdr-core there won't add the same worker twice, it forgets the old machine first, and adds it back if the new target fails); its terminals keep running there:`,
  );
  if (
    !(await asker.confirm(
      `Replace ${name} in the control node's herdr-core?`,
      steps.join("\n"),
      `on the control node: ${steps.join(" && ")}`,
    ))
  ) {
    return;
  }
  // A temporary machine left by an earlier run that stopped half-way.
  const stale = c.machines.some((m) => m.name === temp)
    ? `hc machine rm ${shQuote(temp)} </dev/null >/dev/null 2>&1\n`
    : "";
  const result = await control.run(
    `PATH="$HOME/.local/bin:$PATH"
${stale}${steps[0]} </dev/null || exit 10
${steps[1]} </dev/null || exit 11
${steps[2]} </dev/null || exit 12
`,
    {
      timeoutMs: 180_000,
      step: `Replacing ${name}'s machine in herdr-core on the control node`,
      usualMs: 30_000,
      waitingFor: `herdr-core to reach ${target}`,
    },
  );
  if (result.code === 0) {
    asker.say(`herdr-core on the control node reaches ${name} as ${target}.`);
    return;
  }
  // hc adds a core once: at the new target it found the one it knows as
  // this worker, so the old machine can't stay while the new one is added.
  // It is forgotten first, and added back as it was if the new one fails.
  const added = /already added as\s+["'`]?([A-Za-z0-9_.-]+)/.exec(
    `${result.stderr}\n${result.stdout}`,
  );
  if (result.code === 10 && added?.[1] === name) {
    const add = `hc machine add --name ${shQuote(name)} ${shQuote(target)}`;
    const back = `hc machine add --name ${shQuote(name)} ${shQuote(was)}`;
    const swap = await control.run(
      `PATH="$HOME/.local/bin:$PATH"
${steps[1]} </dev/null || exit 13
${add} </dev/null && exit 0
${back} </dev/null || exit 15
exit 14
`,
      {
        timeoutMs: 360_000,
        step: `Adding ${name} to herdr-core on the control node again`,
        usualMs: 30_000,
        waitingFor: `herdr-core to reach ${target}`,
      },
    );
    if (swap.code === 0) {
      asker.say(`herdr-core on the control node reaches ${name} as ${target}.`);
      return;
    }
    const left =
      swap.code === 13
        ? `nothing changed: herdr-core there still reaches ${name} as ${was}`
        : swap.code === 14
          ? `herdr-core there reaches ${name} as ${was} again`
          : swap.code === 15
            ? `herdr-core there has forgotten ${name}; to finish: ${add}`
            : `see hc machine ls there`;
    throw new CliError(`replacing ${name} on ${control.name} failed (${why(swap)}); ${left}`);
  }
  const state =
    result.code === 10
      ? `nothing changed: herdr-core there still reaches ${name} as ${was}`
      : result.code === 11
        ? `herdr-core there knows the worker twice, as ${name} (${was}) and ${temp} (${target}); to finish: ${steps[1]} && ${steps[2]}`
        : result.code === 12
          ? `herdr-core there has forgotten ${name} (${was}) and knows the worker only as ${temp} (${target}); to finish: ${steps[2]}`
          : `herdr-core there may know the worker as ${name} (${was}), ${temp} (${target}) or both; see hc machine ls there`;
  throw new CliError(`replacing ${name} on ${control.name} failed (${why(result)}); ${state}`);
}

/**
 * `[nodes.<name>]` is there already: kept when it says what this run would
 * write; otherwise the difference is shown and it is changed with a yes.
 */
async function replaceNodeSection(
  section: NodeSection,
  control: Host,
  c: ControlFacts,
  asker: Asker,
): Promise<boolean> {
  const { name } = section;
  const update = updateNodeSection(c.configText, section);
  if (update === undefined || update.config === c.configText) {
    asker.say(`The engine's config has [nodes.${name}] already, as this run would write it.`);
    return false;
  }
  const after = parseGlobalConfig(update.config);
  if (!after.ok) {
    throw new CliError(
      `changing [nodes.${name}] would make the engine's config invalid: ${after.issues.map((i) => i.message).join("; ")}`,
    );
  }
  asker.say(
    `The engine's config (~/${CONFIG} on the control node) has [nodes.${name}] already, but it differs from what this run would write.\nNow:\n${indent(update.before)}\nThis run would make it:`,
  );
  if (
    !(await asker.confirm(
      `Replace [nodes.${name}] in ~/${CONFIG} on ${control.name}?`,
      update.after,
      `change [nodes.${name}] in ~/${CONFIG} on the control node to:\n${update.after}`,
    ))
  ) {
    return false;
  }
  await control.sh(writeFileScript(CONFIG, update.config), "changing the engine's config");
  asker.say(`Replaced [nodes.${name}].`);
  return true;
}

async function restartEngine(control: Host, asker: Asker): Promise<void> {
  if (control.local) {
    asker.todo.push("restart the engine here: hc kill board-engine, then board engine start");
    asker.say(
      "The engine reads its config at start: restart it here (hc kill board-engine, then board engine start).",
    );
    return;
  }
  if (
    await asker.confirm(
      `Restart the engine on ${control.name} to read its config (~/${START_SCRIPT})? Agent runs keep going.`,
      undefined,
      `ssh ${control.name} ${START_SCRIPT}`,
    )
  ) {
    const out = await control.sh(`sh "$HOME/${START_SCRIPT}"\n`, "restarting the engine", {
      timeoutMs: 120_000,
    });
    asker.say(out.trim() || "Restarted the engine.");
  }
}

/** Whether an `engine_url` names this machine (a tunnel's end). */
function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

function bindPort(bind: string): number {
  const port = Number(bind.slice(bind.lastIndexOf(":") + 1));
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
}
