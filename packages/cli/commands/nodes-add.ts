/**
 * `board nodes add <name>` (§4.6): adds a worker in one guided command.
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
 *    node's `authorized_keys` (forwarding only, to and from two loopback
 *    ports), the control node's key in the worker's (from loopback only),
 *    and a service on the worker (systemd or launchd) that keeps the tunnel
 *    open: the worker's SSH server at `127.0.0.1:<port>` on the control node,
 *    the engine's API at `127.0.0.1:<api port>` on the worker.
 * 4. The control node's side: `hc machine add`, the worker's `[nodes.<name>]`
 *    section, and a restart of the engine through its start script.
 *
 * Every change is shown first and made only with a yes (`--yes` agrees to
 * all); one declined is printed as what to do by hand. Nothing that changes
 * `authorized_keys` happens without asking. Running it again with nothing
 * changed changes nothing.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DEFAULTS, type GlobalConfig, parseGlobalConfig } from "@herdr-board/core";
import { agentCommands } from "@herdr-board/engine/main";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError } from "../client.ts";
import type { CliContext } from "../context.ts";
import { type Asker, askerFor } from "../setup/ask.ts";
import {
  DEFAULT_PORT,
  hasKey,
  hasNodeSection,
  nodeAddition,
  PATH_LINE,
  restrictedKey,
  startTunnelScript,
  type Tunnel,
  tunnelKeyPath,
  tunnelLoginKey,
  tunnelPort,
  tunnelServiceFile,
  tunnelServicePath,
} from "../setup/files.ts";
import { appendLineScript, facts, type Host, hostFor, writeFileScript } from "../setup/hosts.ts";
import { CONFIG, checkNodeName, clientNode, START_SCRIPT, shQuote, why } from "./engine-install.ts";
import { BOARD_BIN, nodesSetup, runningCompiled } from "./nodes-setup.ts";

export const ADD_USAGE = `Usage: board nodes add <name> (--ssh <target> | --tunnel) [--control <host>]
                       [--tunnel-host <host>] [--port <port>] [--bin <path>] [--yes]

Adds a worker (spec §4.6). On the worker it checks, and with your yes fixes,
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
--tunnel-host  How SSH reaches the control node from the worker (default:
               --control).
--port         The control node's loopback port for the worker's SSH server
               (default: from the name, 20000 to 29999).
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
  machines: string[];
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
  const port = args.strings.has("port") ? Number(args.strings.get("port")) : tunnelPort(name);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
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
  const apiPort = bindPort(c.global.bind ?? CONFIG_DEFAULTS.bind);
  say(`Control node: ${control.name} (herdr-core ${c.hcVersion || "?"})`);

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
  if (tunnel) {
    await setUpTunnel({
      name,
      worker,
      w,
      control,
      c,
      tunnelHost: tunnelHost as string,
      port,
      apiPort,
      asker,
    });
    machineTarget = `${w.user}@127.0.0.1:${port}`;
    engineUrl = `http://127.0.0.1:${apiPort}`;
  }

  // 4. The control node's side.
  const changed = await addToControl(name, machineTarget, engineUrl, control, c, asker);
  if (changed) await restartEngine(control, asker);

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
        port: tunnel ? port : null,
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
  const result = await control.run(`PATH="$HOME/.local/bin:$PATH"
echo "home=$HOME"
echo "user=$(id -un)"
echo "hc_version=$(hc --version 2>/dev/null | head -n 1)"
for k in id_ed25519 id_ecdsa id_rsa; do
  if [ -f "$HOME/.ssh/$k.pub" ]; then echo "pubkey=$(cat "$HOME/.ssh/$k.pub")"; break; fi
done
echo "machines=$(hc machine ls --json 2>/dev/null | tr -d '\\n')"
echo ${CONFIG_MARK}
cat "$HOME/${CONFIG}" 2>/dev/null || true
`);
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
  let machines: string[] = [];
  try {
    const list = JSON.parse(head.get("machines") || "{}") as { machines?: { name?: string }[] };
    machines = (list.machines ?? []).map((m) => m.name ?? "").filter(Boolean);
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
  const result = await worker.run(`${nonInteractive}case "$(basename "\${SHELL:-sh}")" in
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
`);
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
      "copying board",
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
      await runCheck(worker, `${check} --trust`);
      asker.say(`claude on ${worker.name} trusts ${root}.`);
    }
  }
}

async function runCheck(
  worker: Host,
  script: string,
): Promise<{ check: string; ok: boolean; message: string }[] | undefined> {
  const result = await worker.run(`${script}\n`);
  const line = result.stdout.trim().split("\n").at(-1) ?? "";
  try {
    return (JSON.parse(line) as { findings: { check: string; ok: boolean; message: string }[] })
      .findings;
  } catch {
    return undefined;
  }
}

async function setUpTunnel(options: {
  name: string;
  worker: Host;
  w: WorkerFacts;
  control: Host;
  c: ControlFacts;
  tunnelHost: string;
  port: number;
  apiPort: number;
  asker: Asker;
}): Promise<void> {
  const { name, worker, w, control, c, tunnelHost, port, apiPort, asker } = options;
  const { say } = asker;
  if (!w.ssh) throw new CliError(`ssh isn't installed on ${worker.name}`);
  if (w.os !== "Linux" && w.os !== "Darwin") {
    throw new CliError(`tunnels are set up on Linux and macOS; ${worker.name} is ${w.os}`);
  }

  // The worker's key.
  const keyPath = tunnelKeyPath(TUNNEL_ID);
  const publicKey = (
    await worker.sh(
      `k="$HOME/${keyPath}"
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
[ -f "$k" ] || ssh-keygen -q -t ed25519 -N "" -C ${shQuote(`board-tunnel ${name}`)} -f "$k"
cat "$k.pub"
`,
      "making the tunnel's key",
    )
  ).trim();
  say(`The tunnel's key on ${worker.name}: ~/${keyPath}`);

  // Its restricted line on the control node.
  const line = restrictedKey(publicKey, {
    open: [`127.0.0.1:${apiPort}`],
    listen: [`127.0.0.1:${port}`],
    comment: `board-tunnel ${name}`,
  });
  const blob = publicKey.split(/\s+/)[1] as string;
  const authorized = await control.sh(
    'cat "$HOME/.ssh/authorized_keys" 2>/dev/null || true\n',
    "reading authorized_keys",
  );
  if (authorized.split("\n").some((l) => l.trim() === line)) {
    say(`The control node's ~/.ssh/authorized_keys has the tunnel's key already.`);
  } else {
    const replace = hasKey(authorized, publicKey);
    say(
      `The control node's ~/.ssh/authorized_keys needs this line, which lets the key only forward the worker's SSH server to 127.0.0.1:${port} there and reach the engine at 127.0.0.1:${apiPort}${replace ? " (it replaces the key's line there)" : ""}:`,
    );
    if (
      await asker.confirm(
        `Add it to ~/.ssh/authorized_keys on ${control.name}?`,
        line,
        `add this line to ~/.ssh/authorized_keys on the control node: ${line}`,
      )
    ) {
      await control.sh(
        `f="$HOME/.ssh/authorized_keys"
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
touch "$f" && chmod 600 "$f"
grep -vF ${shQuote(blob)} "$f" > "$f.board-new" || true
printf '%s\\n' ${shQuote(line)} >> "$f.board-new"
cat "$f.board-new" > "$f"
rm -f "$f.board-new"
`,
        "changing authorized_keys",
      );
      say(`Added it.`);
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
      }
    }
  }

  // The tunnel's service on the worker.
  const spec: Tunnel = {
    id: TUNNEL_ID,
    host: tunnelHost,
    key: `${w.home}/${keyPath}`,
    local: [{ listen: `127.0.0.1:${apiPort}`, to: `127.0.0.1:${apiPort}` }],
    remote: [{ listen: `127.0.0.1:${port}`, to: "127.0.0.1:22" }],
  };
  const file = tunnelServiceFile(spec, w.os, w.ssh, w.home, COMMAND);
  const path = tunnelServicePath(TUNNEL_ID, w.os);
  // The first login accepts the control node's host key, so the service never has to ask.
  const tried = await worker.run(
    `"${w.ssh}" -i "$HOME/${keyPath}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -- ${shQuote(tunnelHost)} true\n`,
    { timeoutMs: 60_000 },
  );
  if (tried.code === 255) {
    say(
      `Warning: ${worker.name} can't log in to ${tunnelHost} with the tunnel's key yet (${why(tried)}); the tunnel starts once it can`,
    );
  }
  const current = await worker.run(`cat "$HOME/${path}" 2>/dev/null\n`);
  if (current.code === 0 && current.stdout === file) {
    say(`~/${path} on ${worker.name} is this tunnel already.`);
  } else {
    say(
      `The tunnel's ${w.os === "Darwin" ? "launchd agent" : "systemd user unit"} on ${worker.name}, ~/${path}:`,
    );
  }
  if (
    !(current.code === 0 && current.stdout === file) &&
    (await asker.confirm(
      `Write it and start the tunnel on ${worker.name}?`,
      file,
      `write ~/${path} on ${worker.name} as shown, then: ${startTunnelScript(TUNNEL_ID, w.os).trim().replaceAll("\n", "; ")}`,
    ))
  ) {
    await worker.sh(
      `${writeFileScript(path, file, "644")}${startTunnelScript(TUNNEL_ID, w.os)}`,
      "starting the tunnel",
    );
    say(`The tunnel runs: ${worker.name} → ${tunnelHost}.`);
    if (w.os === "Linux" && w.linger !== "yes") {
      say(
        `Note: ${worker.name} runs user services only while ${w.user} is logged in; to keep the tunnel up without a login: sudo loginctl enable-linger ${w.user}`,
      );
    }
  }

  // The control node accepts the worker's host key through the tunnel.
  const through = await control.run(
    `i=0
while [ "$i" -lt 15 ]; do
  if ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5 -p ${port} ${shQuote(`${w.user}@127.0.0.1`)} true 2>/dev/null; then echo ok; exit 0; fi
  sleep 2
  i=$((i + 1))
done
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5 -p ${port} ${shQuote(`${w.user}@127.0.0.1`)} true
`,
    { timeoutMs: 120_000 },
  );
  if (through.code === 0) {
    say(`The control node logs in to ${worker.name} through the tunnel.`);
  } else {
    say(
      `Warning: the control node can't log in to ${worker.name} through the tunnel yet (${why(through)}); is the worker's SSH server listening on 127.0.0.1:22, and is the tunnel up? board doctor checks again`,
    );
  }
}

/** `hc machine add` and `[nodes.<name>]` on the control node; whether the config changed. */
async function addToControl(
  name: string,
  target: string,
  engineUrl: string | undefined,
  control: Host,
  c: ControlFacts,
  asker: Asker,
): Promise<boolean> {
  const add = `hc machine add --name ${shQuote(name)} ${shQuote(target)}`;
  if (c.machines.includes(name)) {
    asker.say(`herdr-core on the control node knows ${name} already.`);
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
  if (hasNodeSection(c.configText, name)) {
    asker.say(`The engine's config has [nodes.${name}] already; it is kept.`);
    return false;
  }
  const hasControl = Object.values(c.global.nodes ?? {}).some((n) => n.roles.includes("control"));
  const addition = nodeAddition(
    c.configText,
    hasControl,
    { name, runtime: name, ...(engineUrl ? { engineUrl } : {}) },
    COMMAND,
  );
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

function bindPort(bind: string): number {
  const port = Number(bind.slice(bind.lastIndexOf(":") + 1));
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
}
