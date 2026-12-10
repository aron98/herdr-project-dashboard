/**
 * `board nodes add <name> --tunnel` (§4.6) on a pretend worker (this
 * machine) and a pretend control node (over "SSH"): temporary home folders
 * whose scripts run in the real `sh`, with the real `ssh-keygen` and `git`,
 * and fake `hc`, `ssh`, `systemctl` and `loginctl` that log what they're
 * asked.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { parseGlobalConfig } from "@herdr-board/core";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";
import { PATH_LINE, tunnelPort } from "./setup/files.ts";

const HC = `#!/bin/sh
names="$HOME/.hc-names"
case "$1" in
  --version) echo "hc 0.1.23" ;;
  machine)
    case "$2" in
      ls) printf '{"machines":['; sep=""; [ -f "$names" ] && while read -r n; do printf '%s{"name":"%s"}' "$sep" "$n"; sep=","; done < "$names"; echo ']}' ;;
      add) echo "$*" >> "$HOME/.hc-log"; echo "$4" >> "$names" ;;
    esac ;;
esac
`;

/** The worker's board: answers `nodes check` with a trust problem until `--trust`. */
const BOARD = `#!/bin/sh
case " $* " in
  *" nodes check "*)
    echo "$*" >> "$HOME/.board-log"
    case " $* " in *" --trust "*) touch "$HOME/.trusted" ;; esac
    if [ -f "$HOME/.trusted" ]; then t=true; else t=false; fi
    echo '{"findings":[{"check":"agent claude","ok":true,"message":"claude is here"},{"check":"trust claude","ok":'"$t"',"message":"trust"}]}' ;;
  *) echo 0.0.0 ;;
esac
`;

/** The user scripts run as: `id -un` there. */
const USER = userInfo().username;

const LOG = (name: string) => `#!/bin/sh\necho "$*" >> "$HOME/.${name}-log"\n`;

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
  await script(join(fakeBin, "ssh"), LOG("ssh"));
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

async function add(args: string[], answer: (question: string) => boolean | undefined = () => true) {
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
  const code = await main(["nodes", "add", ...args], {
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
      "Add it to ~/.ssh/authorized_keys on homelab?",
      "Add it to ~/.ssh/authorized_keys on this machine?",
      "Write it and start the tunnel on this machine?",
      "Add gpu-box to the control node's herdr-core?",
      "Add it to ~/.config/herdr-board/config.toml on homelab?",
      expect.stringContaining("Restart the engine on homelab"),
    ]);
    expect(t.out.at(-1)).toBe("\nDone. Check it with: board doctor");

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
    const t = await add(["gpu-box", "--tunnel", "--bin", boardBin], () => false);
    expect(t.code).toBe(0);
    expect(await read(join(control, ".ssh", "authorized_keys"))).toBe("");
    expect(await read(join(worker, ".ssh", "authorized_keys"))).toBe("");
    expect(await read(join(control, ".config", "herdr-board", "config.toml"))).toBe(config);
    expect(await read(join(control, ".hc-log"))).toBe("");
    expect(
      await Bun.file(
        join(worker, ".config", "systemd", "user", "board-tunnel-engine.service"),
      ).exists(),
    ).toBe(false);
    expect(await read(join(worker, ".bashrc"))).not.toContain(PATH_LINE);
    const text = t.out.join("\n");
    expect(text).toContain(
      "add this line to ~/.ssh/authorized_keys on the control node: restrict,port-forwarding",
    );
    expect(text).toContain("on the control node: hc machine add --name 'gpu-box'");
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
