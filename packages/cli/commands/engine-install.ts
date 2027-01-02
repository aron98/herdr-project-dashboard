/**
 * `board engine install --on <node>` (§4.5): puts the engine on an always-on
 * node over SSH and makes this machine a client of it.
 *
 * 1. Asks the node what it is (OS and CPU), whether herdr-core is installed,
 *    whether programs outlive a logout there (lingering, on Linux), and what
 *    engine binary and config it has.
 *    It then settles the engine's address from this machine, so a refused one
 *    changes nothing there.
 * 2. Copies the compiled engine to `~/.local/bin/board-engine` there, unless
 *    the same binary is there already; a new one is tried (`--version`)
 *    before it replaces the old.
 * 3. Creates the node's global config if it is missing, with the update
 *    channel (`--update`, or asked; §4.6).
 * 4. Writes `~/.local/bin/board-engine-start` there, which starts the engine
 *    as a kept herdr-core terminal, and a startup entry that runs it at boot
 *    (a systemd user unit on Linux, a launchd agent on macOS).
 * 5. Starts (or, after an upgrade, restarts) the engine unless the same
 *    version answers already, and waits until it answers. Only the engine's
 *    own terminal is touched: agent runs are other terminals (§7.8).
 * 6. Copies the human token to this machine, printing it the first time,
 *    and writes `client.toml` (§12.4) with the engine's address.
 *
 * Running it again with nothing changed changes nothing.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  CONFIG_DEFAULTS,
  editTomlReport,
  type GlobalConfig,
  type Health,
  parseClientConfig,
  parseGlobalConfig,
  SELF_NODE,
  UPDATE_CHANNELS,
  type UpdateChannel,
  versionOfOutput,
} from "@herdr-board/core";
import { ENGINE_VERSION } from "@herdr-board/engine";
import type { BuildOptions } from "@herdr-board/engine/build";
import { expandHome, resolveBind } from "@herdr-board/engine/main";
import {
  UPDATE_RULES,
  UPDATE_RULES_ENV,
  UPDATE_TERMINAL_NAME,
} from "@herdr-board/engine/update/rules";
import { type ParsedArgs, parseArgs, positionals, UsageError } from "../args.ts";
import { CliError } from "../client.ts";
import { isCompiled } from "../compiled.ts";
import type { CliContext, Exec, ExecResult } from "../context.ts";
import { execFor, labelOf, progressFor } from "../progress.ts";
import { terminalAsk } from "./mods.ts";
import { spawnExec } from "./nodes.ts";

export const INSTALL_USAGE = `Usage: board engine install --on <node> [--bin <path>] [--bind <ip:port>] [--url <url>]
                            [--update stable|off]

Installs the engine on an always-on node over SSH (spec §4.5) and makes this
machine a client of it: copies the binary to ~/.local/bin/board-engine there,
checks herdr-core and lingering, creates the node's config if it is missing,
starts the engine as a kept herdr-core terminal, adds a startup entry
(systemd user unit or launchd agent), copies the human token here (printed
the first time) and writes ~/.config/herdr-board/client.toml. Run it again
with a newer binary to upgrade: the engine restarts, agent runs keep going.

--on    The node, as ssh reaches it (a host, user@host or a Host from
        ~/.ssh/config); it must log in with a key.
--bin   The engine binary for the node's platform (from bun run
        build:binaries or a release); default: compiled from this checkout
        (a release's board has none, so it needs --bin).
--bind  Where the engine listens, when the node has no config yet (a
        Tailscale or, with TLS, private address; spec §13.1). With a
        config, only the bind it already has is taken.
--url   The engine's address from this machine; default: the config's
        public_url, else its bind address; for a loopback one (an SSH
        tunnel), the address client.toml has for this node.
--update  Whether the engine may install newer releases by itself (stable)
        or only says there is one (off; spec §4.6). Asked for a node without a
        config; without a terminal it gets off. A config's channel is kept:
        change [update] channel there.`;

/** The SSH options for every call: never ask for a password (spike S6). */
const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
/** The node's paths, from its home folder. */
export const BIN = ".local/bin/board-engine";
export const START_SCRIPT = ".local/bin/board-engine-start";
export const CONFIG = ".config/herdr-board/config.toml";
/** Where the engine and the start script keep an update's state (`defaultUpdateStateFile`). */
const UPDATE_STATE = ".local/state/herdr-board/update.json";
const TOKEN = ".config/herdr-board/token";
const SYSTEMD_UNIT = ".config/systemd/user/board-engine.service";
const SYSTEMD_WANTS = ".config/systemd/user/default.target.wants/board-engine.service";
export const LAUNCHD_LABEL = "dev.herdr.board-engine";
const LAUNCHD_AGENT = `Library/LaunchAgents/${LAUNCHD_LABEL}.plist`;

const DEFAULT_WAIT_MS = 30_000;
const DEFAULT_POLL_MS = 1_000;

/** The platforms the engine is built for (packages/engine/build.ts). */
export type EngineTarget = "linux-x64" | "linux-arm64" | "darwin-arm64";

/** What the probe found on the node. */
export interface NodeFacts {
  home: string;
  os: string;
  arch: string;
  /** herdr-core's `hc`, with its full path; empty when it isn't installed. */
  hc: string;
  /**
   * `hc` as a plain non-interactive SSH shell finds it, before `~/.local/bin`
   * is added to its `PATH`; empty when it doesn't.
   */
  hcOnPath: string;
  /** git, with its full path; empty when it isn't installed (`board engine move` needs it). */
  git: string;
  /** Linux: `loginctl`'s `Linger` for the user. */
  linger: string;
  /** The SHA-256 of the installed engine binary; empty when there is none. */
  engineSha256: string;
  configExists: boolean;
}

/** The engine target for a node's `uname -s` and `uname -m`. */
export function targetFor(os: string, arch: string): EngineTarget | undefined {
  if (os === "Linux" && (arch === "x86_64" || arch === "amd64")) return "linux-x64";
  if (os === "Linux" && (arch === "aarch64" || arch === "arm64")) return "linux-arm64";
  if (os === "Darwin" && arch === "arm64") return "darwin-arm64";
  return undefined;
}

/** Quotes a string for `sh`. */
export function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Shell lines that end the terminal named board-engine (and nothing else)
 * through `$HC`: keep off, kill, remove.
 */
export const STOP_ENGINE = `"$HC" keep board-engine --off >/dev/null 2>&1
"$HC" kill board-engine >/dev/null 2>&1
"$HC" rm board-engine >/dev/null 2>&1
`;

/** Its times, in seconds. */
export interface StartScriptTimes {
  /** How long it waits for the engine to say it listens. */
  waitS?: number;
  /** With `--update`: how long the new engine has to record that it is healthy. */
  healthyS?: number;
  /** With `--update`: how long the running engine may still answer whoever asked for the update. */
  handoverS?: number;
}

