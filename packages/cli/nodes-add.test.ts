/**
 * `board nodes add <name> --tunnel` (§4.7) on a pretend worker (this
 * machine) and a pretend control node (over "SSH"): temporary home folders
 * whose scripts run in the real `sh`, with the real `ssh-keygen` and `git`,
 * and fake `hc`, `ssh`, `systemctl`, `loginctl` and `uname` (a Linux
 * worker, on any test machine) that log what they're asked; the fake `ssh`
 * adds a host key to `known_hosts` for a login with `-p` and `accept-new`,
 * as the control node's login through the tunnel does.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, relative } from "node:path";
import { parseGlobalConfig } from "@herdr-board/core";
import { copyFile, fakeProgram } from "../../test/fake-program.ts";
import { clientAliveScript, hcWhy } from "./commands/nodes-add.ts";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";
import { PATH_LINE, tunnelPort } from "./setup/files.ts";

/**
 * `hc machine <op>` fails when `~/.hc-fail-<op>` exists. A target with a port
 * is listed as `ssh://user@host:port`, as herdr-core spells it. With
 * `~/.hc-same-core` naming a machine, adding any target is refused as that
 * core (every target reaches the same herdr-core).
 */
const HC = `#!/bin/sh
names="$HOME/.hc-names"
case "$1" in
  --version) echo "hc 0.1.23" ;;
  machine)
    if [ -f "$HOME/.hc-fail-$2" ]; then echo "hc: $2 failed" >&2; exit 1; fi
    case "$2" in
      ls) printf '{"machines":['; sep=""; [ -f "$names" ] && while read -r n t; do printf '%s{"name":"%s","target":"%s"}' "$sep" "$n" "$t"; sep=","; done < "$names"; echo ']}' ;;
      add)
        if [ -f "$HOME/.hc-same-core" ] && grep -q "^$(cat "$HOME/.hc-same-core") " "$names" 2>/dev/null; then
          echo "that core is already added as $(cat "$HOME/.hc-same-core")" >&2; exit 1
        fi
        echo "$*" >> "$HOME/.hc-log"
        case "$5" in *:*) echo "$4 ssh://$5" >> "$names" ;; *) echo "$4 $5" >> "$names" ;; esac ;;
      rm) echo "$*" >> "$HOME/.hc-log"; grep -v "^$3 " "$names" > "$names.new"; mv "$names.new" "$names" ;;
      rename) echo "$*" >> "$HOME/.hc-log"; sed "s/^$3 /$4 /" "$names" > "$names.new"; mv "$names.new" "$names" ;;
    esac ;;
esac
`;

/**
 * The worker's board: answers `nodes check` with a trust problem until
 * `--trust` (which does nothing when `~/.trust-fails` exists).
 */
const BOARD = `#!/bin/sh
case " $* " in
  *" nodes check "*)
    echo "$*" >> "$HOME/.board-log"
    case " $* " in *" --trust "*) [ -f "$HOME/.trust-fails" ] || touch "$HOME/.trusted" ;; esac
    if [ -f "$HOME/.trusted" ]; then t=true; else t=false; fi
    echo '{"findings":[{"check":"agent claude","ok":true,"message":"claude is here"},{"check":"trust claude","ok":'"$t"',"message":"trust"}]}' ;;
  *) echo 0.0.0 ;;
esac
`;

/** The user scripts run as: `id -un` there. */
const USER = userInfo().username;

const LOG = (name: string) => `#!/bin/sh\necho "$*" >> "$HOME/.${name}-log"\n`;

/**
 * ssh: logs, and a login with -p and accept-new adds `[127.0.0.1]:<port>` to
 * known_hosts. It fails, as with no tunnel there, when `~/.ssh-fails` exists,
 * when `~/.ssh/authorized_keys` there lets no key listen on the port, or when
 * no worker's tunnel service (a home beside this one) forwards it. A host listed in
 * `~/.ssh-unresolvable` can't be resolved.
 */
const SSH = (hostKey: string) => `#!/bin/sh
echo "$*" >> "$HOME/.ssh-log"
host=""; prev=""
for a in "$@"; do [ "$prev" = "--" ] && host="$a"; prev="$a"; done
if [ -n "$host" ] && grep -qxF "$host" "$HOME/.ssh-unresolvable" 2>/dev/null; then
  echo "ssh: Could not resolve hostname $host: Name or service not known" >&2; exit 255
fi
case " $* " in
  *StrictHostKeyChecking=accept-new*)
    port=""; prev=""
    for a in "$@"; do [ "$prev" = "-p" ] && port="$a"; prev="$a"; done
    if [ -n "$port" ] && { [ -f "$HOME/.ssh-fails" ] ||
      ! grep -q "permitlisten=.127\\.0\\.0\\.1:$port[^0-9]" "$HOME/.ssh/authorized_keys" 2>/dev/null ||
      ! grep -rqsF -- "127.0.0.1:$port:127.0.0.1:22" "$HOME"/../*/.config/systemd/user "$HOME"/../*/Library/LaunchAgents; }; then
      echo "ssh: connect to host 127.0.0.1 port $port: Connection refused" >&2; exit 255
    fi
    if [ -n "$port" ]; then
      mkdir -p "$HOME/.ssh"
      echo "[127.0.0.1]:$port ${hostKey}" >> "$HOME/.ssh/known_hosts"
    fi ;;
esac
`;

/** The control node's host key; the same on every run, as {@link fakeProgram} wants its texts. */
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINlWQnIxTXASGP9dWubS6/7JeY65vFWKgbZSiG7AXPnQ";

/**
 * sshd -T: its ClientAliveInterval, 15, or 0 when `~/.sshd-alive-off` exists
 * (Ubuntu's default); nothing when `~/.sshd-unreadable` does.
 */
const SSHD = `#!/bin/sh
[ "$1" = -T ] || exit 1
[ -f "$HOME/.sshd-unreadable" ] && exit 0
if [ -f "$HOME/.sshd-alive-off" ]; then echo "clientaliveinterval 0"; else echo "clientaliveinterval 15"; fi
`;

const UNAME = `#!/bin/sh
case "$1" in -s) echo Linux ;; *) PATH=/usr/bin:/bin exec uname "$@" ;; esac
`;

let root: string;
let worker: string;
/** The home `--ssh gpu-box` reaches: the worker's, unless a test gives it its own. */
let remote: string;
let control: string;
let configDir: string;
let fakeBin: string;
let boardBin: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "board-add-"));
  worker = join(root, "worker");
  remote = worker;
  control = join(root, "control");
  configDir = join(worker, ".config", "herdr-board");
  fakeBin = join(root, "bin");
  for (const dir of [
    fakeBin,
    join(worker, ".local", "bin"),
    join(control, ".local", "bin"),
    join(control, ".ssh"),
  ]) {
    await mkdir(dir, { recursive: true });
  }
  await mkdir(join(control, ".config", "herdr-board"), { recursive: true });
  await fakeProgram(join(fakeBin, "ssh"), SSH(HOST_KEY));
  await fakeProgram(join(fakeBin, "uname"), UNAME);
  await fakeProgram(join(fakeBin, "sshd"), SSHD);
  await fakeProgram(join(fakeBin, "systemctl"), LOG("systemctl"));
  await fakeProgram(join(fakeBin, "loginctl"), "#!/bin/sh\necho yes\n");
  await fakeProgram(join(worker, ".local", "bin", "hc"), HC);
  await fakeProgram(join(control, ".local", "bin", "hc"), HC);
  await fakeProgram(
    join(control, ".local", "bin", "board-engine-start"),
    '#!/bin/sh\ntouch "$HOME/.restarted"\necho "board-engine listening on http://127.0.0.1:7317"\n',
  );
  boardBin = join(root, "board");
  await fakeProgram(boardBin, BOARD);
  // An Ubuntu-like .bashrc that returns early for non-interactive shells.
  await writeFile(
    join(worker, ".bashrc"),
    "case $- in *i*) ;; *) return;; esac\nalias ll='ls -l'\n",
  );
  await writeFile(join(control, ".ssh", "id_ed25519.pub"), `${await key()} board@homelab\n`);
  await writeFile(
    join(control, ".config", "herdr-board", "config.toml"),
    'data_dir = "~/.local/share/herdr-board"\nbind = "127.0.0.1:7317"\n',
  );
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "client.toml"),
    '# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "http://127.0.0.1:7317"\n',
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A real public key, made with ssh-keygen. */
async function key(): Promise<string> {
  const dir = await mkdtemp(join(root, "key-"));
  Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", join(dir, "k")]);
  return (await readFile(join(dir, "k.pub"), "utf8")).split(" ").slice(0, 2).join(" ");
}

