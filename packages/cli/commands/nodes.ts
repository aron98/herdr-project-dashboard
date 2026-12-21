/**
 * `board nodes connect` (§7.10): sets up the native path from this machine to
 * the workers, so the Herdr app here shows their agents like local ones.
 *
 * 1. Checks that this machine logs in to the control node with a key:
 *    herdr-core can't use connections that ask for a password (spike S6).
 * 2. For each worker this machine's herdr-core doesn't know yet, finds out
 *    whether it reaches the worker directly; if not, it needs an SSH config
 *    entry that jumps through the control node (`ProxyJump`).
 * 3. Prints the entries, and adds them to `~/.ssh/config` only if the person
 *    agrees. It never changes the file without asking.
 * 4. Runs `hc machine add` for each worker after the person agrees.
 */
import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { addMachine, HcRuntime, type NodeRuntime, Topology } from "@herdr-board/engine";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext, Exec } from "../context.ts";
import { execFor } from "../progress.ts";
import { terminalAsk } from "./mods.ts";
import { nodesAdd } from "./nodes-add.ts";
import { nodesCheck } from "./nodes-check.ts";
import { nodesSetup } from "./nodes-setup.ts";

export const NODES_USAGE = `Usage: board nodes add <name> (--ssh <target> | --tunnel) [options]
       board nodes check [--worktree-root <path>] [--agent <command>]… [--trust]
       board nodes connect [--jump <host>]
       board nodes setup --on <host> [--bin <path>]

add adds a worker, guided: see board nodes add --help.
check looks at what this machine's agents lack: see board nodes check --help.
setup gets a worker ready for agent runs: see board nodes setup --help.

connect lets the Herdr app on this machine show the agents on the workers: checks
that this machine logs in to the control node with an SSH key, prints the
SSH config entries the workers need (with ProxyJump through the control
node where this machine can't reach them directly), adds them to
~/.ssh/config if you agree, and runs hc machine add for each worker if you
agree.

--jump  How SSH reaches the control node (a host, user@host or a Host from
        ~/.ssh/config); default: the host of the engine's URL.`;

/** What `GET /v1/nodes` says about a node, as far as this command needs it. */
interface NodeInfo {
  node: string;
  roles: string[];
  ssh: { host: string; target: string; via: boolean } | null;
}

/** What one worker needs. */
export interface WorkerPlan {
  node: string;
  /** The machine's name on the control node; this machine's herdr-core uses it too. */
  machine: string;
  /** How this machine's ssh reaches it: `hc machine add --name <machine> <target>`. */
  target: string;
  /** The SSH config entry it needs, if any. */
  entry: string | null;
}

const SSH_CHECK = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];

export async function nodesCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "setup") return nodesSetup(rest, context);
  if (sub === "add") return nodesAdd(rest, context);
  if (sub === "check") return nodesCheck(rest, context);
  if (sub !== "connect") {
    throw new UsageError(
      sub === undefined ? NODES_USAGE : `unknown command nodes ${sub}\n\n${NODES_USAGE}`,
    );
  }
  const args = parseArgs(rest, { jump: "string" });
  positionals(args, [], NODES_USAGE);
  return connect(context, args.strings.get("jump"));
}