/** How long the start script waits for the engine to say it listens, in seconds. */
export const START_WAIT_S = 30;
/**
 * How long a new engine has to record that it is healthy: the 3 minutes and
 * the 60 s of its probation (spec §4.6), and a little for its start.
 */
export const HEALTHY_WAIT_S = 255;
const HANDOVER_S = 2;

/**
 * The node's start script: ends the engine terminal an earlier start left
 * (after a reboot herdr-core has given it a shell, after an upgrade it runs
 * the old binary) and starts the engine as a kept terminal without a parent,
 * as `board engine start` does. Other terminals are left alone. It then
 * waits until the engine says it listens (and prints that line), or ends
 * (and prints its output, exiting with 1), as `board engine start` does: a
 * config error is never silent. An engine still starting after `waitS`
 * seconds is left to run, with a note and exit 0: the systemd unit runs this
 * script at boot, and a slow start must not mark it failed while the engine
 * keeps running. It is also how to restart the engine on the node after
 * changing its config.
 *
 * It is also the half of a self-update that outlives the engine (§4.6). The
 * engine runs it with `--update` once the new binary is in place: it then
 * starts that one and waits until it records in `update.json` that it is
 * healthy, else goes back to `board-engine.previous`. A start that finds a
 * switch nobody finished (a reboot in the middle) goes back too, except
 * `board engine install`'s (`--installed`), which just put a binary in place.
 * What needs more than a shell, the previous binary does (`--switch-back`,
 * packages/engine/update/switch-back.ts).
 */
export function startScript(hc: string, times: StartScriptTimes = {}): string {
  const waitS = times.waitS ?? START_WAIT_S;
  const healthyS = times.healthyS ?? HEALTHY_WAIT_S;
  const handoverS = times.handoverS ?? HANDOVER_S;
  return `#!/bin/sh
# Written by \`board engine install\` (spec §4.5), which replaces it on every
# install; the startup entry runs it at boot. Starts board-engine as a kept
# herdr-core terminal named board-engine, after ending the one an earlier
# start left (after a reboot it holds a shell, after an upgrade the old
# binary). Agent runs are other terminals and are left alone. Run it to
# restart the engine, for example after changing its config. It waits until
# the engine listens, or prints why it ended (exit 1); an engine still
# starting after ${waitS} s runs on (exit 0, with a note).
#
# The engine runs it with --update to switch to a newer binary (spec §4.6): it
# goes back to board-engine.previous unless the new engine is healthy in time.
# A start that finds a switch nobody finished goes back too. --installed is
# for board engine install, whose binary stays.
PATH="$HOME/.local/bin:$PATH"
export PATH
HC=${shQuote(hc)}
BIN="$HOME/${BIN}"
STATE="$HOME/${UPDATE_STATE}"

# A top-level string of update.json, which has each on a line of its own.
value() {
  sed -n 's/^  "'"$1"'": "\\([^"]*\\)",\\{0,1\\}$/\\1/p' "$STATE" 2>/dev/null | head -n 1
}
version_of() {
  "$1" --version 2>/dev/null | head -n 1 | cut -d ' ' -f 1
}
stop_engine() {
  ${STOP_ENGINE.trimEnd().replaceAll("\n", "\n  ")}
}
# The variable names the update rules this script follows.
run_engine() {
  "$HC" run --bg --keep --no-parent --name board-engine --label board.engine=1 --cwd "$HOME" -- env ${UPDATE_RULES_ENV}=${UPDATE_RULES} "$BIN" >/dev/null
}
engine_ended() {
  "$HC" ls --all --label board.engine=1 --json 2>/dev/null | grep -q '"state": *"finished"'
}
engine_live() {
  "$HC" ls --all --label board.engine=1 --json 2>/dev/null | grep -q '"state": *"live"' && ! engine_ended
}
output() {
  "$HC" read board-engine --lines 30 2>&1 | tail -n 30
}

# Goes back from the switch $1 ("<from> <to> <when>"), for the reason $2; $3 is
# "ran" when this script started the new engine.
switch_back() {
  from=\${1%% *}
  stop_engine
  if [ "$(version_of "$BIN.previous")" = "$from" ]; then
    mv -f "$BIN.previous" "$BIN" || return 1
  fi
  if [ "$(version_of "$BIN")" != "$from" ]; then
    echo "board-engine $from, which ran before the update, isn't there any more; starting the one that is" >&2
    "$BIN" --keep-switched
    return 0
  fi
  # The engine that just ended may hold the data folder a moment longer.
  tries=0
  until why=$(printf '%s\\n' "$2" | "$BIN" --switch-back "$1" $3 2>&1); do
    tries=$((tries + 1))
    if [ "$tries" -ge 10 ]; then
      printf '%s\\n' "$why" >&2
      echo "going back to board-engine $from failed; run this script again to retry" >&2
      return 1
    fi
    sleep 1
  done
  printf '%s\\n' "$why" >&2
}

# Starts the new engine and waits until it is healthy; else sets $reason, and
# $ran once it was started.
try_new() {
  ran=
  sleep ${handoverS}
  stop_engine
  if ! run_engine; then
    reason="herdr-core couldn't start it"
    return 1
  fi
  ran=ran
  i=0
  while [ "$i" -lt ${healthyS} ]; do
    sleep 1
    i=$((i + 1))
    if engine_ended; then
      reason="it ended: $(output)"
      return 1
    fi
    if [ "$(value switched)" = "$1" ] && engine_live; then return 0; fi
  done
  reason="it wasn't healthy within ${healthyS} s: $(output)"
  return 1
}

switching=$(value switching)
if [ "$1" = --update ]; then
  if [ -z "$switching" ]; then
    echo "$STATE has no update to finish" >&2
    exit 1
  fi
  if try_new "$switching"; then
    echo "board-engine was updated ($switching)"
    exit 0
  fi
  switch_back "$switching" "$reason" "$ran" || exit 1
else
  # An update's own run of this script must not go on next to this one.
  "$HC" keep ${UPDATE_TERMINAL_NAME} --off >/dev/null 2>&1
  "$HC" kill ${UPDATE_TERMINAL_NAME} >/dev/null 2>&1
  "$HC" rm ${UPDATE_TERMINAL_NAME} >/dev/null 2>&1
  switching=$(value switching)
  if [ -n "$switching" ]; then
    if [ "$1" = --installed ]; then
      "$BIN" --keep-switched
    else
      switch_back "$switching" "the update was cut short (a reboot, or a restart by hand) before the new engine was healthy" || exit 1
    fi
  fi
fi

stop_engine
run_engine || exit 1
i=0
while [ "$i" -lt ${waitS} ]; do
  out=$("$HC" read board-engine --lines 30 2>/dev/null)
  if printf '%s\\n' "$out" | grep -q 'listening on'; then
    printf '%s\\n' "$out" | grep 'listening on' | tail -n 1
    exit 0
  fi
  if engine_ended; then
    echo "board-engine ended:" >&2
    output >&2
    exit 1
  fi
  sleep 1
  i=$((i + 1))
done
if engine_ended; then
  echo "board-engine ended:" >&2
  output >&2
  exit 1
fi
echo "board-engine is still starting after ${waitS} s (it runs on; a large data folder takes longer); look at its terminal: hc read board-engine --lines 30" >&2
exit 0
`;
}