/**
 * Runs a script as `sh -s` in a pretend home; over "SSH" as sshd does it, in
 * a bash that reads `~/.bashrc` first.
 */
function runIn(home: string, input: string | undefined, ssh = false): ExecResult {
  const argv = ssh
    ? ["bash", "-c", '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"; exec sh -s']
    : ["sh", "-s"];
  const proc = Bun.spawnSync(argv, {
    cwd: home,
    stdin: new TextEncoder().encode(input ?? ""),
    env: {
      HOME: home,
      USER: "dev",
      SHELL: "/bin/bash",
      PATH: `${fakeBin}:/usr/bin:/bin`,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  return {
    code: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

/** Answers git's identity; any other question gets no answer (its default). */
const defaultPrompt = (q: string) =>
  q.startsWith("git on") ? "Dev Agent <agent@example.com>" : undefined;

async function add(
  args: string[],
  answer: (question: string) => boolean | undefined = () => true,
  options: string[] = [],
  prompt: (question: string) => string | undefined = defaultPrompt,
) {
  return board([...options, "nodes", "add", ...args], answer, prompt);
}

async function board(
  argv: string[],
  answer: (question: string) => boolean | undefined = () => true,
  prompt: (question: string) => string | undefined = defaultPrompt,
  extra: {
    platform?: string;
    fetch?: typeof fetch;
    compiled?: boolean;
    execPath?: string;
    options?: string[];
  } = {},
) {
  const out: string[] = [];
  const asked: string[] = [];
  const prompted: string[] = [];
  const exec = async (
    argv: readonly string[],
    opts: { input?: string } = {},
  ): Promise<ExecResult> => {
    if (argv[0] === "sh") return runIn(worker, opts.input);
    if (argv[0] === "scp") {
      const [from, to] = argv.slice(-2) as [string, string];
      expect(to.startsWith("gpu-box:")).toBe(true);
      await copyFile(from, join(remote, to.slice("gpu-box:".length)));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (argv.at(-3) === "gpu-box") return runIn(remote, opts.input, true);
    expect(argv).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "homelab",
      "sh",
      "-s",
    ]);
    return runIn(control, opts.input, true);
  };
  const code = await main(argv, {
    home: worker,
    configDir,
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(`err: ${t}`),
    exec,
    platform: extra.platform ?? "linux",
    ask: async (q) => {
      asked.push(q);
      return answer(q);
    },
    prompt: async (q) => {
      prompted.push(q);
      return prompt(q);
    },
    ...(extra.fetch ? { fetch: extra.fetch } : {}),
    ...(extra.compiled !== undefined ? { compiled: extra.compiled } : {}),
    ...(extra.execPath ? { execPath: extra.execPath, arch: process.arch } : {}),
  });
  // The progress lines: plain lines on stderr, each a step named before it starts.
  const steps = out
    .filter((l) => l.startsWith("err: ") && l.endsWith("…"))
    .map((l) => l.slice("err: ".length));
  return { code, out, asked, prompted, steps };
}

const read = (path: string) => readFile(path, "utf8").catch(() => "");

/** gpu-box in a home of its own, with herdr-core and an Ubuntu-like .bashrc. */
async function ownRemote() {
  remote = join(root, "gpu-box");
  await mkdir(join(remote, ".local", "bin"), { recursive: true });
  await fakeProgram(join(remote, ".local", "bin", "hc"), HC);
  await writeFile(
    join(remote, ".bashrc"),
    "case $- in *i*) ;; *) return;; esac\nalias ll='ls -l'\n",
  );
}

/** Every file under the homes, but the fakes' logs, with its text. */
async function snapshot(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (!entry.name.endsWith("-log")) {
        files[relative(root, path)] = `${(await stat(path)).mode} ${await read(path)}`;
      }
    }
  };
  for (const home of new Set([worker, remote, control])) await walk(home);
  return files;
}

/** The engine on homelab answers this machine's token (board setup's check that it is installed). */
async function engineInstalled(): Promise<typeof fetch> {
  await writeFile(join(configDir, "token"), "secret\n");
  return (async () => Response.json({})) as unknown as typeof fetch;
}

const PROXY =
  'sh -c "aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p"';

describe("board nodes add --tunnel", () => {
  test("readies the worker, sets up the tunnel and adds it to the control node, asking each time", async () => {
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(0);
    const port = tunnelPort("gpu-box");

    // The worker: PATH, board, git, the agent's trust.
    expect((await read(join(worker, ".bashrc"))).split("\n")[0]).toBe(PATH_LINE);
    expect(await read(join(worker, ".local", "bin", "board"))).toBe(BOARD);
    expect(await read(join(worker, ".gitconfig"))).toContain("name = Dev Agent");
    expect(await read(join(worker, ".board-log"))).toContain("--trust");

    // The tunnel: key, restricted line on the control node, login key, unit.
    const pub = (await read(join(worker, ".ssh", "board-tunnel-engine.pub")))
      .split(" ")
      .slice(0, 2)
      .join(" ");
    expect(pub).toStartWith("ssh-ed25519 ");
    expect((await read(join(control, ".ssh", "authorized_keys"))).trim()).toBe(
      `restrict,port-forwarding,permitopen="127.0.0.1:7317",permitlisten="127.0.0.1:${port}",command="/bin/false" ${pub} board-tunnel gpu-box`,
    );
    const controlKey = (await read(join(control, ".ssh", "id_ed25519.pub")))
      .split(" ")
      .slice(0, 2)
      .join(" ");
    expect((await read(join(worker, ".ssh", "authorized_keys"))).trim()).toBe(
      `from="127.0.0.1,::1" ${controlKey} board control ${USER}`,
    );
    const unit = await read(
      join(worker, ".config", "systemd", "user", "board-tunnel-engine.service"),
    );
    expect(unit).toContain(
      `-L 127.0.0.1:7317:127.0.0.1:7317 -R 127.0.0.1:${port}:127.0.0.1:22 -- homelab`,
    );
    expect(await read(join(worker, ".systemctl-log"))).toContain(
      "--user restart board-tunnel-engine.service",
    );

    // The control node: machine, config, restart.
    expect((await read(join(control, ".hc-log"))).trim()).toBe(
      `machine add --name gpu-box ${USER}@127.0.0.1:${port}`,
    );
    const config = await read(join(control, ".config", "herdr-board", "config.toml"));
    const parsed = parseGlobalConfig(config);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.nodes).toEqual({
        self: { roles: ["control", "worker"] },
        "gpu-box": { roles: ["worker"], runtime: "gpu-box", engine_url: "http://127.0.0.1:7317" },
      });
    }
    expect(await Bun.file(join(control, ".restarted")).exists()).toBe(true);

    // Each change was asked for, authorized_keys on both sides among them.
    expect(t.asked).toEqual([
      expect.stringContaining("Add it to ~/.bashrc on this machine?"),
      expect.stringContaining("to ~/.local/bin/board on this machine"),
      "Set it on this machine?",
      expect.stringContaining("Make claude on this machine trust ~/.herdr-board/worktrees"),
      "Make it (~/.ssh/board-tunnel-engine on this machine)?",
      "Add it to ~/.ssh/authorized_keys on homelab?",
      "Add it to ~/.ssh/authorized_keys on this machine?",
      "Log in once, write it and start the tunnel on this machine?",
      "Log in through the tunnel from the control node once?",
      "Add gpu-box to the control node's herdr-core?",
      "Add it to ~/.config/herdr-board/config.toml on homelab?",
      expect.stringContaining("Restart the engine on homelab"),
    ]);
    expect(t.out.at(-1)).toBe("\nDone. Check it with: board doctor");
    // Each step names itself and its machine on stderr before it starts.
    expect(t.steps).toEqual([
      "Looking at the control node homelab…",
      "Looking at this machine (the worker)…",
      "Changing ~/.bashrc on this machine…",
      "Copying board to ~/.local/bin/board on this machine…",
      "Looking at this machine (the worker)…",
      "Setting git's identity on this machine…",
      "Checking what agent runs need on this machine…",
      "Checking what agent runs need on this machine…",
      "Reading authorized_keys on homelab…",
      "Looking for the tunnel's key on this machine…",
      "Making the tunnel's key on this machine…",
      "Changing authorized_keys on homelab…",
      "Reading authorized_keys on this machine…",
      "Changing authorized_keys on this machine…",
      "Reading the tunnel's service on this machine…",
      "Logging in from this machine to the control node as homelab…",
      "Looking for tunnel services made by hand on this machine…",
      "Starting the tunnel on this machine…",
      "Looking for this machine's host key on the control node…",
      "Logging in to this machine through the tunnel from the control node…",
      "Checking that sshd on the control node drops dead sessions…",
      "Adding gpu-box to herdr-core on the control node…",
      "Changing the engine's config on homelab…",
      "Restarting the engine on homelab…",
    ]);
    // The logins that accept host keys: the worker's to the control node, the
    // control node's to the worker through the tunnel.
    expect(await read(join(worker, ".ssh-log"))).toContain(
      "StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -- homelab true",
    );
    expect(await read(join(control, ".ssh", "known_hosts"))).toStartWith(
      `[127.0.0.1]:${port} ssh-ed25519 `,
    );

    // Again: nothing is left to change, nothing is asked.
    const again = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(again.code).toBe(0);
    expect(again.asked).toEqual([]);
    expect(await read(join(control, ".config", "herdr-board", "config.toml"))).toBe(config);
    expect((await read(join(control, ".ssh", "authorized_keys"))).trim().split("\n")).toHaveLength(
      1,
    );
    expect((await read(join(control, ".hc-log"))).trim().split("\n")).toHaveLength(1);
  });

  test("a no changes nothing there, and says what to do by hand", async () => {
    const config = await read(join(control, ".config", "herdr-board", "config.toml"));
    const controlSsh = await readdir(join(control, ".ssh"));
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin], () => false);
    expect(t.code).toBe(0);
    // No key, no ~/.ssh, no login (which would write known_hosts) anywhere.
    expect(await readdir(join(worker, ".ssh")).catch(() => "none")).toBe("none");
    expect(await readdir(join(control, ".ssh"))).toEqual(controlSsh);
    expect(await read(join(worker, ".ssh-log"))).toBe("");
    expect(await read(join(control, ".ssh-log"))).toBe("");
    expect(await read(join(worker, ".gitconfig"))).toBe("");
    expect(await read(join(control, ".config", "herdr-board", "config.toml"))).toBe(config);
    expect(await read(join(control, ".hc-log"))).toBe("");
    expect(
      await Bun.file(
        join(worker, ".config", "systemd", "user", "board-tunnel-engine.service"),
      ).exists(),
    ).toBe(false);
    expect(await read(join(worker, ".bashrc"))).not.toContain(PATH_LINE);
    const text = t.out.join("\n");
    expect(text).toContain("ssh-keygen -t ed25519 -N \"\" -C 'board-tunnel gpu-box'");
    expect(text).toContain("The rest of the tunnel needs its key");
    // sshd on the control node is checked even when the tunnel stops early.
    expect(text).toContain("sshd on the control node drops dead sessions (ClientAliveInterval 15)");
    expect(text).toContain(
      "The tunnel isn't complete, so gpu-box isn't added to the control node yet",
    );
    expect(text).toMatch(/\d+ step\(s\) left to do by hand/);
  });

  test("key declined, machine accepted: nothing is added to the control node, and it is left to do", async () => {
    const config = await read(join(control, ".config", "herdr-board", "config.toml"));
    const t = await add(
      ["gpu-box", "--tunnel", "--bin", boardBin],
      (q) => !q.startsWith("Make it"),
    );
    expect(t.code).toBe(0);
    expect(t.asked).not.toContain("Add gpu-box to the control node's herdr-core?");
    expect(t.asked.some((q) => q.includes("config.toml on homelab"))).toBe(false);
    expect(t.asked.some((q) => q.startsWith("Restart the engine"))).toBe(false);
    expect(await read(join(control, ".hc-log"))).toBe("");
    expect(await read(join(control, ".config", "herdr-board", "config.toml"))).toBe(config);
    expect(await Bun.file(join(control, ".restarted")).exists()).toBe(false);
    const text = t.out.join("\n");
    expect(text).toContain(
      `once the tunnel is complete, run board nodes add again: it adds gpu-box to the control node's herdr-core (hc machine add --name gpu-box ${USER}@127.0.0.1:${tunnelPort("gpu-box")})`,
    );
    expect(text).toMatch(/\d+ step\(s\) left to do by hand/);
    expect(text).not.toContain("Done.");

    // Any declined step of the tunnel does the same: here its service.
    const service = await add(
      ["gpu-box", "--tunnel", "--bin", boardBin],
      (q) => !q.startsWith("Log in once"),
    );
    // The tunnel isn't up, so the control node's login through it is left
    // to do, not tried: a decline never fails.
    expect(service.code).toBe(0);
    expect(service.asked).not.toContain("Log in through the tunnel from the control node once?");
    expect(service.out.join("\n")).toContain(
      "The tunnel isn't up, so the control node's first login to this machine through it",
    );
    expect(await read(join(control, ".ssh-log"))).not.toContain(`-p ${tunnelPort("gpu-box")}`);
    expect(await Bun.file(join(worker, ".ssh", "board-tunnel-engine")).exists()).toBe(true);
    expect(service.asked).not.toContain("Add gpu-box to the control node's herdr-core?");
    expect(await read(join(control, ".hc-log"))).toBe("");
    expect(service.out.join("\n")).toContain("The tunnel isn't complete");
  });

  test("a [nodes.<name>] that differs is shown with the difference, and replaced only with a yes", async () => {
    const configPath = join(control, ".config", "herdr-board", "config.toml");
    await writeFile(
      configPath,
      'data_dir = "~/.local/share/herdr-board"\nbind = "127.0.0.1:7317"\n\n[nodes.self]\nroles = ["control", "worker"]\n\n[nodes.gpu-box]\nroles = ["worker"]\nruntime = "gpu-box"\ncapabilities = ["cuda"]\n\n# The end.\n',
    );
    const before = await read(configPath);
    const declined = await add(
      ["gpu-box", "--tunnel", "--bin", boardBin],
      (q) => !q.startsWith("Replace [nodes.gpu-box]"),
    );
    expect(declined.code).toBe(0);
    expect(await read(configPath)).toBe(before);
    const text = declined.out.join("\n");
    expect(text).toContain(
      "has [nodes.gpu-box] already, but it differs from what this run would write",
    );
    expect(text).toContain(
      '    runtime = "gpu-box"\n    capabilities = ["cuda"]\nThis run would make it:',
    );
    expect(text).toContain('    engine_url = "http://127.0.0.1:7317"');
    expect(declined.asked).toContain(
      "Replace [nodes.gpu-box] in ~/.config/herdr-board/config.toml on homelab?",
    );
    expect(declined.asked.some((q) => q.startsWith("Restart the engine"))).toBe(false);

    const replaced = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(replaced.code).toBe(0);
    const after = await read(configPath);
    expect(after).toEndWith(
      'capabilities = ["cuda"]\nengine_url = "http://127.0.0.1:7317"\n\n# The end.\n',
    );
    const parsed = parseGlobalConfig(after);
    expect(parsed.ok && parsed.value.nodes?.["gpu-box"]).toEqual({
      roles: ["worker"],
      runtime: "gpu-box",
      capabilities: ["cuda"],
      engine_url: "http://127.0.0.1:7317",
    });
    expect(await Bun.file(join(control, ".restarted")).exists()).toBe(true);

    // Again: it says what this run would write; nothing is asked.
    const again = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(again.asked).toEqual([]);
    expect(again.out.join("\n")).toContain(
      "has [nodes.gpu-box] already, as this run would write it",
    );
  });

  test("a port another worker's tunnel or machine uses is skipped; a --port in use is refused", async () => {
    const taken = tunnelPort("gpu-box");
    await writeFile(
      join(control, ".ssh", "authorized_keys"),
      `restrict,port-forwarding,permitopen="127.0.0.1:7317",permitlisten="127.0.0.1:${taken}",command="/bin/false" ${await key()} board-tunnel laptop\n`,
    );
    const next = taken === 29999 ? 20000 : taken + 1;
    await writeFile(join(control, ".hc-names"), "build-vm\n");
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(0);
    expect((await read(join(control, ".hc-log"))).trim()).toBe(
      `machine add --name gpu-box ${USER}@127.0.0.1:${next}`,
    );
    const keys = (await read(join(control, ".ssh", "authorized_keys"))).trim().split("\n");
    expect(keys).toHaveLength(2);
    expect(keys[1]).toContain(`permitlisten="127.0.0.1:${next}"`);
    // Again: its own port is kept.
    const again = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(again.asked).toEqual([]);

    const refused = await add(["other", "--tunnel", "--port", String(taken), "--bin", boardBin]);
    expect(refused.code).toBe(1);
    expect(refused.out.join("\n")).toContain(
      `port ${taken} on homelab is another worker's tunnel or machine already`,
    );
  });

  test("an engine on another address is forwarded to there; one with TLS is refused", async () => {
    const config = join(control, ".config", "herdr-board", "config.toml");
    await writeFile(config, 'data_dir = "~/.local/share/herdr-board"\nbind = "100.64.0.5:7400"\n');
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin, "--yes"]);
    expect(t.code).toBe(0);
    expect(await read(join(control, ".ssh", "authorized_keys"))).toContain(
      'permitopen="100.64.0.5:7400"',
    );
    expect(
      await read(join(worker, ".config", "systemd", "user", "board-tunnel-engine.service")),
    ).toContain("-L 127.0.0.1:7400:100.64.0.5:7400 ");
    const parsed = parseGlobalConfig(await read(config));
    expect(parsed.ok && parsed.value.nodes?.["gpu-box"]?.engine_url).toBe("http://127.0.0.1:7400");

    await writeFile(
      config,
      'bind = "192.168.1.10:7317"\ntls_cert = "/etc/board/cert.pem"\ntls_key = "/etc/board/key.pem"\n',
    );
    const tls = await add(["build-vm", "--tunnel", "--bin", boardBin, "--yes"]);
    expect(tls.code).toBe(1);
    expect(tls.out.join("\n")).toContain("serves HTTPS on 192.168.1.10:7317");
  });

  test("--json shows each change on stderr before asking; stdout is the JSON answer", async () => {
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin], () => false, ["--json"]);
    expect(t.code).toBe(0);
    const stdout = t.out.filter((line) => !line.startsWith("err: "));
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0] as string)).toMatchObject({ node: "gpu-box", tunnel: true });
    const stderr = t.out.filter((line) => line.startsWith("err: ")).join("\n");
    expect(stderr).toContain(PATH_LINE);
    expect(stderr).toContain("ssh-keygen -t ed25519");
  });

  test("a trust that couldn't be added is reported and left to do", async () => {
    await writeFile(join(worker, ".trust-fails"), "");
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(t.code).toBe(0);
    const text = t.out.join("\n");
    expect(text).toContain(
      "Warning: claude on gpu-box doesn't trust ~/.herdr-board/worktrees yet: trust",
    );
    expect(text).not.toContain("claude on gpu-box trusts");
    expect(text).toMatch(/\d+ step\(s\) left to do by hand/);
  });

  test("--ssh without a tunnel: board over SSH, the control node adds the worker as it reaches it", async () => {
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(t.code).toBe(0);
    expect(await read(join(worker, ".local", "bin", "board"))).toBe(BOARD);
    expect((await read(join(control, ".hc-log"))).trim()).toBe(
      "machine add --name gpu-box gpu-box",
    );
    const parsed = parseGlobalConfig(
      await read(join(control, ".config", "herdr-board", "config.toml")),
    );
    expect(parsed.ok && parsed.value.nodes?.["gpu-box"]).toEqual({
      roles: ["worker"],
      runtime: "gpu-box",
    });
    expect(await Bun.file(join(worker, ".ssh", "board-tunnel-engine")).exists()).toBe(false);
    // Over SSH: the login, the copy and the try of board are steps on gpu-box.
    expect(t.steps).toEqual([
      "Looking at the control node homelab…",
      "Looking at the worker gpu-box…",
      "Changing ~/.bashrc on gpu-box…",
      "Logging in to gpu-box…",
      "Making ~/.local/bin on gpu-box…",
      "Copying board to gpu-box…",
      "Trying the new board on gpu-box…",
      "Replacing board on gpu-box…",
      "Checking the PATH and git on gpu-box…",
      "Looking at the worker gpu-box…",
      "Setting git's identity on gpu-box…",
      "Checking what agent runs need on gpu-box…",
      "Checking what agent runs need on gpu-box…",
      "Adding gpu-box to herdr-core on the control node…",
      "Changing the engine's config on homelab…",
      "Restarting the engine on homelab…",
    ]);
    // Again: board is on the PATH there now (the .bashrc line), nothing is asked.
    const again = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(again.asked).toEqual([]);
  });

  test("a machine known under another target is shown with both, and replaced only with a yes", async () => {
    // First without a tunnel: herdr-core reaches the worker as gpu-box.
    await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(await read(join(control, ".hc-names"))).toBe("gpu-box gpu-box\n");
    const port = tunnelPort("gpu-box");
    const tunnelTarget = `${USER}@127.0.0.1:${port}`;

    const declined = await add(
      ["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin],
      (q) => !q.startsWith("Replace gpu-box"),
    );
    expect(declined.code).toBe(0);
    expect(declined.asked).toContain("Replace gpu-box in the control node's herdr-core?");
    const text = declined.out.join("\n");
    expect(text).toContain(
      `herdr-core on the control node knows gpu-box as gpu-box, but this run reaches it as ${tunnelTarget}.`,
    );
    expect(text).toContain(
      `    hc machine add --name 'gpu-box-board-new' '${tunnelTarget}'\n    hc machine rm 'gpu-box'\n    hc machine rename 'gpu-box-board-new' 'gpu-box'`,
    );
    expect(await read(join(control, ".hc-names"))).toBe("gpu-box gpu-box\n");
    expect(text).toMatch(/\d+ step\(s\) left to do by hand/);

    // The new target first, under a temporary name; then the old one goes.
    const replaced = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
    expect(replaced.code).toBe(0);
    expect(await read(join(control, ".hc-names"))).toBe(`gpu-box ssh://${tunnelTarget}\n`);
    expect((await read(join(control, ".hc-log"))).trim().split("\n").slice(-3)).toEqual([
      `machine add --name gpu-box-board-new ${tunnelTarget}`,
      "machine rm gpu-box",
      "machine rename gpu-box-board-new gpu-box",
    ]);

    // Again: the same target, nothing is asked.
    const again = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
    expect(again.asked).toEqual([]);
  });

  describe("a replacement that fails says what state the machine is in", () => {
    const target = () => `${USER}@127.0.0.1:${tunnelPort("gpu-box")}`;
    const replace = async (failing: string) => {
      await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
      await writeFile(join(control, `.hc-fail-${failing}`), "");
      const t = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
      expect(t.code).toBe(1);
      return t.out.join("\n");
    };

    test("the new target can't be added: the old machine is kept", async () => {
      const text = await replace("add");
      expect(text).toContain(
        "replacing gpu-box on homelab failed (hc: add failed); nothing changed: herdr-core there still reaches gpu-box as gpu-box",
      );
      expect(await read(join(control, ".hc-names"))).toBe("gpu-box gpu-box\n");
    });

    test("the old machine can't be forgotten: both are named, with how to finish", async () => {
      const text = await replace("rm");
      expect(text).toContain(
        `herdr-core there knows the worker twice, as gpu-box (gpu-box) and gpu-box-board-new (${target()}); to finish: hc machine rm 'gpu-box' && hc machine rename 'gpu-box-board-new' 'gpu-box'`,
      );
      expect(await read(join(control, ".hc-names"))).toBe(
        `gpu-box gpu-box\ngpu-box-board-new ssh://${target()}\n`,
      );
    });

    test("the rename fails: the worker is known under the temporary name, with how to finish", async () => {
      const text = await replace("rename");
      expect(text).toContain(
        `herdr-core there has forgotten gpu-box (gpu-box) and knows the worker only as gpu-box-board-new (${target()}); to finish: hc machine rename 'gpu-box-board-new' 'gpu-box'`,
      );
      expect(await read(join(control, ".hc-names"))).toBe(`gpu-box-board-new ssh://${target()}\n`);

      // A rerun clears the temporary machine first, and finishes.
      await rm(join(control, ".hc-fail-rename"));
      await writeFile(
        join(control, ".hc-names"),
        `gpu-box gpu-box\ngpu-box-board-new ${target()}\n`,
      );
      const again = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
      expect(again.code).toBe(0);
      expect(await read(join(control, ".hc-names"))).toBe(`gpu-box ssh://${target()}\n`);
    });
  });

  test("a login through the tunnel that failed leaves it incomplete and exits 1: the control node's side is left to do", async () => {
    await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    const log = await read(join(control, ".hc-log"));
    const config = await read(join(control, ".config", "herdr-board", "config.toml"));
    await writeFile(join(control, ".ssh-fails"), "");
    // The control node retries its login; no need to wait here.
    await fakeProgram(join(fakeBin, "sleep"), "#!/bin/sh\n");
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(1);
    expect(t.asked).not.toContain("Replace gpu-box in the control node's herdr-core?");
    expect(t.asked).not.toContain("Add it to ~/.config/herdr-board/config.toml on homelab?");
    expect(await read(join(control, ".hc-names"))).toBe("gpu-box gpu-box\n");
    expect(await read(join(control, ".hc-log"))).toBe(log);
    expect(await read(join(control, ".config", "herdr-board", "config.toml"))).toBe(config);
    const text = t.out.join("\n");
    expect(text).toContain(
      "Failed: the control node can't log in to gpu-box through the tunnel yet",
    );
    expect(text).toContain(
      "The tunnel isn't complete, so gpu-box isn't added to the control node yet",
    );
    expect(text).toContain("2 step(s) left to do by hand (1 of them failed) (above)");
  });

  test("without a tunnel, an engine_url set by hand is kept; a tunnel's is offered for removal", async () => {
    const configPath = join(control, ".config", "herdr-board", "config.toml");
    const section = (url: string) =>
      `data_dir = "~/.local/share/herdr-board"\nbind = "100.64.0.5:7317"\n\n[nodes.self]\nroles = ["control", "worker"]\n\n[nodes.gpu-box]\nroles = ["worker"]\nruntime = "gpu-box"\nengine_url = "${url}"\n`;
    await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    await writeFile(configPath, section("http://100.64.0.5:7317"));
    const kept = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(kept.code).toBe(0);
    expect(kept.asked).toEqual([]);
    expect(await read(configPath)).toBe(section("http://100.64.0.5:7317"));

    await writeFile(configPath, section("http://127.0.0.1:7317"));
    const stale = await add(
      ["gpu-box", "--ssh", "gpu-box", "--bin", boardBin],
      (q) => !q.startsWith("Replace [nodes.gpu-box]"),
    );
    expect(stale.asked).toContain(
      "Replace [nodes.gpu-box] in ~/.config/herdr-board/config.toml on homelab?",
    );
  });

  test("a worker that can't reach the control node by its name here is asked how it does, and checked before its unit is written", async () => {
    await ownRemote();
    await writeFile(join(remote, ".ssh-unresolvable"), "homelab\n");
    const unitPath = join(remote, ".config", "systemd", "user", "board-tunnel-engine.service");
    const route = (q: string) =>
      q.startsWith("How does gpu-box reach the control node")
        ? q.includes("[homelab]")
          ? undefined // the default: the name the control node has here
          : "ubuntu@i-0123456789abcdef0"
        : q.startsWith("A ProxyCommand")
          ? PROXY
          : defaultPrompt(q);
    const t = await add(
      ["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin],
      () => true,
      [],
      route,
    );
    expect(t.code).toBe(0);
    const text = t.out.join("\n");
    expect(text).toContain(
      "gpu-box can't log in to the control node as homelab (ssh: Could not resolve hostname homelab: Name or service not known), so the tunnel's service isn't written.",
    );
    expect(t.prompted.filter((q) => q.startsWith("How does gpu-box"))).toEqual([
      "How does gpu-box reach the control node over SSH? A host or user@host it resolves, or a Host from its ~/.ssh/config [homelab]:",
      "How does gpu-box reach the control node over SSH? A host or user@host it resolves, or a Host from its ~/.ssh/config (empty to stop):",
    ]);
    expect(t.asked.filter((q) => q.startsWith("Log in once"))).toHaveLength(2);
    const unit = await read(unitPath);
    expect(unit).toContain(
      `-o "ProxyCommand=sh -c \\"aws ssm start-session --target %%h --document-name AWS-StartSSHSession --parameters portNumber=%%p\\"" -L 127.0.0.1:7317:127.0.0.1:7317 -R 127.0.0.1:${tunnelPort("gpu-box")}:127.0.0.1:22 -- ubuntu@i-0123456789abcdef0\n`,
    );
    // The login that checked the route, with its ProxyCommand.
    expect(await read(join(remote, ".ssh-log"))).toContain(
      `ConnectTimeout=20 -o ProxyCommand=${PROXY} -- ubuntu@i-0123456789abcdef0 true`,
    );
    expect(await read(join(control, ".hc-log"))).toContain("machine add --name gpu-box");
    expect(text).toContain("\nDone. Check it with: board doctor");
    // Each login names its machines on stderr before it starts.
    expect(t.out).toContain(
      "err: Logging in from gpu-box to the control node as ubuntu@i-0123456789abcdef0…",
    );
    expect(t.out).toContain("err: Logging in to gpu-box through the tunnel from the control node…");

    // Again: the route is the unit's; nothing is asked.
    const before = await snapshot();
    const again = await add(
      ["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin],
      () => true,
      [],
      route,
    );
    expect(again.code).toBe(0);
    expect(again.asked).toEqual([]);
    expect(again.prompted).toEqual([]);
    expect(await snapshot()).toEqual(before);

    // Again, the unit's route broken since: the login is checked, and the
    // rerun says so and how to fix it, still asking nothing and changing nothing.
    await writeFile(join(remote, ".ssh-unresolvable"), "ubuntu@i-0123456789abcdef0\n");
    const unchanged = await snapshot();
    const broken = await add(
      ["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin],
      () => true,
      [],
      route,
    );
    expect(broken.code).toBe(1);
    expect(broken.asked).toEqual([]);
    expect(broken.prompted).toEqual([]);
    const said = broken.out.join("\n");
    expect(said).toContain(
      "is this tunnel already, but gpu-box can't log in to the control node as ubuntu@i-0123456789abcdef0",
    );
    expect(said).toContain(
      "on gpu-box: make ssh reach the control node as ubuntu@i-0123456789abcdef0, or run board nodes add again with --tunnel-host and --tunnel-proxy",
    );
    expect(await snapshot()).toEqual(unchanged);
  });

  test("--yes asks for no route: one that doesn't work points at --tunnel-host and --tunnel-proxy", async () => {
    await ownRemote();
    await writeFile(join(remote, ".ssh-unresolvable"), "homelab\n");
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin, "--yes"]);
    // Neither login worked: the worker isn't usable, and the exit code says so.
    expect(t.code).toBe(1);
    expect(t.prompted.filter((q) => q.startsWith("How does") || q.startsWith("A Proxy"))).toEqual(
      [],
    );
    const text = t.out.join("\n");
    expect(text).toContain("gpu-box can't log in to the control node as homelab");
    expect(text).toContain(
      "--yes doesn't ask how gpu-box reaches the control node; pass --tunnel-host (and --tunnel-proxy if it needs a ProxyCommand).",
    );
    expect(
      await Bun.file(
        join(remote, ".config", "systemd", "user", "board-tunnel-engine.service"),
      ).exists(),
    ).toBe(false);
    expect(await read(join(control, ".hc-log"))).toBe("");
  });

  test("a route that doesn't work and no other: no unit, nothing added to the control node, left to do", async () => {
    await ownRemote();
    await writeFile(join(remote, ".ssh-unresolvable"), "homelab\n");
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(1);
    expect(
      await Bun.file(
        join(remote, ".config", "systemd", "user", "board-tunnel-engine.service"),
      ).exists(),
    ).toBe(false);
    expect(await read(join(remote, ".systemctl-log"))).toBe("");
    expect(await read(join(control, ".hc-log"))).toBe("");
    const text = t.out.join("\n");
    expect(text).toContain(
      "on gpu-box: make ssh reach the control node (a host it resolves, a Host in its ~/.ssh/config, or --tunnel-host and --tunnel-proxy), then run board nodes add again",
    );
    expect(text).toContain(
      "The tunnel isn't complete, so gpu-box isn't added to the control node yet",
    );

    // --tunnel-host and --tunnel-proxy give the route without asking.
    const given = await add([
      "gpu-box",
      "--ssh",
      "gpu-box",
      "--tunnel",
      "--tunnel-host",
      "ubuntu@i-0123456789abcdef0",
      "--tunnel-proxy",
      PROXY,
      "--bin",
      boardBin,
    ]);
    expect(given.code).toBe(0);
    expect(given.prompted.some((q) => q.startsWith("How does"))).toBe(false);
    expect(
      await read(join(remote, ".config", "systemd", "user", "board-tunnel-engine.service")),
    ).toContain("-- ubuntu@i-0123456789abcdef0\n");
    expect(await read(join(control, ".hc-log"))).toContain("machine add --name gpu-box");
    expect((await add(["gpu-box", "--tunnel", "--tunnel-proxy", "a\nb"])).code).toBe(2);
  });

  test("a hand-made autossh tunnel for the same ports is replaced only after a yes", async () => {
    const units = join(worker, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    const handMade = join(units, "homelab-tunnel.service");
    const text =
      "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 127.0.0.1:7317:127.0.0.1:7317 -R 127.0.0.1:2222:127.0.0.1:22 homelab\n";
    await writeFile(handMade, text);
    const replace = "Replace homelab-tunnel with the board's tunnel?";

    // A no: kept, the board's unit isn't written, and the control node isn't changed.
    const no = await add(["laptop", "--tunnel", "--bin", boardBin], (q) => q !== replace);
    expect(no.code).toBe(0);
    expect(no.asked).toContain(replace);
    expect(no.out.join("\n")).toContain(
      "it forwards the ports this tunnel needs (-L 7317), and autossh waits longer and longer between tries",
    );
    expect(no.out.join("\n")).toContain("couldn't listen while that one runs, so it isn't written");
    expect(await read(handMade)).toBe(text);
    expect(await Bun.file(join(units, "board-tunnel-engine.service")).exists()).toBe(false);
    expect(await read(join(control, ".hc-log"))).toBe("");

    // A yes: stopped and moved aside, then the board's unit is written and started.
    const yes = await add(["laptop", "--tunnel", "--bin", boardBin]);
    expect(yes.code).toBe(0);
    expect(yes.asked).toContain(replace);
    expect(await Bun.file(handMade).exists()).toBe(false);
    expect(
      await read(join(worker, ".config", "herdr-board", "replaced", "homelab-tunnel.service")),
    ).toBe(text);
    const log = await read(join(worker, ".systemctl-log"));
    expect(log).toContain("--user disable --now homelab-tunnel.service");
    expect(log.indexOf("disable --now homelab-tunnel")).toBeLessThan(
      log.indexOf("restart board-tunnel-engine.service"),
    );
    expect(await read(join(units, "board-tunnel-engine.service"))).toContain("-L 127.0.0.1:7317:");
    expect(await read(join(control, ".hc-log"))).toContain("machine add --name laptop");
  });

  test("a hand-made tunnel next to the board's own unchanged one: replaced, then the board's restarted", async () => {
    expect((await add(["laptop", "--tunnel", "--bin", boardBin])).code).toBe(0);
    const units = join(worker, ".config", "systemd", "user");
    await writeFile(
      join(units, "old-tunnel.service"),
      "[Service]\nExecStart=/usr/bin/ssh -N -L 7317:localhost:7317 homelab\n",
    );
    await writeFile(join(worker, ".systemctl-log"), "");
    const t = await add(["laptop", "--tunnel", "--bin", boardBin]);
    expect(t.asked).toEqual(["Replace old-tunnel with the board's tunnel?"]);
    const log = await read(join(worker, ".systemctl-log"));
    expect(log).toContain("--user disable --now old-tunnel.service");
    expect(log).toContain("--user restart board-tunnel-engine.service");
  });

  test("a machine whose herdr-core hc knows already: forgotten, then added at the new target", async () => {
    await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    await writeFile(join(control, ".hc-same-core"), "gpu-box");
    const target = `${USER}@127.0.0.1:${tunnelPort("gpu-box")}`;
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(0);
    expect(t.asked).toContain("Replace gpu-box in the control node's herdr-core?");
    expect(await read(join(control, ".hc-names"))).toBe(`gpu-box ssh://${target}\n`);
    expect((await read(join(control, ".hc-log"))).trim().split("\n").slice(-2)).toEqual([
      "machine rm gpu-box",
      `machine add --name gpu-box ${target}`,
    ]);
    expect(t.out.join("\n")).toContain(
      `herdr-core on the control node reaches gpu-box as ${target}.`,
    );
    // Forgetting and adding the machine again are steps of their own.
    expect(t.steps.slice(-4)).toEqual([
      "Replacing gpu-box's machine in herdr-core on the control node…",
      "Adding gpu-box to herdr-core on the control node again…",
      "Changing the engine's config on homelab…",
      "Restarting the engine on homelab…",
    ]);
    // Again: hc's ssh:// spelling of the same target is no change.
    const again = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
    expect(again.asked).toEqual([]);

    // The new target can't be added after the old one is forgotten: the old one comes back.
    await rm(join(control, ".hc-same-core"));
    await add(["build-vm", "--ssh", "gpu-box", "--bin", boardBin]);
    await writeFile(join(control, ".hc-same-core"), "build-vm");
    await fakeProgram(join(fakeBin, "sleep"), "#!/bin/sh\n");
    const hc = join(control, ".local", "bin", "hc");
    await fakeProgram(
      hc,
      HC.replace(
        'echo "$*" >> "$HOME/.hc-log"\n        case "$5"',
        '[ "$5" = gpu-box ] || { echo "hc: unreachable" >&2; exit 1; }\n        echo "$*" >> "$HOME/.hc-log"\n        case "$5"',
      ),
    );
    const failed = await add([
      "build-vm",
      "--ssh",
      "gpu-box",
      "--tunnel",
      "--port",
      "21000",
      "--bin",
      boardBin,
    ]);
    expect(failed.code).toBe(1);
    expect(failed.out.join("\n")).toContain("herdr-core there reaches build-vm as gpu-box again");
    expect(await read(join(control, ".hc-names"))).toContain("build-vm gpu-box\n");
  });

  test("a machine that is both client and worker, and a worker added from it: reruns ask nothing and change nothing", async () => {
    await ownRemote();
    await writeFile(join(remote, ".ssh-unresolvable"), "homelab\n");
    const fetch = await engineInstalled();
    const setup = () =>
      board(["setup", "--engine", "homelab", "--reach", "tunnel"], () => true, defaultPrompt, {
        fetch,
      });
    const route = (q: string) =>
      q.startsWith("How does gpu-box")
        ? "ubuntu@i-0123456789abcdef0"
        : q.startsWith("A ProxyCommand")
          ? PROXY
          : defaultPrompt(q);
    expect((await setup()).code).toBe(0);
    expect((await add(["laptop", "--tunnel", "--bin", boardBin])).code).toBe(0);
    expect(
      (
        await add(
          ["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin],
          () => true,
          [],
          route,
        )
      ).code,
    ).toBe(0);

    // One line for this machine's key, the worker's, which reaches the engine too.
    const keys = (await read(join(control, ".ssh", "authorized_keys"))).trim().split("\n");
    const laptop = tunnelPort("laptop");
    const gpu = tunnelPort("gpu-box");
    expect(laptop).not.toBe(gpu);
    expect(keys.filter((l) => l.includes(`permitlisten="127.0.0.1:${laptop}"`))).toHaveLength(1);
    expect(keys.filter((l) => l.includes(`permitlisten="127.0.0.1:${gpu}"`))).toHaveLength(1);
    expect(keys.some((l) => l.includes('permitlisten="127.0.0.1:1"'))).toBe(false);

    const before = await snapshot();
    for (const rerun of [
      setup,
      () => add(["laptop", "--tunnel", "--bin", boardBin]),
      () =>
        add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin], () => true, [], route),
      setup,
    ]) {
      const t = await rerun();
      expect(t.code).toBe(0);
      expect(t.asked).toEqual([]);
      expect(t.prompted).toEqual([]);
      expect(await snapshot()).toEqual(before);
    }
    expect(await read(join(control, ".hc-log"))).toBe(
      `machine add --name laptop ${USER}@127.0.0.1:${laptop}\nmachine add --name gpu-box ${USER}@127.0.0.1:${gpu}\n`,
    );
    // Several runs of setup and nodes add with real shells: slow on a busy machine.
  }, 30_000);

  test("on macOS (launchd): board setup keeps the worker's agent and its key line", async () => {
    await fakeProgram(join(fakeBin, "uname"), UNAME.replace("echo Linux", "echo Darwin"));
    await fakeProgram(join(fakeBin, "launchctl"), LOG("launchctl"));
    const fetch = await engineInstalled();
    const setup = () =>
      board(["setup", "--engine", "homelab", "--reach", "tunnel"], () => true, defaultPrompt, {
        fetch,
        platform: "darwin",
      });
    expect((await setup()).code).toBe(0);
    const plist = join(worker, "Library", "LaunchAgents", "dev.herdr.board-tunnel.engine.plist");
    expect(await read(plist)).not.toContain("<string>-R</string>");

    const t = await add(["laptop", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(0);
    expect(t.asked).toContain("Log in once, write it and start the tunnel on this machine?");
    expect(await read(plist)).toContain(
      `<string>-R</string>\n    <string>127.0.0.1:${tunnelPort("laptop")}:127.0.0.1:22</string>`,
    );
    expect(await read(join(worker, ".launchctl-log"))).toContain("bootstrap gui/");

    const before = await snapshot();
    const again = await setup();
    expect(again.asked).toEqual([]);
    expect(again.out.join("\n")).toContain(
      "Kept ~/Library/LaunchAgents/dev.herdr.board-tunnel.engine.plist: its tunnel reaches the engine at 127.0.0.1:7317 already.",
    );
    expect(again.out.join("\n")).toContain("which a worker's tunnel from here uses too");
    expect((await add(["laptop", "--tunnel", "--bin", boardBin])).asked).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  test("refuses a bad name, a missing way to reach the worker, and a worker that is the control node", async () => {
    expect((await add(["self", "--tunnel"])).code).toBe(2);
    expect((await add(["gpu box", "--tunnel"])).code).toBe(2);
    expect((await add(["gpu-box"])).code).toBe(2);
    await rm(join(configDir, "client.toml"));
    const t = await add(["gpu-box", "--tunnel"]);
    expect(t.code).toBe(2);
    expect(t.out.join("\n")).toContain("--tunnel needs the control node's SSH host");
  });
});

describe("board nodes add: what the guided setup's hand run found (#255)", () => {
  const configPath = () => join(control, ".config", "herdr-board", "config.toml");
  /** A board that runs only where bun is, which a non-interactive shell doesn't find. */
  const WRAPPER = '#!/bin/sh\nexec bun-not-on-this-path "$HOME/src/board.ts" "$@"\n';

  test("a step that fails is left to do, with the steps after it, and the run goes on", async () => {
    await writeFile(join(control, ".hc-fail-add"), "");
    const config = await read(configPath());
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(t.code).toBe(1);
    const text = t.out.join("\n");
    expect(text).toContain("Failed: adding gpu-box to the control node's herdr-core:");
    expect(text).toContain("hc: add failed");
    expect(text).toContain(
      "[nodes.gpu-box] isn't added to the engine's config yet; once herdr-core on the control node reaches gpu-box, run board nodes add again",
    );
    expect(t.asked).not.toContain("Add it to ~/.config/herdr-board/config.toml on homelab?");
    expect(t.asked.some((q) => q.startsWith("Restart the engine"))).toBe(false);
    expect(await read(configPath())).toBe(config);
    expect(t.out.at(-1)).toBe(
      "\n2 step(s) left to do by hand (1 of them failed) (above); then run board doctor.",
    );
  });

  test("a board install that fails is left to do, and the control node's side still comes", async () => {
    const broken = join(root, "board-other-platform");
    await fakeProgram(broken, "#!/bin/sh\necho 'cannot execute binary file' >&2\nexit 126\n");
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", broken]);
    expect(t.code).toBe(1);
    const text = t.out.join("\n");
    expect(text).toContain("Failed: installing board on gpu-box:");
    expect(text).toContain(`board nodes setup --on gpu-box --bin ${broken}`);
    expect(await read(join(control, ".hc-log"))).toContain("machine add --name gpu-box gpu-box");
    expect(parseGlobalConfig(await read(configPath())).ok).toBe(true);
    expect(await read(configPath())).toContain("[nodes.gpu-box]");
  });

  test("a board that doesn't run as agents run it is replaced, after a yes", async () => {
    await ownRemote();
    await fakeProgram(join(remote, ".local", "bin", "board"), WRAPPER);
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(t.code).toBe(0);
    const text = t.out.join("\n");
    expect(text).toContain(
      `board on gpu-box (${remote}/.local/bin/board) doesn't run in a non-interactive shell, as agents run it:`,
    );
    expect(text).toContain("bun-not-on-this-path");
    expect(t.asked).toContain(
      "Install board on gpu-box (~/.local/bin/board, as board nodes setup)?",
    );
    expect(await read(join(remote, ".local", "bin", "board"))).toBe(BOARD);
    // Again: it runs now, so it is kept, and nothing is asked.
    const again = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(again.asked).toEqual([]);
    expect(again.out.join("\n")).toContain("board 0.0.0 runs on gpu-box");
  });

  test("a board that still doesn't run after its install (one earlier on the PATH) is a warning, left to do", async () => {
    await ownRemote();
    // A folder the .bashrc puts ahead of ~/.local/bin, with a board that doesn't run.
    const broken = join(remote, "tools");
    await mkdir(broken);
    await fakeProgram(join(broken, "board"), WRAPPER);
    await writeFile(
      join(remote, ".bashrc"),
      `${PATH_LINE}\nexport PATH="$HOME/tools:$PATH"\ncase $- in *i*) ;; *) return;; esac\n`,
    );
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    const text = t.out.join("\n");
    expect(await read(join(remote, ".local", "bin", "board"))).toBe(BOARD);
    expect(text).toContain(
      `Warning: board is installed on gpu-box, but the board a non-interactive shell there runs, as agents run it, is ${broken}/board, which comes first on that PATH, and it doesn't run:`,
    );
    expect(text).toContain(
      `on gpu-box: make a non-interactive shell run ~/.local/bin/board as board (remove or fix ${broken}/board, or put ~/.local/bin first on that PATH), then run board nodes add again`,
    );
  });

  test("on this machine, a compiled board copies itself over one that doesn't run", async () => {
    await fakeProgram(join(worker, ".local", "bin", "board"), WRAPPER);
    const t = await board(["nodes", "add", "gpu-box", "--tunnel"], () => true, defaultPrompt, {
      compiled: true,
      execPath: boardBin,
    });
    expect(t.code).toBe(0);
    expect(t.out.join("\n")).toContain("doesn't run in a non-interactive shell");
    expect(t.asked).toContain(`Copy ${boardBin} to ~/.local/bin/board on this machine (gpu-box)?`);
    expect(await read(join(worker, ".local", "bin", "board"))).toBe(BOARD);
  });

  test("git's identity: an email alone asks for the name; something else says why and asks again", async () => {
    const answers = ["agent@example.com", "Dev Agent"];
    const t = await add(
      ["gpu-box", "--ssh", "gpu-box", "--bin", boardBin],
      () => true,
      [],
      (q) => (q.startsWith("git on") || q.startsWith("The name") ? answers.shift() : undefined),
    );
    expect(t.code).toBe(0);
    expect(t.prompted).toContain(
      "The name to go with agent@example.com (git's user.name), or empty to skip:",
    );
    expect(await read(join(worker, ".gitconfig"))).toContain("name = Dev Agent");
    expect(await read(join(worker, ".gitconfig"))).toContain("email = agent@example.com");

    await rm(join(worker, ".gitconfig"));
    const tries = ["Dev Agent", "Dev Agent <agent@example.com>"];
    const second = await add(
      ["gpu-box", "--ssh", "gpu-box", "--bin", boardBin],
      () => true,
      [],
      (q) => (q.startsWith("git on") ? tries.shift() : undefined),
    );
    expect(second.out.join("\n")).toContain(
      '"Dev Agent" isn\'t Name <email> (for example: Dev Agent <agent@example.com>) or an email.',
    );
    expect(second.prompted.filter((q) => q.startsWith("git on"))).toHaveLength(2);
    expect(await read(join(worker, ".gitconfig"))).toContain("email = agent@example.com");
  });

  test("what board nodes check finds is a warning, as board doctor says it", async () => {
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    const text = t.out.join("\n");
    expect(text).toContain("Warning: trust");
    expect(text).not.toContain("Not ready yet: trust");
  });

  test("the control node may run the engine only: runs go to the worker", async () => {
    const t = await add(
      ["gpu-box", "--ssh", "gpu-box", "--bin", boardBin],
      () => true,
      [],
      (q) => (q.startsWith("Does the control node") ? "control" : defaultPrompt(q)),
    );
    expect(t.code).toBe(0);
    expect(t.prompted).toContain(
      "Does the control node (homelab) take agent runs too? worker (it needs board and git's identity there, as every worker does), or control (the engine only; runs go to gpu-box) [worker]:",
    );
    const config = await read(configPath());
    expect(config).toStartWith(
      'data_dir = "~/.local/share/herdr-board"\nbind = "127.0.0.1:7317"\ndefault_node = "gpu-box"\n',
    );
    const parsed = parseGlobalConfig(config);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.default_node).toBe("gpu-box");
      expect(parsed.value.nodes?.self).toEqual({ roles: ["control"] });
    }
    expect(await Bun.file(join(control, ".restarted")).exists()).toBe(true);
    // Again: the control node is declared, so nothing is asked.
    const again = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(again.asked).toEqual([]);
    expect(again.prompted.some((q) => q.startsWith("Does the control node"))).toBe(false);
    expect(await read(configPath())).toBe(config);
  });

  test("by default (no answer) the control node stays a worker too", async () => {
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    expect(t.prompted.some((q) => q.startsWith("Does the control node"))).toBe(true);
    const parsed = parseGlobalConfig(await read(configPath()));
    expect(parsed.ok && parsed.value.nodes?.self).toEqual({ roles: ["control", "worker"] });
    expect(parsed.ok && parsed.value.default_node).toBeUndefined();
  });

  test("with --yes the control node stays a worker, and how to make it the engine only is said", async () => {
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin, "--yes"]);
    expect(t.prompted.some((q) => q.startsWith("Does the control node"))).toBe(false);
    expect(t.out.join("\n")).toContain(
      'Note: with --yes the control node (homelab) stays a worker too, so it needs board and git\'s identity, as every worker does. For the engine only, change [nodes.self] in ~/.config/herdr-board/config.toml there to roles = ["control"] and add default_node = "gpu-box" at the top, then restart the engine.',
    );
    const parsed = parseGlobalConfig(await read(configPath()));
    expect(parsed.ok && parsed.value.nodes?.self).toEqual({ roles: ["control", "worker"] });
  });

  test("the control node's key and authorized_keys that can't be written each leave their own step to do", async () => {
    // ~/.ssh on the control node is a file: no key can be made, no line written.
    await rm(join(control, ".ssh"), { recursive: true });
    await writeFile(join(control, ".ssh"), "not a folder\n");
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(1);
    const text = t.out.join("\n");
    expect(text).toContain("Failed: changing ~/.ssh/authorized_keys on homelab:");
    expect(text).toContain(
      "add this line to ~/.ssh/authorized_keys on the control node: restrict,port-forwarding,",
    );
    expect(text).toContain("Failed: making an SSH key on homelab:");
    expect(text).toContain(
      "on the control node: ssh-keygen -t ed25519; then run board nodes add again",
    );
    expect(text).not.toContain("Failed: setting up the tunnel");
    expect(text).not.toContain("set up gpu-box's tunnel to the control node");
    expect(text).toContain(
      "The tunnel isn't complete, so gpu-box isn't added to the control node yet",
    );
    expect(await read(join(control, ".hc-log"))).not.toContain("machine add");
    expect(t.out.at(-1)).toContain("(2 of them failed)");
  });

  test("the worker's authorized_keys that can't be written leaves its own step to do", async () => {
    // authorized_keys on the worker is a folder: the control node's key can't go in.
    await mkdir(join(worker, ".ssh", "authorized_keys"), { recursive: true });
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(1);
    const text = t.out.join("\n");
    expect(text).toMatch(/Failed: changing ~\/\.ssh\/authorized_keys on [^:]*:/);
    expect(text).toContain("add this line to ~/.ssh/authorized_keys on ");
    expect(text).not.toContain("Failed: setting up the tunnel");
    expect(text).toContain(
      "The tunnel isn't complete, so gpu-box isn't added to the control node yet",
    );
    expect(await read(join(control, ".hc-log"))).not.toContain("machine add");
  });

  test("sshd on the control node that keeps dead sessions is a warning, left to do", async () => {
    await writeFile(join(control, ".sshd-alive-off"), "");
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(0);
    const text = t.out.join("\n");
    expect(text).toContain(
      "Warning: sshd on the control node keeps a dead session forever (ClientAliveInterval 0)",
    );
    expect(text).toContain(
      "printf 'ClientAliveInterval 15\\nClientAliveCountMax 4\\n' | sudo tee /etc/ssh/sshd_config.d/10-board-tunnels.conf && sudo systemctl reload ssh",
    );
    // The worker is added all the same: the tunnel works until its network goes.
    expect(await read(join(control, ".hc-log"))).toContain("machine add --name gpu-box");
    expect(t.out.at(-1)).toBe("\n1 step(s) left to do by hand (above); then run board doctor.");
  });

  test("sshd's setting that can't be read is a warning, its check and fix left to do", async () => {
    await writeFile(join(control, ".sshd-unreadable"), "");
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(0);
    const text = t.out.join("\n");
    expect(text).toContain(
      "Warning: couldn't read sshd's ClientAliveInterval on the control node (no answer)",
    );
    expect(text).toContain(
      "on the control node, if sudo sshd -T | grep clientaliveinterval says 0: printf 'ClientAliveInterval 15\\nClientAliveCountMax 4\\n' | sudo tee /etc/ssh/sshd_config.d/10-board-tunnels.conf && sudo systemctl reload ssh",
    );
    expect(t.out.at(-1)).toBe("\n1 step(s) left to do by hand (above); then run board doctor.");
  });

  test("a tunnel that fails part-way names no placeholder port in what is left to do", async () => {
    await mkdir(join(control, ".ssh"), { recursive: true });
    await writeFile(
      join(control, ".ssh", "authorized_keys"),
      'restrict,port-forwarding,permitlisten="127.0.0.1:20500",command="/bin/false" ssh-ed25519 AAAAother board-tunnel other\n',
    );
    const t = await add(
      ["gpu-box", "--ssh", "gpu-box", "--tunnel", "--port", "20500", "--bin", boardBin],
      () => true,
      ["--json"],
    );
    expect(t.code).toBe(1);
    const text = t.out.join("\n");
    expect(text).toContain("Failed: setting up the tunnel: port 20500 on");
    expect(text).not.toContain("<port>");
    expect(text).toContain(
      "once the tunnel is complete, run board nodes add again: it adds gpu-box to the control node's herdr-core, adds [nodes.gpu-box]",
    );
    const json = JSON.parse(t.out.at(-1) as string);
    expect(json.machine).toBeNull();
    expect(json.port).toBeNull();
  });
});

