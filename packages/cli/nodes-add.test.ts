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
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { parseGlobalConfig } from "@herdr-board/core";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";
import { PATH_LINE, tunnelPort } from "./setup/files.ts";

/** `hc machine <op>` fails when `~/.hc-fail-<op>` exists. */
const HC = `#!/bin/sh
names="$HOME/.hc-names"
case "$1" in
  --version) echo "hc 0.1.23" ;;
  machine)
    if [ -f "$HOME/.hc-fail-$2" ]; then echo "hc: $2 failed" >&2; exit 1; fi
    case "$2" in
      ls) printf '{"machines":['; sep=""; [ -f "$names" ] && while read -r n t; do printf '%s{"name":"%s","target":"%s"}' "$sep" "$n" "$t"; sep=","; done < "$names"; echo ']}' ;;
      add) echo "$*" >> "$HOME/.hc-log"; echo "$4 $5" >> "$names" ;;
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
 * known_hosts, or fails when `~/.ssh-fails` exists.
 */
const SSH = (hostKey: string) => `#!/bin/sh
echo "$*" >> "$HOME/.ssh-log"
case " $* " in
  *StrictHostKeyChecking=accept-new*)
    port=""; prev=""
    for a in "$@"; do [ "$prev" = "-p" ] && port="$a"; prev="$a"; done
    if [ -n "$port" ] && [ -f "$HOME/.ssh-fails" ]; then
      echo "ssh: connect to host 127.0.0.1 port $port: Connection refused" >&2; exit 255
    fi
    if [ -n "$port" ]; then
      mkdir -p "$HOME/.ssh"
      echo "[127.0.0.1]:$port ${hostKey}" >> "$HOME/.ssh/known_hosts"
    fi ;;
esac
`;

const UNAME = `#!/bin/sh
case "$1" in -s) echo Linux ;; *) PATH=/usr/bin:/bin exec uname "$@" ;; esac
`;

let root: string;
let worker: string;
let control: string;
let configDir: string;
let fakeBin: string;
let boardBin: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "board-add-"));
  worker = join(root, "worker");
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
  const script = async (path: string, text: string) => {
    await writeFile(path, text);
    await chmod(path, 0o755);
  };
  await script(join(fakeBin, "ssh"), SSH(await key()));
  await script(join(fakeBin, "uname"), UNAME);
  await script(join(fakeBin, "systemctl"), LOG("systemctl"));
  await script(join(fakeBin, "loginctl"), "#!/bin/sh\necho yes\n");
  await script(join(worker, ".local", "bin", "hc"), HC);
  await script(join(control, ".local", "bin", "hc"), HC);
  await script(
    join(control, ".local", "bin", "board-engine-start"),
    '#!/bin/sh\ntouch "$HOME/.restarted"\necho "board-engine listening on http://127.0.0.1:7317"\n',
  );
  boardBin = join(root, "board");
  await script(boardBin, BOARD);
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

async function add(
  args: string[],
  answer: (question: string) => boolean | undefined = () => true,
  options: string[] = [],
) {
  const out: string[] = [];
  const asked: string[] = [];
  const exec = async (
    argv: readonly string[],
    opts: { input?: string } = {},
  ): Promise<ExecResult> => {
    if (argv[0] === "sh") return runIn(worker, opts.input);
    if (argv[0] === "scp") {
      const [from, to] = argv.slice(-2) as [string, string];
      expect(to.startsWith("gpu-box:")).toBe(true);
      await Bun.write(join(worker, to.slice("gpu-box:".length)), Bun.file(from));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (argv.at(-3) === "gpu-box") return runIn(worker, opts.input, true);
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
  const code = await main([...options, "nodes", "add", ...args], {
    home: worker,
    configDir,
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(`err: ${t}`),
    exec,
    platform: "linux",
    ask: async (q) => {
      asked.push(q);
      return answer(q);
    },
    prompt: async () => "Dev Agent <agent@example.com>",
  });
  return { code, out, asked };
}

const read = (path: string) => readFile(path, "utf8").catch(() => "");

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
    expect(service.code).toBe(0);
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
    expect(await read(join(control, ".hc-names"))).toBe(`gpu-box ${tunnelTarget}\n`);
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
        `gpu-box gpu-box\ngpu-box-board-new ${target()}\n`,
      );
    });

    test("the rename fails: the worker is known under the temporary name, with how to finish", async () => {
      const text = await replace("rename");
      expect(text).toContain(
        `herdr-core there has forgotten gpu-box (gpu-box) and knows the worker only as gpu-box-board-new (${target()}); to finish: hc machine rename 'gpu-box-board-new' 'gpu-box'`,
      );
      expect(await read(join(control, ".hc-names"))).toBe(`gpu-box-board-new ${target()}\n`);

      // A rerun clears the temporary machine first, and finishes.
      await rm(join(control, ".hc-fail-rename"));
      await writeFile(
        join(control, ".hc-names"),
        `gpu-box gpu-box\ngpu-box-board-new ${target()}\n`,
      );
      const again = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
      expect(again.code).toBe(0);
      expect(await read(join(control, ".hc-names"))).toBe(`gpu-box ${target()}\n`);
    });
  });

  test("a machine known under another target is kept when the login through the tunnel failed", async () => {
    await add(["gpu-box", "--ssh", "gpu-box", "--bin", boardBin]);
    const log = await read(join(control, ".hc-log"));
    await writeFile(join(control, ".ssh-fails"), "");
    // The control node retries its login; no need to wait here.
    await writeFile(join(fakeBin, "sleep"), "#!/bin/sh\n");
    await chmod(join(fakeBin, "sleep"), 0o755);
    const t = await add(["gpu-box", "--ssh", "gpu-box", "--tunnel", "--bin", boardBin]);
    expect(t.code).toBe(0);
    expect(t.asked).not.toContain("Replace gpu-box in the control node's herdr-core?");
    expect(await read(join(control, ".hc-names"))).toBe("gpu-box gpu-box\n");
    expect(await read(join(control, ".hc-log"))).toBe(log);
    const text = t.out.join("\n");
    expect(text).toContain(
      "Warning: the control node can't log in to gpu-box through the tunnel yet",
    );
    expect(text).toContain(
      "herdr-core on the control node knows gpu-box as gpu-box; it is kept, since the control node couldn't log in to gpu-box through the tunnel.",
    );
    expect(text).toMatch(/\d+ step\(s\) left to do by hand/);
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