/**
 * The systemd user unit: runs the start script once at boot (lingering
 * starts the user's manager without a login). `KillMode=process` and
 * `RemainAfterExit` leave the herdr-core it may start running.
 */
export function systemdUnit(): string {
  return `# Written by \`board engine install\` (spec §4.5).
[Unit]
Description=Herdr board engine, as a kept herdr-core terminal

[Service]
Type=oneshot
RemainAfterExit=yes
KillMode=process
ExecStart=/bin/sh %h/${START_SCRIPT}

[Install]
WantedBy=default.target
`;
}

/** The launchd agent: runs the start script at login. */
export function launchdAgent(home: string): string {
  const script = xmlEscape(`${home}/${START_SCRIPT}`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by board engine install (spec §4.5). -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${script}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
</dict>
</plist>
`;
}

/** The global config `install` creates on a node without one (§12.1). */
export function nodeConfig(bind: string, channel: UpdateChannel): string {
  return (
    "# The board's global config (spec §12.1), written by board engine install.\n" +
    "# Every other setting has its default.\n" +
    `data_dir = ${JSON.stringify(CONFIG_DEFAULTS.data_dir)}\n` +
    `bind = ${JSON.stringify(bind)}\n\n` +
    "# Whether the engine installs newer releases by itself: stable or off (spec §4.6).\n" +
    `[update]\nchannel = ${JSON.stringify(channel)}\n`
  );
}

/** `--update`'s channel, if it was given. */
export function updateFlag(args: ParsedArgs): UpdateChannel | undefined {
  const given = args.strings.get("update");
  if (given === undefined) return undefined;
  const channel = UPDATE_CHANNELS.find((c) => c === given);
  if (!channel) {
    throw new UsageError(
      `--update ${JSON.stringify(given)} isn't a channel: ${UPDATE_CHANNELS.join(" or ")}`,
    );
  }
  return channel;
}

/**
 * The update channel of a node that gets its config now (§4.6): `--update`,
 * else the person's answer, else `off`, saying so.
 */
async function newNodeChannel(
  name: string,
  given: UpdateChannel | undefined,
  context: CliContext,
): Promise<UpdateChannel> {
  if (given !== undefined) return given;
  const ask = context.ask ?? (process.stdin.isTTY ? terminalAsk(context) : undefined);
  const answer = await ask?.(
    `Let the engine on ${name} install newer releases by itself, once their signature is ` +
      "checked (update channel stable)?",
  );
  if (answer === undefined) {
    // Said with --json too, on standard error.
    (context.json ? context.err : context.out)(
      `Update channel: off, since nobody could be asked; for stable, pass --update stable or set ` +
        `[update] channel in ~/${CONFIG} on ${name} later`,
    );
  }
  return answer ? "stable" : "off";
}

/** How long a script on the node may run, unless the call names another time. */
export const SH_TIMEOUT_MS = 60_000;

/**
 * Refuses a node name `ssh` and `scp` would read as an option (a leading
 * `-`, as in `-oProxyCommand=…`), or that is empty.
 */
export function checkNodeName(name: string, flag: string): void {
  if (name === "" || name.startsWith("-")) {
    throw new UsageError(
      `${flag} ${JSON.stringify(name)} isn't a node: name a host, user@host or a Host from ~/.ssh/config`,
    );
  }
}

/**
 * How a script runs: its time limit, and the step it is for progress
 * (progress.ts; a script for `sh` is named by its `what`).
 */
export interface RunOptions {
  timeoutMs?: number;
  step?: string;
  usualMs?: number;
  waitingFor?: string;
  /** A non-zero exit is an answer, not a failed step (ExecOptions.mayFail). */
  mayFail?: boolean;
}

/** Runs shell scripts on the node and copies files to it, over SSH. */
export class Node {
  constructor(
    readonly name: string,
    private readonly exec: Exec,
  ) {
    checkNodeName(name, "the node");
  }

  /** Runs `script` with the node's `sh`; returns what it printed. */
  async sh(script: string, what: string, options: RunOptions = {}): Promise<string> {
    const result = await this.run(script, { step: labelOf(what, this.name), ...options });
    if (result.code !== 0) throw new CliError(`${what} on ${this.name} failed: ${why(result)}`);
    return result.stdout;
  }

  run(script: string, options: RunOptions = {}): Promise<ExecResult> {
    return this.exec(["ssh", ...SSH_OPTIONS, this.name, "sh", "-s"], {
      ...options,
      input: script,
      timeoutMs: options.timeoutMs ?? SH_TIMEOUT_MS,
    });
  }

  /** Copies a local file to a path from the node's home folder. */
  async copy(local: string, path: string, step?: string): Promise<void> {
    const result = await this.exec(["scp", "-q", ...SSH_OPTIONS, local, `${this.name}:${path}`], {
      timeoutMs: 600_000,
      ...(step ? { step } : {}),
    });
    if (result.code !== 0) {
      throw new CliError(`copying ${local} to ${this.name} failed: ${why(result)}`);
    }
  }
}

export function why(result: ExecResult): string {
  const text = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-5).join("\n");
  return text || `exit code ${result.code}`;
}

const PROBE = `echo "hc_on_path=$(command -v hc || true)"
PATH="$HOME/.local/bin:$PATH"
echo "home=$HOME"
echo "os=$(uname -s)"
echo "arch=$(uname -m)"
echo "hc=$(command -v hc || true)"
echo "git=$(command -v git || true)"
if [ "$(uname -s)" = Linux ]; then
  echo "linger=$(loginctl show-user "$(id -un)" --property=Linger --value 2>/dev/null || true)"
fi
f="$HOME/${BIN}"
if [ -f "$f" ]; then
  echo "engine_sha256=$( (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f") | cut -d' ' -f1)"
fi
if [ -f "$HOME/${CONFIG}" ]; then echo "config=yes"; else echo "config=no"; fi
`;