describe("hcWhy", () => {
  test("says the message and hint of hc's JSON-RPC error, not the JSON", () => {
    const error = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32000,
        message: "can't reach gpu-box",
        data: { kind: "unreachable", hint: "check ssh gpu-box" },
      },
    });
    expect(hcWhy({ code: 1, stdout: "", stderr: `${error}\n` })).toBe(
      "can't reach gpu-box (check ssh gpu-box)",
    );
    expect(
      hcWhy({
        code: 1,
        stdout: `${JSON.stringify({ error: { message: "no such core" } })}\n`,
        stderr: "",
      }),
    ).toBe("no such core");
  });

  test("anything else is said as it was printed", () => {
    expect(hcWhy({ code: 1, stdout: "", stderr: "hc: add failed\n" })).toBe("hc: add failed");
    expect(hcWhy({ code: 1, stdout: "", stderr: "{not json\n" })).toBe("{not json");
    expect(hcWhy({ code: 2, stdout: "", stderr: "" })).toBe("exit code 2");
  });
});

describe("clientAliveScript", () => {
  const run = async (files: Record<string, string>) => {
    const dir = await mkdtemp(join(root, "etc-ssh-"));
    await mkdir(join(dir, "sshd_config.d"));
    for (const [path, text] of Object.entries(files)) await writeFile(join(dir, path), text);
    // An sshd that may not answer -T (not root), as on the control node.
    await fakeProgram(join(fakeBin, "sshd"), "#!/bin/sh\nexit 1\n");
    const proc = Bun.spawnSync(["sh", "-s"], {
      stdin: new TextEncoder().encode(clientAliveScript(dir)),
      env: { PATH: `${fakeBin}:/usr/bin:/bin` },
    });
    return proc.stdout.toString().trim();
  };

  test("the first value wins: drop-ins before sshd_config, a Match block ends a file", async () => {
    expect(
      await run({
        "sshd_config.d/10-board.conf": "ClientAliveInterval 15\n",
        sshd_config: "Include /etc/ssh/sshd_config.d/*.conf\nClientAliveInterval 0\n",
      }),
    ).toBe("interval=15");
    expect(await run({ sshd_config: "Match User git\n  ClientAliveInterval 30\n" })).toBe(
      "interval=0",
    );
    expect(await run({ sshd_config: "clientaliveinterval 60\n" })).toBe("interval=60");
  });
});