async function connect(context: CliContext, jumpOption: string | undefined): Promise<number> {
  const client = await EngineClient.connect(context);
  const engineHost = new URL(client.url).hostname.replace(/^\[|\]$/g, "");
  const jump = jumpOption ?? engineHost;
  const badJump = unsafeConfigValue(jump, "jump");
  if (badJump) throw new CliError(`the control node's SSH host ${JSON.stringify(jump)} ${badJump}`);
  const { nodes } = await client.get<{ nodes: NodeInfo[] }>("/v1/nodes");
  const workers = nodes.filter((n) => !n.roles.includes("control"));
  const say = (text: string) => {
    if (!context.json) context.out(text);
  };
  if (workers.length === 0) {
    say("The config has no workers besides the control node; nothing to connect.");
    if (context.json) context.out(JSON.stringify({ workers: [] }));
    return 0;
  }
  if (jumpOption === undefined && isLoopbackHost(engineHost)) {
    // The engine runs here: this herdr-core is the control node's, which knows the workers.
    say(
      "This machine is the control node: its herdr-core reaches the workers already (hc machine ls).",
    );
    if (context.json) context.out(JSON.stringify({ control: true, workers: [] }));
    return 0;
  }

  const exec = execFor(context, spawnExec);
  // 1. Key login to the control node (spike S6).
  const login = await exec(["ssh", ...SSH_CHECK, "--", jump, "true"], { timeoutMs: 20_000 });
  if (login.code !== 0) {
    throw new CliError(
      `this machine can't log in to the control node (${jump}) with an SSH key: ` +
        `${lastLine(login.stderr) || `ssh exited with ${login.code}`}\n` +
        "herdr-core can't use connections that ask for a password. Set up a key " +
        `(for example: ssh-copy-id ${jump}) and run board nodes connect again` +
        (jumpOption === undefined ? ", or name the control node's SSH host with --jump" : ""),
    );
  }
  say(`Logs in to the control node ${jump} with a key.`);

  // 2. What each worker needs.
  const runtime = localRuntime(context);
  const known = new Set((await runtime.machines()).map((m) => m.name));
  const sshConfigPath = join(context.home, ".ssh", "config");
  const sshConfig = await readOptional(sshConfigPath);
  const hosts = configuredHosts(sshConfig);
  const plans: WorkerPlan[] = [];
  const skipped: { node: string; reason: string }[] = [];
  for (const worker of workers) {
    if (!worker.ssh) {
      skipped.push({
        node: worker.node,
        reason: "the control node's herdr-core doesn't know its machine (see board doctor)",
      });
      continue;
    }
    const { host: machine, target, via } = worker.ssh;
    // Both go into ssh's arguments and ~/.ssh/config: nothing there may read as an option or a new line.
    const unsafe = unsafeWorker(machine, target);
    if (unsafe) {
      skipped.push({ node: worker.node, reason: unsafe });
      continue;
    }
    if (known.has(machine)) {
      skipped.push({ node: worker.node, reason: `this machine's herdr-core knows ${machine}` });
      continue;
    }
    if (via) {
      skipped.push({
        node: worker.node,
        reason: `the control node reaches it with a command (--via); add ${machine} here by hand with hc machine add --via`,
      });
      continue;
    }
    const direct = await exec(["ssh", ...SSH_CHECK, ...sshArgs(target), "true"], {
      timeoutMs: 20_000,
    });
    if (direct.code === 0) {
      plans.push({ node: worker.node, machine, target, entry: null });
    } else if (hosts.has(machine.toLowerCase())) {
      // An entry of the person's own: it is used as it is.
      plans.push({ node: worker.node, machine, target: machine, entry: null });
    } else {
      plans.push({
        node: worker.node,
        machine,
        target: machine,
        entry: sshEntry(machine, target, jump),
      });
    }
  }

  for (const s of skipped) say(`${s.node}: skipped, ${s.reason}.`);
  const entries = plans.filter((p) => p.entry !== null);
  if (context.json) {
    context.out(JSON.stringify({ jump, ssh_config: sshConfigPath, workers: plans, skipped }));
  }
  if (plans.length === 0) {
    say("Nothing to connect.");
    return 0;
  }

  // 3. The SSH config entries, only with the person's yes.
  const ask = context.ask ?? terminalAsk(context, "run it in a terminal to answer");
  let entriesAdded = entries.length === 0;
  if (entries.length > 0) {
    say(
      `\nThese workers can't be reached directly; they need these entries in ${sshConfigPath}:\n`,
    );
    say(entries.map((p) => p.entry).join("\n"));
    if (await ask(`Add these entries to ${sshConfigPath}?`)) {
      await addEntries(
        sshConfigPath,
        sshConfig,
        entries.map((p) => p.entry as string),
      );
      say(
        `Added ${entries.length} ${entries.length === 1 ? "entry" : "entries"} to ${sshConfigPath}.`,
      );
      entriesAdded = true;
    } else {
      say(`${sshConfigPath} is unchanged; add the entries yourself to reach those workers.`);
    }
  }

  // 4. hc machine add, with the person's yes.
  const ready = plans.filter((p) => p.entry === null || entriesAdded);
  if (ready.length === 0) return 0;
  const commands = ready.map((p) => `hc machine add --name ${p.machine} ${p.target}`);
  say(`\nTo add the workers to this machine's herdr-core:\n`);
  say(commands.map((c) => `  ${c}`).join("\n"));
  if (!(await ask(`Run ${commands.length === 1 ? "it" : `these ${commands.length}`} now?`))) {
    say("No machines added.");
    return 0;
  }
  const add = context.addMachine ?? ((target: string, name: string) => addMachine(target, name));
  let failed = 0;
  for (const plan of ready) {
    let code: number;
    try {
      code = await add(plan.target, plan.machine);
    } catch (error) {
      context.err(`board: ${error instanceof Error ? error.message : String(error)}`);
      code = 127;
    }
    if (code !== 0) {
      failed++;
      context.err(
        `board: hc machine add --name ${plan.machine} ${plan.target} failed (exit ${code})`,
      );
    }
  }
  if (failed > 0) return 1;
  say("Done: the Herdr app here shows the workers' agents once herdr-core connects to them.");
  return 0;
}