async function probe(node: Node): Promise<NodeFacts> {
  const result = await node.run(PROBE, { step: `Logging in to ${node.name}` });
  if (result.code !== 0) {
    throw new CliError(
      `can't run commands on ${node.name} over SSH: ${why(result)}\n` +
        `board engine install logs in with a key (for example: ssh-copy-id ${node.name}).`,
    );
  }
  const facts = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) facts.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  const home = facts.get("home") ?? "";
  if (!home.startsWith("/")) throw new CliError(`${node.name} didn't say its home folder`);
  return {
    home,
    os: facts.get("os") ?? "",
    arch: facts.get("arch") ?? "",
    hc: facts.get("hc") ?? "",
    hcOnPath: facts.get("hc_on_path") ?? "",
    git: facts.get("git") ?? "",
    linger: facts.get("linger") ?? "",
    engineSha256: facts.get("engine_sha256") ?? "",
    configExists: facts.get("config") === "yes",
  };
}

export async function engineInstall(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {
    on: "string",
    bin: "path",
    bind: "string",
    url: "string",
    update: "string",
  });
  positionals(args, [], INSTALL_USAGE);
  const name = args.strings.get("on");
  if (!name) throw new UsageError(`engine install needs --on <node>\n\n${INSTALL_USAGE}`);
  checkNodeName(name, "--on");
  const say = sayFor(context);
  const prepared = await prepareNode(name, args, context, say);
  const engine = await startOnNode(prepared, context, say, { restart: false });
  const local = await connectClient(context, prepared, engine.token, say);
  if (context.json) {
    context.out(JSON.stringify({ ...installSummary(prepared, engine, local) }));
  }
  return 0;
}

/** Prints progress unless `--json` was given. */
export function sayFor(context: CliContext): (text: string) => void {
  return (text) => {
    if (!context.json) context.out(text);
  };
}

/** What {@link prepareNode} found and did on the node. */
export interface PreparedNode {
  node: Node;
  facts: NodeFacts;
  target: EngineTarget;
  /** The installed engine's version. */
  version: string;
  binaryChanged: boolean;
  /** Whether the start script there was another one, or none. */
  scriptChanged: boolean;
  /** The node's global config. */
  global: GlobalConfig;
  /** The engine's address from this machine. */
  url: string;
  /** The startup entry, from the node's home folder. */
  startup: string;
}

/**
 * Steps 1 to 4: checks the node, installs the binary, creates the node's
 * config if it is missing, and writes the start script and startup entry.
 * Starts nothing.
 */
export async function prepareNode(
  name: string,
  args: ParsedArgs,
  context: CliContext,
  say: (text: string) => void,
): Promise<PreparedNode> {
  const node = new Node(name, execFor(context, spawnExec));
  const update = updateFlag(args);
  const bind = args.strings.get("bind");

  // 1. The node.
  const facts = await probe(node);
  const target = targetFor(facts.os, facts.arch);
  if (!target) {
    throw new CliError(
      `${name} is ${facts.os} on ${facts.arch}; the engine is built for Linux x64, ` +
        "Linux arm64 and macOS arm64",
    );
  }
  if (!facts.hc) {
    throw new CliError(
      `herdr-core isn't installed on ${name} (no hc on the PATH there); install it first`,
    );
  }
  if (facts.os === "Linux" && facts.linger !== "yes") {
    throw new CliError(
      `${name} ends a user's programs when they log out (systemd lingering is off), which ` +
        `would stop the engine; turn it on there with: sudo loginctl enable-linger $(id -un)`,
    );
  }
  say(`${name}: ${target}, herdr-core at ${facts.hc}`);
  const pathNote = sshPathNote(name, facts);
  if (pathNote) say(`Note: ${pathNote}`);
  if (args.strings.get("bin") === undefined && isCompiled(context)) {
    throw new CliError(needsBin(name, target));
  }

  // The config and the engine's address, before anything there is changed.
  const checked = await nodeGlobalConfig(node, facts, bind, update, { write: false });
  const url = await addressFromHere(name, checked.global, args.strings.get("url"), context, say);
  // Asked before the long steps.
  const channel = facts.configExists ? update : await newNodeChannel(name, update, context);

  // 2. The binary; one compiled here is removed once it is on the node.
  const { bin, outdir } = await engineBinary(args, context, target);
  let version: string;
  let binaryChanged: boolean;
  try {
    ({ version, binaryChanged } = await installBinary(node, facts, target, bin, say));
  } finally {
    if (outdir) await rm(outdir, { recursive: true, force: true });
  }

  // 3. The node's config.
  // Read again to write it: a person may have edited it while the binary was compiled.
  const { global, channelSet } =
    facts.configExists && !checked.channelSet
      ? checked
      : await nodeGlobalConfig(node, facts, bind, channel, { write: true });
  const shown = global.update?.channel ?? CONFIG_DEFAULTS.update.channel;
  if (!facts.configExists) say(`Created ~/${CONFIG} on ${name} (update channel ${shown})`);
  else if (channelSet) say(`Set the update channel to ${shown} in ~/${CONFIG} on ${name}`);
  say(agentsNote(name, global));

  // 4. Start script and startup entry.
  const startup = facts.os === "Darwin" ? LAUNCHD_AGENT : SYSTEMD_UNIT;
  const wrote = await node.sh(startupFiles(facts), "writing the start script and startup entry");
  const scriptChanged = wrote.includes(SCRIPT_CHANGED);
  say(
    facts.os === "Darwin"
      ? `Startup entry: ~/${startup} (a launchd agent; it runs at login, so keep ${name} logged in)`
      : `Startup entry: ~/${startup} (a systemd user unit, enabled)`,
  );
  return {
    node,
    facts,
    target,
    version,
    binaryChanged,
    scriptChanged,
    global,
    url,
    startup: `~/${startup}`,
  };
}

/**
 * `hc` found in `~/.local/bin` but not on the `PATH` of a non-interactive SSH
 * shell (Ubuntu adds `~/.local/bin` in `.profile`, for login shells only, and
 * its `.bashrc` returns early without a terminal): what to do about it, or
 * `undefined` when there is nothing to do. Install adds `~/.local/bin`
 * itself, so this is a note, not an error.
 */
export function sshPathNote(name: string, facts: NodeFacts): string | undefined {
  if (facts.hcOnPath !== "" || !facts.hc.startsWith(`${facts.home}/.local/bin/`)) return undefined;
  return (
    `a non-interactive SSH shell on ${name} doesn't find hc (it is in ~/.local/bin, which ` +
    "is on the PATH of login shells only). This install and the start script add it " +
    `themselves; for commands such as ssh ${name} hc ls, put this line at the top of ` +
    `~/.bashrc there, above the line that returns early for non-interactive shells:\n` +
    `  export PATH="$HOME/.local/bin:$PATH"`
  );
}

/**
 * Where agent runs go with the node's config: the default node. An engine
 * whose control node isn't a worker needs `default_node` set to a worker
 * (the engine refuses to start otherwise), so the line says how to make the
 * node control-only.
 */
export function agentsNote(name: string, global: GlobalConfig): string {
  const defaultNode = global.default_node ?? CONFIG_DEFAULTS.default_node;
  const control = Object.entries(global.nodes ?? {}).find(([, n]) => n.roles.includes("control"));
  const onControl = defaultNode === SELF_NODE || defaultNode === control?.[0];
  if (!onControl) return `Agent runs go to ${defaultNode} (default_node), not to ${name}`;
  return (
    `Agent runs go to ${name} itself (default_node = ${JSON.stringify(defaultNode)}). To keep ` +
    `them off it, in ~/${CONFIG} there set [nodes.${control?.[0] ?? SELF_NODE}] roles = ` +
    `["control"], add a worker and set default_node to it, then run ~/${START_SCRIPT} there`
  );
}

/**
 * Copies `bin` to the node unless the same binary is there, trying it there
 * before it replaces the old one. Returns the installed engine's version.
 */
async function installBinary(
  node: Node,
  facts: NodeFacts,
  target: EngineTarget,
  bin: string,
  say: (text: string) => void,
): Promise<{ version: string; binaryChanged: boolean }> {
  const name = node.name;
  const binSha256 = createHash("sha256")
    .update(await readFile(bin))
    .digest("hex");
  let version: string;
  const binaryChanged = binSha256 !== facts.engineSha256;
  if (binaryChanged) {
    await node.sh(`mkdir -p "$HOME/.local/bin"\nrm -f "$HOME/${BIN}.new"\n`, "making ~/.local/bin");
    await node.copy(bin, `${BIN}.new`, `Copying board-engine to ${name}`);
    // Tried before it replaces the old: a binary for another platform fails here.
    const tried = await node.run(`chmod 755 "$HOME/${BIN}.new"\n"$HOME/${BIN}.new" --version\n`, {
      step: `Trying the new board-engine on ${name}`,
    });
    if (tried.code !== 0) {
      await node.run(`rm -f "$HOME/${BIN}.new"\n`);
      throw new CliError(`${bin} doesn't run on ${name} (${target}): ${why(tried)}`);
    }
    version = versionOfOutput(tried.stdout);
    // A running engine keeps the file it started from.
    await node.sh(`mv -f "$HOME/${BIN}.new" "$HOME/${BIN}"\n`, "replacing the engine binary");
    say(`${facts.engineSha256 ? "Replaced" : "Copied"} ~/${BIN} on ${name} (version ${version})`);
  } else {
    version = versionOfOutput(await node.sh(`"$HOME/${BIN}" --version\n`, "running board-engine"));
    say(`~/${BIN} on ${name} is this binary already (version ${version})`);
  }
  return { version, binaryChanged };
}

/** What {@link startOnNode} did. */
export interface NodeEngine {
  token: string;
  engine: "started" | "restarted" | "running";
}

/**
 * Step 5: starts (or restarts) the engine on the node unless the same
 * version answers already and `restart` is false, and waits until it
 * answers. Only the engine's own terminal is touched.
 */
export async function startOnNode(
  prepared: PreparedNode,
  context: CliContext,
  say: (text: string) => void,
  options: { restart: boolean },
): Promise<NodeEngine> {
  const { node, url, version } = prepared;
  const fetcher = context.fetch ?? fetch;
  let token = await remoteToken(node);
  const answering = token
    ? await progressFor(context).step(
        `Asking the engine at ${url} which version runs`,
        () => health(fetcher, url, token as string),
        { usualMs: 2_000, waitingFor: `the engine at ${url} to answer` },
      )
    : undefined;
  // An engine that runs since before its start script changed was started by
  // the old one, which may not let it update itself (§4.6).
  const restart =
    options.restart ||
    prepared.binaryChanged ||
    prepared.scriptChanged ||
    answering?.version !== version;
  if (restart) {
    // The script waits until the engine listens, or says why it ended.
    const started = await node.run(`sh "$HOME/${START_SCRIPT}" --installed\n`, {
      timeoutMs: SH_TIMEOUT_MS + START_WAIT_S * 1000,
      step: `${answering ? "Restarting" : "Starting"} board-engine on ${node.name}`,
      usualMs: 20_000,
      waitingFor: `board-engine on ${node.name} to say it listens`,
    });
    if (started.code !== 0) {
      const text = started.stderr.trim() || started.stdout.trim() || `exit code ${started.code}`;
      throw new CliError(
        text.startsWith("board-engine ")
          ? `board-engine on ${node.name} ${text.slice("board-engine ".length)}`
          : `starting board-engine on ${node.name} failed: ${text}`,
      );
    }
    token = await progressFor(context).step(
      `Waiting for board-engine on ${node.name} to answer at ${url}`,
      () => waitUntilUp(context, prepared),
      { usualMs: 10_000, waitingFor: `an answer from ${url}` },
    );
    say(
      `${answering ? "Restarted" : "Started"} board-engine ${version} on ${node.name}, answering at ${url}`,
    );
  } else {
    say(`board-engine ${version} is running on ${node.name}, answering at ${url}`);
  }
  if (!token) throw new CliError(`can't read ~/${TOKEN} on ${node.name}`);
  return { token, engine: restart ? (answering ? "restarted" : "started") : "running" };
}

/** Step 6: the token and `client.toml` on this machine. */
export async function connectClient(
  context: CliContext,
  prepared: PreparedNode,
  token: string,
  say: (text: string) => void,
): Promise<ClientFiles> {
  const local = await writeClientFiles(context, prepared.node.name, prepared.url, token);
  if (local.tokenChanged) {
    say(`Human token (shown once; kept in ${local.tokenPath}):\n  ${token}`);
  }
  say(`${local.clientChanged ? "Wrote" : "Kept"} ${local.clientPath} (url = ${prepared.url})`);
  return local;
}

/** The `--json` answer of `install`, which `move` extends. */
export function installSummary(
  prepared: PreparedNode,
  engine: NodeEngine,
  local: ClientFiles,
): Record<string, unknown> {
  return {
    node: prepared.node.name,
    target: prepared.target,
    version: prepared.version,
    binary: prepared.binaryChanged
      ? prepared.facts.engineSha256
        ? "replaced"
        : "copied"
      : "unchanged",
    config: prepared.facts.configExists ? "kept" : "created",
    update: prepared.global.update?.channel ?? CONFIG_DEFAULTS.update.channel,
    startup: prepared.startup,
    engine: engine.engine,
    url: prepared.url,
    token: local.tokenChanged ? engine.token : null,
    token_file: local.tokenPath,
    client_config: local.clientChanged ? "written" : "kept",
  };
}

/** Why a compiled `board` can't install an engine without `--bin`, and what to do. */
export function needsBin(node: string, target?: EngineTarget): string {
  return (
    `this board is a compiled binary without a checkout, so it can't make board-engine for ${node}` +
    `${target ? ` (${target})` : ""}; give it one with --bin: the board-engine-${target ?? "<platform>"} ` +
    "binary of a release, or one from bun run build:binaries"
  );
}