/** This machine's herdr-core, for its machines (`hc machine ls`). */
function localRuntime(context: CliContext): NodeRuntime {
  const topology = Topology.fromConfig({});
  return context.runtime?.(topology) ?? new HcRuntime(topology);
}

/**
 * The SSH config entry for a worker the control node reaches as `target`
 * (`host`, `user@host`, `user@host:port`): the same host, through the control
 * node. A `target` that is a Host of the control node's own SSH config
 * resolves on the control node only as a host name.
 */
export function sshEntry(machine: string, target: string, jump: string): string {
  const { user, host, port } = parseTarget(target);
  const lines = [`Host ${machine}`, `  HostName ${host}`];
  if (user) lines.push(`  User ${user}`);
  if (port) lines.push(`  Port ${port}`);
  lines.push(`  ProxyJump ${jump}`);
  return `${lines.join("\n")}\n`;
}

/** `[user@]host[:port]`, with an IPv6 host in brackets for a port. */
export function parseTarget(target: string): { user?: string; host: string; port?: string } {
  const at = target.lastIndexOf("@");
  const user = at === -1 ? undefined : target.slice(0, at);
  let rest = at === -1 ? target : target.slice(at + 1);
  let port: string | undefined;
  const bracketed = /^\[(.+)\](?::(\d+))?$/.exec(rest);
  if (bracketed) {
    rest = bracketed[1] as string;
    port = bracketed[2];
  } else {
    const colon = rest.lastIndexOf(":");
    if (colon !== -1 && rest.indexOf(":") === colon && /^\d+$/.test(rest.slice(colon + 1))) {
      port = rest.slice(colon + 1);
      rest = rest.slice(0, colon);
    }
  }
  return { ...(user ? { user } : {}), host: rest, ...(port ? { port } : {}) };
}

/** `ssh` arguments for a target: `-p` for a port, and `--` before the destination. */
function sshArgs(target: string): string[] {
  const { user, host, port } = parseTarget(target);
  return [...(port ? ["-p", port] : []), "--", user ? `${user}@${host}` : host];
}

/**
 * Why a value can't go into ssh's arguments or `~/.ssh/config`, if it
 * can't: a leading `-` reads as an option, and white space or a control
 * character (a line break) as more words or lines of the config.
 */