/**
 * The binary to install: `--bin`, else one compiled from this checkout for
 * the target into `outdir`, a temporary folder the caller removes.
 */
async function engineBinary(
  args: ParsedArgs,
  context: CliContext,
  target: EngineTarget,
): Promise<{ bin: string; outdir?: string }> {
  const given = args.strings.get("bin");
  if (given !== undefined) return { bin: resolve(context.cwd, expandHome(given, context.home)) };
  const outdir = await mkdtemp(join(tmpdir(), "board-engine-"));
  try {
    const bin = await progressFor(context).step(
      `Compiling board-engine ${ENGINE_VERSION} for ${target}`,
      () => compileEngine(target, outdir, context.spawnBuild),
      { usualMs: 120_000, waitingFor: "bun build" },
    );
    return { bin, outdir };
  } catch (error) {
    await rm(outdir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Compiles the engine for `target` into `outdir` (packages/engine/build.ts).
 * `bun build`'s own output is kept, not printed: the step's spinner owns
 * the terminal, and stdout stays the answer (`--json`). A failed build
 * shows it in its error.
 */
export async function compileEngine(
  target: EngineTarget,
  outdir: string,
  spawn?: BuildOptions["spawn"],
): Promise<string> {
  const { build } = await import("@herdr-board/engine/build");
  const [path] = await build({
    version: ENGINE_VERSION,
    targets: [target],
    outdir,
    progress: "capture",
    ...(spawn ? { spawn } : {}),
  });
  if (!path) throw new CliError(`compiling board-engine for ${target} gave no binary`);
  return path;
}

/**
 * Reads the node's config, or creates it with `--bind` and the update
 * channel. A config that names a channel keeps it, and another `channel` is
 * refused; one that names none (from before §4.6) is `off`, and gets
 * `channel` only when the person asked for another (`channelSet`). Without
 * `write` it only checks: it refuses the same and returns the same, and
 * changes nothing on the node.
 */
async function nodeGlobalConfig(
  node: Node,
  facts: NodeFacts,
  bind: string | undefined,
  channel: UpdateChannel | undefined,
  options: { write: boolean },
): Promise<{ global: GlobalConfig; channelSet: boolean }> {
  let text: string;
  if (facts.configExists) {
    text = await node.sh(`cat "$HOME/${CONFIG}"\n`, `reading ~/${CONFIG}`);
  } else {
    if (bind === undefined) {
      throw new CliError(
        `${node.name} has no ~/${CONFIG}; name the address the engine listens on there with ` +
          "--bind (for example its Tailscale address, --bind 100.64.0.5:7317)",
      );
    }
    try {
      // Without TLS: a config that sets it is written by hand first.
      resolveBind(bind, { tls: false });
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error));
    }
    text = nodeConfig(bind, channel ?? CONFIG_DEFAULTS.update.channel);
    if (options.write) {
      // Created only if it is still missing.
      await node.sh(
        `mkdir -p "$HOME/.config/herdr-board"\n` +
          `[ -f "$HOME/${CONFIG}" ] || cat > "$HOME/${CONFIG}" <<'BOARD_EOF'\n${text}BOARD_EOF\n`,
        `creating ~/${CONFIG}`,
      );
    }
  }
  const parsed = parseGlobalConfig(text);
  if (!parsed.ok) {
    const issues = parsed.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
    throw new CliError(`~/${CONFIG} on ${node.name}: ${issues.join("; ")}`);
  }
  // Running the same command again works: a --bind equal to the config's is
  // taken; only a different one is refused.
  const configured = parsed.value.bind ?? CONFIG_DEFAULTS.bind;
  if (facts.configExists && bind !== undefined && bind !== configured) {
    throw new CliError(
      `~/${CONFIG} on ${node.name} exists already with bind = ${JSON.stringify(configured)}; ` +
        "set bind in it instead of --bind",
    );
  }
  const global = parsed.value;
  if (!facts.configExists || channel === undefined) return { global, channelSet: false };
  const current = global.update?.channel;
  if (channel === (current ?? CONFIG_DEFAULTS.update.channel)) return { global, channelSet: false };
  if (current !== undefined) {
    throw new CliError(
      `~/${CONFIG} on ${node.name} exists already with [update] channel = ` +
        `${JSON.stringify(current)}; change it there instead of --update`,
    );
  }
  const wanted: GlobalConfig = { ...global, update: { ...global.update, channel } };
  const edited = editTomlReport(text, wanted);
  if (edited.rewritten) {
    throw new CliError(
      `can't add the update channel to ~/${CONFIG} on ${node.name} without rewriting the file; ` +
        `set channel = ${JSON.stringify(channel)} under [update] there instead of --update`,
    );
  }
  if (!options.write) return { global: wanted, channelSet: true };
  // Written through the file, so a link and its permissions stay.
  await node.sh(
    `set -e\nf="$HOME/${CONFIG}"\n(umask 077; printf %s ${shQuote(edited.text)} > "$f.new")\n` +
      `cat "$f.new" > "$f"\nrm -f "$f.new"\n`,
    `setting the update channel in ~/${CONFIG}`,
  );
  return { global: wanted, channelSet: true };
}

/**
 * {@link clientUrl} with the address `client.toml` has for an engine on
 * `node`; says so when that is the one used.
 */
async function addressFromHere(
  node: string,
  global: GlobalConfig,
  given: string | undefined,
  context: CliContext,
  say: (text: string) => void,
): Promise<string> {
  const path = join(context.configDir, "client.toml");
  const text = await readOptional(path);
  const client = text !== undefined && clientNode(text) === node ? parseClientConfig(text) : null;
  const known = client?.ok ? client.value.url : undefined;
  const url = clientUrl(node, global, given, known);
  if (given === undefined && global.public_url === undefined && listensOnLoopback(global)) {
    say(`The engine on ${node} is reached at ${url}, as ${path} says`);
  }
  return url;
}

/** An engine's address as the client uses it; refuses one that isn't `http(s)://host:port`. */
function originOf(address: string): string {
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    throw new CliError(`${address} isn't a URL`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new CliError(`${address} must be http(s)://host:port, without a path`);
  }
  return parsed.origin;
}

/** Whether the engine's `bind` is a loopback address, which other machines reach only through a tunnel. */
function listensOnLoopback(global: GlobalConfig): boolean {
  try {
    return (
      resolveBind(global.bind ?? CONFIG_DEFAULTS.bind, {
        allowPublicBind: global.allow_public_bind ?? false,
        tls: Boolean(global.tls_cert && global.tls_key),
      }).scope === "loopback"
    );
  } catch {
    return false;
  }
}

/**
 * The engine's address from this machine: `--url`, else `public_url`, else
 * `bind`. A loopback `bind` can't be reached from here as it is: then
 * `known`, the address this machine reaches that node's engine at already
 * (through its tunnel), and without one it is refused.
 */
export function clientUrl(
  node: string,
  global: GlobalConfig,
  given: string | undefined,
  known?: string,
): string {
  const explicit = given ?? global.public_url;
  if (explicit !== undefined) return originOf(explicit);
  if (known !== undefined && listensOnLoopback(global)) return originOf(known);
  const bind = global.bind ?? CONFIG_DEFAULTS.bind;
  // The TLS files are the node's: the engine there checks them.
  const https = Boolean(global.tls_cert && global.tls_key);
  let host: string;
  let port: number;
  try {
    const address = resolveBind(bind, {
      allowPublicBind: global.allow_public_bind ?? false,
      tls: https,
    });
    host = address.hostname;
    port = address.port;
    if (address.scope === "loopback") throw new Error("loopback");
  } catch {
    throw new CliError(
      `the engine on ${node} listens on ${bind}, which this machine can't reach as it is; ` +
        "name its address from here with --url (or set public_url in its config)",
    );
  }
  if (host === "0.0.0.0" || host === "::") {
    throw new CliError(
      `the engine on ${node} listens on every address (${bind}); name the one to use from ` +
        "here with --url (or set public_url in its config)",
    );
  }
  const shown = host.includes(":") ? `[${host}]` : host;
  return `${https ? "https" : "http"}://${shown}:${port}`;
}

/** What {@link startupFiles} prints when the start script there was another one. */
const SCRIPT_CHANGED = "start-script-changed";

function startupFiles(facts: NodeFacts): string {
  const lines = [
    "set -e",
    `mkdir -p "$HOME/.local/bin"`,
    `cat > "$HOME/${START_SCRIPT}.new" <<'BOARD_EOF'`,
    `${startScript(facts.hc)}BOARD_EOF`,
    `chmod 755 "$HOME/${START_SCRIPT}.new"`,
    `cmp -s "$HOME/${START_SCRIPT}.new" "$HOME/${START_SCRIPT}" || echo ${SCRIPT_CHANGED}`,
    `mv -f "$HOME/${START_SCRIPT}.new" "$HOME/${START_SCRIPT}"`,
  ];
  if (facts.os === "Darwin") {
    lines.push(
      `mkdir -p "$HOME/Library/LaunchAgents"`,
      `cat > "$HOME/${LAUNCHD_AGENT}" <<'BOARD_EOF'`,
      `${launchdAgent(facts.home)}BOARD_EOF`,
    );
  } else {
    // Enabled as `systemctl --user enable` would, which also works while
    // this login has no user manager to talk to.
    lines.push(
      `mkdir -p "$HOME/.config/systemd/user/default.target.wants"`,
      `cat > "$HOME/${SYSTEMD_UNIT}" <<'BOARD_EOF'`,
      `${systemdUnit()}BOARD_EOF`,
      `ln -sf ../board-engine.service "$HOME/${SYSTEMD_WANTS}"`,
      "systemctl --user daemon-reload >/dev/null 2>&1 || true",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The node's human token, once the engine has written it. */
async function remoteToken(node: Node): Promise<string | undefined> {
  const result = await node.run(`cat "$HOME/${TOKEN}" 2>/dev/null || true\n`, {
    step: `Reading the engine's token on ${node.name}`,
  });
  const token = result.code === 0 ? result.stdout.trim() : "";
  return token === "" ? undefined : token;
}

/** How long an engine's health may take to answer before it counts as not answering. */
export const HEALTH_TIMEOUT_MS = 10_000;

async function health(
  fetcher: typeof fetch,
  url: string,
  token: string,
): Promise<Health | undefined> {
  try {
    const response = await fetcher(`${url}/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return response.ok ? ((await response.json()) as Health) : undefined;
  } catch (error) {
    throwIfUntrusted(error, url);
    return undefined;
  }
}

/** TLS errors that say this machine doesn't trust the engine's certificate. */
const CERTIFICATE_ERRORS = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/**
 * A certificate this machine doesn't trust is an error at once, not a wait
 * until the start times out: the board's other commands and the mods check
 * it too, so a `client.toml` with this address wouldn't work. The token is
 * never sent to an engine whose certificate isn't trusted.
 */
export function throwIfUntrusted(error: unknown, url: string): void {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !CERTIFICATE_ERRORS.has(code)) return;
  throw new CliError(
    `the engine at ${url} answers with a certificate this machine doesn't trust (${code}); ` +
      "name the address its certificate is for with --url (or public_url in the node's " +
      "config), or give the engine a certificate this machine trusts (for example from " +
      "tailscale cert)",
  );
}

/**
 * Waits until the engine answers at `url` with `version`, or its terminal
 * ends (then its output is the error). Returns the human token.
 */
async function waitUntilUp(context: CliContext, prepared: PreparedNode): Promise<string> {
  const { node, url, version, global } = prepared;
  const { hc } = prepared.facts;
  const fetcher = context.fetch ?? fetch;
  const timeout = context.startTimeoutMs ?? DEFAULT_WAIT_MS;
  const poll = context.startPollMs ?? DEFAULT_POLL_MS;
  const until = Date.now() + timeout;
  let token: string | undefined;
  let last = "";
  /** Whether the last try got no answer at all (refused, reset, timed out). */
  let unreachable = false;
  for (;;) {
    unreachable = false;
    token ??= await remoteToken(node);
    if (token) {
      try {
        const response = await fetcher(`${url}/v1/health`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (response.ok) {
          const answer = (await response.json()) as Health;
          if (answer.version === version) return token;
          last = `version ${answer.version} answers`;
        } else {
          last = `HTTP ${response.status}`;
        }
      } catch (error) {
        throwIfUntrusted(error, url);
        last = error instanceof Error ? error.message : String(error);
        unreachable = true;
      }
    } else {
      last = `no ~/${TOKEN} yet`;
    }
    const ended = await engineEnded(node, hc);
    if (ended !== undefined) {
      throw new CliError(`board-engine on ${node.name} ended${ended ? `:\n${ended}` : ""}`);
    }
    if (Date.now() >= until) {
      const local = unreachable ? await answersOnNode(node, global) : undefined;
      const bindOnly = local === undefined ? undefined : bindExcludes(global, url);
      if (local !== undefined && bindOnly !== undefined) {
        throw new CliError(
          `board-engine runs on ${node.name} and answers there at ${local}, but not at ${url} ` +
            `from this machine (${last}): it listens only on its bind address, ${bindOnly}, ` +
            `so it never answers at ${new URL(url).hostname}. Set bind in ~/${CONFIG} on ` +
            `${node.name} to the address this machine reaches it at (or name ${bindOnly} ` +
            "with --url), then run the install again.",
        );
      }
      if (local !== undefined) {
        throw new CliError(
          `board-engine runs on ${node.name} and answers there at ${local}, but not at ${url} ` +
            `from this machine (${last}): the way here is the problem, not the engine. Through ` +
            "an SSH tunnel, forward to exactly the address the key's permitopen names " +
            "(127.0.0.1, not localhost) and check the tunnel is up; otherwise check the network " +
            `or firewall between this machine and ${node.name}, or name another address with --url.`,
        );
      }
      throw new CliError(
        `board-engine on ${node.name} didn't answer at ${url} within ` +
          `${Math.round(timeout / 1000)} s (${last}); look at its terminal there ` +
          "(hc read board-engine --lines 30)",
      );
    }
    await Bun.sleep(poll);
  }
}

/**
 * The engine's bind host when it can't answer at `url` because of it: the
 * bind names one address (not `0.0.0.0` or `::`) and `url` names another IP
 * address that isn't loopback. Loopback is this machine's end of an SSH
 * tunnel, and a host name may resolve to the bind address, so neither is
 * blamed on the bind.
 */
export function bindExcludes(global: GlobalConfig, url: string): string | undefined {
  let bindHost: string;
  try {
    bindHost = resolveBind(global.bind ?? CONFIG_DEFAULTS.bind, {
      allowPublicBind: global.allow_public_bind ?? false,
      tls: Boolean(global.tls_cert && global.tls_key),
    }).hostname;
  } catch {
    return undefined;
  }
  if (bindHost === "0.0.0.0" || bindHost === "::") return undefined;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) === 0 || isLoopback(host) || host === bindHost) return undefined;
  return bindHost;
}

function isLoopback(host: string): boolean {
  return host === "::1" || /^127\./.test(host);
}

/**
 * The engine's address on the node itself, from its `bind` (`0.0.0.0` and
 * `::` as loopback); `undefined` for a bind the engine would refuse.
 */
export function nodeLocalUrl(global: GlobalConfig): string | undefined {
  const https = Boolean(global.tls_cert && global.tls_key);
  try {
    const address = resolveBind(global.bind ?? CONFIG_DEFAULTS.bind, {
      allowPublicBind: global.allow_public_bind ?? false,
      tls: https,
    });
    const host =
      address.hostname === "0.0.0.0"
        ? "127.0.0.1"
        : address.hostname === "::"
          ? "::1"
          : address.hostname;
    return `${https ? "https" : "http"}://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
  } catch {
    return undefined;
  }
}

/**
 * Asks the engine for its health on the node itself, over SSH, with `curl`
 * or `wget` there: any HTTP answer (a 401 without the token, too) means it
 * listens. Returns the address it answered at, or `undefined` when it didn't
 * or the node has neither program.
 */
async function answersOnNode(node: Node, global: GlobalConfig): Promise<string | undefined> {
  const local = nodeLocalUrl(global);
  if (local === undefined) return undefined;
  const health = shQuote(`${local}/v1/health`);
  const result = await node.run(
    `if command -v curl >/dev/null 2>&1; then
  code=$(curl -s -k -o /dev/null -w '%{http_code}' --max-time 5 ${health} 2>/dev/null)
  case "$code" in ""|000) echo no ;; *) echo yes ;; esac
elif command -v wget >/dev/null 2>&1; then
  wget -q -O /dev/null -T 5 --no-check-certificate ${health} >/dev/null 2>&1
  case $? in 0|6|8) echo yes ;; *) echo no ;; esac
else
  echo unknown
fi
`,
    { timeoutMs: 20_000, step: `Asking the engine on ${node.name} at ${local}` },
  );
  return result.code === 0 && result.stdout.trim() === "yes" ? local : undefined;
}

/** The engine terminal's output if it has ended; `undefined` while it runs. */
async function engineEnded(node: Node, hc: string): Promise<string | undefined> {
  const listed = await node.run(`${shQuote(hc)} ls --all --label board.engine=1 --json\n`, {
    mayFail: true,
  });
  if (listed.code !== 0) return undefined;
  let terminals: { address?: string; name?: string; state?: string }[];
  try {
    terminals = (JSON.parse(listed.stdout) as { terminals?: typeof terminals }).terminals ?? [];
  } catch {
    return undefined;
  }
  const engine = terminals.filter((t) => t.name === "board-engine");
  if (engine.some((t) => t.state !== "finished")) return undefined;
  const address = engine.at(-1)?.address;
  if (!address) return "";
  const read = await node.run(
    `${shQuote(hc)} read ${shQuote(address)} --lines 30 2>&1 | tail -n 30\n`,
  );
  return read.stdout.trim();
}

/** The first line of a `client.toml` install or move wrote, before the node's name. */
export const CLIENT_HEADER = "# Written by board engine install --on ";

/** The node a `client.toml` names in its {@link CLIENT_HEADER}, if install or move wrote it. */
export function clientNode(text: string): string | undefined {
  const first = text.split("\n", 1)[0] ?? "";
  if (!first.startsWith(CLIENT_HEADER)) return undefined;
  const node = first.slice(CLIENT_HEADER.length).split(" ", 1)[0];
  return node === "" ? undefined : node;
}

/** The token file and `client.toml` on this machine, and whether they changed. */
export interface ClientFiles {
  tokenPath: string;
  tokenChanged: boolean;
  clientPath: string;
  clientChanged: boolean;
}

/** Writes the token file and `client.toml` on this machine where they differ. */
async function writeClientFiles(
  context: CliContext,
  node: string,
  url: string,
  token: string,
): Promise<ClientFiles> {
  await mkdir(context.configDir, { recursive: true });
  const tokenPath = join(context.configDir, `${node.replace(/[^A-Za-z0-9._-]/g, "_")}.token`);
  const tokenChanged = (await readOptional(tokenPath))?.trim() !== token;
  if (tokenChanged) await writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
  // `mode` applies only when the file is created: one already there, with
  // looser permissions, is made the user's alone too.
  await chmod(tokenPath, 0o600);
  const fromHome = relative(context.home, tokenPath);
  const tokenFile = fromHome.startsWith("..") || fromHome === "" ? tokenPath : `~/${fromHome}`;
  const clientPath = join(context.configDir, "client.toml");
  const client =
    `${CLIENT_HEADER}${node} (spec §4.5, §12.4).\n` +
    `url = ${JSON.stringify(url)}\n` +
    `token_file = ${JSON.stringify(tokenFile)}\n`;
  const clientChanged = (await readOptional(clientPath)) !== client;
  if (clientChanged) await writeFile(clientPath, client);
  return { tokenPath, tokenChanged, clientPath, clientChanged };
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function xmlEscape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