export function unsafeSshValue(value: string): string | undefined {
  if (value === "") return "is empty";
  if (value.startsWith("-")) return "starts with -";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it looks for
  if (/[\s\x00-\x1f\x7f]/.test(value)) return "has white space or a control character";
  return undefined;
}

/**
 * What may be written into `~/.ssh/config`, by what it fills (§7.10). The
 * machine name becomes a `Host` pattern, where `*`, `?`, `!` and `,` would
 * match other hosts (`Host *` with `ProxyJump` would send all of the
 * person's SSH through the control node); `%` would be expanded as a token
 * and `"` would quote, in any of them; `,` in `ProxyJump` adds a hop.
 */
const CONFIG_WORDS = {
  name: { pattern: /^[A-Za-z0-9._-]+$/, allowed: "letters, digits, ., _ and -" },
  host: { pattern: /^[A-Za-z0-9._:-]+$/, allowed: "letters, digits, ., _, : and -" },
  jump: { pattern: /^[A-Za-z0-9._:@[\]-]+$/, allowed: "letters, digits, ., _, :, @, [, ] and -" },
} as const;

/**
 * Why a value can't be written into `~/.ssh/config` or ssh's arguments, if
 * it can't: {@link unsafeSshValue}, then the characters its place allows.
 */
export function unsafeConfigValue(
  value: string,
  kind: keyof typeof CONFIG_WORDS,
): string | undefined {
  const why = unsafeSshValue(value);
  if (why) return why;
  const { pattern, allowed } = CONFIG_WORDS[kind];
  return pattern.test(value) ? undefined : `has characters other than ${allowed}`;
}

/** Why a worker's machine name or target can't be used as it is, if it can't. */
function unsafeWorker(machine: string, target: string): string | undefined {
  const { user, host } = parseTarget(target);
  const why = unsafeSshValue(target);
  if (why) return `its target ${JSON.stringify(target)} ${why}; check the control node's machines`;
  const checks: [string, string | undefined, keyof typeof CONFIG_WORDS][] = [
    ["machine name", machine, "name"],
    ["target's host", host, "host"],
    ["target's user", user, "name"],
  ];
  for (const [what, value, kind] of checks) {
    if (value === undefined) continue;
    const why = unsafeConfigValue(value, kind);
    if (why)
      return `its ${what} ${JSON.stringify(value)} ${why}; check the control node's machines`;
  }
  return undefined;
}

/** The `Host` patterns an SSH config names, lower case. */
export function configuredHosts(config: string): Set<string> {
  const hosts = new Set<string>();
  for (const line of config.split("\n")) {
    const match = /^\s*Host\s+(.+)$/i.exec(line);
    if (!match) continue;
    for (const name of (match[1] as string).trim().split(/\s+/)) hosts.add(name.toLowerCase());
  }
  return hosts;
}

async function addEntries(path: string, current: string, entries: string[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const separator =
    current === "" || current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  const text = `${separator}# Added by board nodes connect\n${entries.join("\n")}`;
  await appendFile(path, text, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.trim() ?? "";
}

/** Runs a program on this machine. */
export const spawnExec: Exec = async (argv, options = {}) => {
  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn([...argv], {
      stdin: options.interactive
        ? "inherit"
        : options.input !== undefined
          ? new TextEncoder().encode(options.input)
          : "ignore",
      stdout: options.interactive ? "inherit" : "pipe",
      stderr: options.interactive ? "inherit" : "pipe",
    });
  } catch (error) {
    return { code: 127, stdout: "", stderr: `can't run ${argv[0]}: ${String(error)}` };
  }
  const timer =
    options.timeoutMs === undefined ? undefined : setTimeout(() => proc.kill(), options.timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      proc.stdout instanceof ReadableStream ? new Response(proc.stdout).text() : "",
      proc.stderr instanceof ReadableStream ? new Response(proc.stderr).text() : "",
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } catch (error) {
    return {
      code: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
};
