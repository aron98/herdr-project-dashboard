/**
 * `board setup` (§4.7). Here: the config, the data folder and `board engine
 * start` through the fake runtime, whose `board-engine` program starts the
 * real engine in this process. On another machine: this machine's tunnel
 * (key, restricted line there, unit here), then `board engine install`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { settingsVersion } from "@herdr-board/engine";
import { type Engine, startEngine } from "@herdr-board/engine/main";
import { fakeProgram } from "../../test/fake-program.ts";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { ENGINE_TERMINAL_NAME } from "./commands/engine.ts";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";
import { Progress } from "./progress.ts";
import {
  type FakeTailscale,
  fakeTailscale,
  RUNNING,
  TAILNET_NAME,
} from "./setup/fake-tailscale.test-helpers.ts";
import { tunnelServiceFile } from "./setup/files.ts";

/**
 * ssh: logs; a login with a key (`-i`) is refused, as sshd refuses it, unless
 * the key is in `~/.ssh/authorized_keys` on the machine (`homelab`, here).
 */
const SSH = `#!/bin/sh
echo "$*" >> "$HOME/.ssh-log"
key=""; prev=""
for a in "$@"; do [ "$prev" = "-i" ] && key="$a"; prev="$a"; done
if [ -n "$key" ]; then
  blob=$(cut -d' ' -f2 "$key.pub" 2>/dev/null)
  if [ -z "$blob" ] || ! grep -qF "$blob" "$HOME/homelab/.ssh/authorized_keys" 2>/dev/null; then
    echo "dev@homelab: Permission denied (publickey)." >&2; exit 255
  fi
fi
`;

let home: string;
let node: string;
let fakeBin: string;
let configDir: string;
let runtime: FakeRuntime;
let engine: Engine | undefined;

beforeEach(async () => {
  home = await tempDir();
  node = join(home, "homelab");
  fakeBin = join(home, "fakebin");
  configDir = join(home, ".config", "herdr-board");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(node, { recursive: true });
  for (const [name, text] of [
    ["ssh", SSH],
    ["systemctl", '#!/bin/sh\necho "$*" >> "$HOME/.systemctl-log"\n'],
  ] as const) {
    await fakeProgram(join(fakeBin, name), text);
  }
  runtime = new FakeRuntime();
  runtime.program(ENGINE_TERMINAL_NAME, {
    start: async (terminal) => {
      try {
        engine = await startEngine({
          update: false,
          home,
          configDir,
          runtime: () => runtime,
          nodeCheckInterval: 3_600_000,
          store: { commitInterval: 3_600_000, watchDebounce: 20 },
        });
      } catch (error) {
        terminal.print(`board-engine: ${(error as Error).message}`).exit(1);
      }
    },
  });
});

afterEach(async () => {
  await engine?.stop();
  engine = undefined;
  await removeDir(home);
});

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = server.port as number;
  server.stop(true);
  return p;
}

function runIn(at: string, input: string | undefined): ExecResult {
  const proc = Bun.spawnSync(["sh", "-s"], {
    cwd: at,
    stdin: new TextEncoder().encode(input ?? ""),
    env: { HOME: at, PATH: `${fakeBin}:/usr/bin:/bin` },
  });
  return {
    code: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

async function setup(
  args: string[],
  answers: {
    ask?: (q: string) => boolean;
    prompts?: string[];
    fetch?: typeof fetch;
    progress?: Progress;
    /** Answers a script instead of the machine's shell. */
    script?: (input: string) => ExecResult | undefined;
    startTimeoutMs?: number;
    /** Pretend this board is a compiled binary. */
    compiled?: boolean;
  } = {},
) {
  const out: string[] = [];
  const asked: string[] = [];
  const prompts = [...(answers.prompts ?? [])];
  const code = await main(["setup", ...args], {
    home,
    configDir,
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(`err: ${t}`),
    progress: answers.progress ?? new Progress((t) => out.push(`step: ${t}`)),
    runtime: () => runtime,
    startTimeoutMs: answers.startTimeoutMs ?? 5_000,
    startPollMs: 20,
    platform: "linux",
    exec: async (argv, opts = {}) => {
      const faked = answers.script?.(opts.input ?? "");
      if (faked) return faked;
      if (argv[0] === "sh") return runIn(home, opts.input);
      if (argv[0] === "scp") {
        const [from, to] = argv.slice(-2) as [string, string];
        await Bun.write(join(node, to.slice("homelab:".length)), Bun.file(from));
        return { code: 0, stdout: "", stderr: "" };
      }
      expect(argv.slice(-3)).toEqual(["homelab", "sh", "-s"]);
      return runIn(node, opts.input);
    },
    ask: async (q) => {
      asked.push(q);
      return answers.ask ? answers.ask(q) : true;
    },
    prompt: async () => prompts.shift(),
    ...(answers.fetch ? { fetch: answers.fetch } : {}),
    ...(answers.compiled ? { compiled: true } : {}),
  });
  const steps = out.filter((l) => l.startsWith("step: ")).map((l) => l.slice("step: ".length));
  return { code, out: out.join("\n"), asked, steps };
}

const read = (path: string) => readFile(path, "utf8").catch(() => "");

describe("board setup, the engine here", () => {
  test("creates the config with the address, lays out the data folder, starts the engine, writes client.toml", async () => {
    const port = freePort();
    const t = await setup([
      "--engine",
      "here",
      "--reach",
      "network",
      "--bind",
      `127.0.0.1:${port}`,
    ]);
    expect(t.out).not.toContain("err:");
    expect(t.code).toBe(0);
    expect(await read(join(configDir, "config.toml"))).toContain(`bind = "127.0.0.1:${port}"`);
    expect((await stat(join(home, ".local", "share", "herdr-board", ".git"))).isDirectory()).toBe(
      true,
    );
    expect(runtime.callsOf("start")).toHaveLength(1);
    expect(await read(join(configDir, "client.toml"))).toBe(
      `# Written by board setup (spec §4.7, §12.4).\nurl = "http://127.0.0.1:${port}"\n`,
    );
    expect(t.asked).toEqual([
      "Create it?",
      `Write ${join(configDir, "client.toml")} so this machine's board and the mods use http://127.0.0.1:${port}?`,
    ]);
    expect(t.out).toContain("Next, add each worker: board nodes add <name> --ssh <worker>");
    // Starting the engine is the one long step here, announced before it runs.
    expect(t.steps).toEqual(["Starting board-engine on this machine…"]);
  });

  test("an engine that doesn't start ends its step as failed", async () => {
    runtime.program(ENGINE_TERMINAL_NAME, {
      start: async (terminal) => {
        terminal.print("board-engine: the address is in use").exit(1);
      },
    });
    const writes: string[] = [];
    const t = await setup(
      ["--engine", "here", "--reach", "network", "--bind", `127.0.0.1:${freePort()}`],
      { progress: new Progress(() => {}, { write: (w) => writes.push(w) }) },
    );
    expect(t.code).not.toBe(0);
    expect(writes.join("")).toMatch(/Starting board-engine on this machine… failed \(\d+ s\)\n/);
  });

  test("asks where and how, and asks Tailscale for the address; a no creates nothing", async () => {
    await writeFile(join(fakeBin, "tailscale"), "#!/bin/sh\necho 100.64.0.5\n");
    await chmod(join(fakeBin, "tailscale"), 0o755);
    const t = await setup([], { prompts: ["here", "tailscale"], ask: () => false });
    expect(t.out).toContain("The engine: this machine, listening on 100.64.0.5:7317 (tailscale)");
    expect(t.out).toContain('bind = "100.64.0.5:7317"');
    expect(t.code).toBe(1);
    expect(await read(join(configDir, "config.toml"))).toBe("");
    expect(runtime.callsOf("start")).toHaveLength(0);
    // Asking Tailscale is a step of its own; nothing is started after a no.
    expect(t.steps).toEqual(["Asking this machine for its Tailscale address…"]);
  });

  test("a config with another address, a LAN address without TLS and an unknown --reach are refused", async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.toml"), 'bind = "127.0.0.1:7400"\n');
    const other = await setup([
      "--engine",
      "here",
      "--reach",
      "network",
      "--bind",
      "127.0.0.1:7500",
    ]);
    expect(other.code).toBe(1);
    expect(other.out).toContain('has bind = "127.0.0.1:7400"; set it to "127.0.0.1:7500" there');
    await rm(join(configDir, "config.toml"));
    const lan = await setup([
      "--engine",
      "here",
      "--reach",
      "network",
      "--bind",
      "192.168.1.10:7317",
    ]);
    expect(lan.code).toBe(1);
    expect(lan.out).toContain("plain HTTP is allowed only on loopback and Tailscale");
    expect(lan.out).toContain("tls_cert and tls_key first");
    expect((await setup(["--engine", "here", "--reach", "carrier-pigeon"])).code).toBe(2);
  });
});

describe("board setup, the engine on another machine, through tunnels", () => {
  test("a tunnel key that may only reach the engine there, a unit here, then board engine install", async () => {
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install the engine"),
    });
    expect(t.code).toBe(0);
    const pub = (await read(join(home, ".ssh", "board-tunnel-engine.pub")))
      .split(" ")
      .slice(0, 2)
      .join(" ");
    expect(pub).toStartWith("ssh-ed25519 ");
    expect((await read(join(node, ".ssh", "authorized_keys"))).trim()).toBe(
      `restrict,port-forwarding,permitopen="127.0.0.1:7317",permitlisten="127.0.0.1:1",command="/bin/false" ${pub} board-tunnel client`,
    );
    const unit = await read(
      join(home, ".config", "systemd", "user", "board-tunnel-engine.service"),
    );
    expect(unit).toContain("-L 127.0.0.1:7317:127.0.0.1:7317 -- homelab");
    expect(unit).not.toContain(" -R ");
    expect(await read(join(home, ".systemctl-log"))).toContain(
      "--user restart board-tunnel-engine.service",
    );
    // The first login accepted the host key, with the tunnel's key.
    expect(await read(join(home, ".ssh-log"))).toContain("StrictHostKeyChecking=accept-new");
    expect(t.asked).toEqual([
      "Make it (~/.ssh/board-tunnel-engine)?",
      "Add it to ~/.ssh/authorized_keys on homelab?",
      "Log in once, write it and start the tunnel?",
      "Install the engine on homelab?",
    ]);
    expect(t.out).toContain(
      "board engine install --on homelab --bind 127.0.0.1:7317 --url http://127.0.0.1:7317",
    );
    // Each step names itself and its machine before it starts, the first login included.
    expect(t.steps).toEqual([
      "Looking for the tunnel's key on this machine…",
      "Reading authorized_keys on homelab…",
      "Making the tunnel's key on this machine…",
      "Changing authorized_keys on homelab…",
      "Looking up the home folder on this machine…",
      "Logging in to homelab with the tunnel's key…",
      "Looking for tunnel services made by hand on this machine…",
      "Starting the tunnel on this machine…",
    ]);

    // Again, the install declined: the key and unit are there; only the install is asked.
    const again = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install the engine"),
    });
    expect(again.asked).toEqual(["Install the engine on homelab?"]);
    expect((await read(join(node, ".ssh", "authorized_keys"))).trim().split("\n")).toHaveLength(1);

    // Again, the engine installed there (client.toml names it) and answering: nothing is asked.
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "client.toml"),
      '# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "http://127.0.0.1:7317"\n',
    );
    await writeFile(join(configDir, "token"), "secret\n");
    const health = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://127.0.0.1:7317/v1/health");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
      return Response.json({});
    }) as typeof fetch;
    const installed = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      fetch: health,
    });
    expect(installed.code).toBe(0);
    expect(installed.asked).toEqual([]);
    expect(installed.out).toContain("The engine runs on homelab already");
    // Asking it is a step, with a time limit, as each SSH run is.
    expect(installed.steps).toContain(
      "Asking the engine at http://127.0.0.1:7317 whether it runs…",
    );
  });

  test("a compiled board without --bin says to give the engine's binary, before the tunnel's steps", async () => {
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], { compiled: true });
    expect(t.code).toBe(1);
    expect(t.out).toContain("give it one with --bin");
    expect(t.asked).toEqual([]);
    expect(await readdir(join(home, ".ssh")).catch(() => "none")).toBe("none");
    expect(await read(join(node, ".ssh", "authorized_keys"))).toBe("");
  });

  test("a compiled board without --bin still sets up the tunnel to an engine installed already", async () => {
    await Bun.write(join(node, ".local", "bin", "board-engine"), "");
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      compiled: true,
      ask: () => false,
    });
    expect(t.code).toBe(0);
    expect(t.asked).toEqual(["Make it (~/.ssh/board-tunnel-engine)?"]);
  });

  test("a no makes no key, no ~/.ssh and no login", async () => {
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], { ask: () => false });
    expect(t.code).toBe(0);
    expect(t.asked).toEqual(["Make it (~/.ssh/board-tunnel-engine)?"]);
    // Only the looks were made: no key, no change there, no login.
    expect(t.steps).toEqual([
      "Looking for the tunnel's key on this machine…",
      "Reading authorized_keys on homelab…",
    ]);
    expect(await readdir(join(home, ".ssh")).catch(() => "none")).toBe("none");
    expect(await read(join(home, ".ssh-log"))).toBe("");
    expect(await read(join(node, ".ssh", "authorized_keys"))).toBe("");
    expect(t.out).toContain('ssh-keygen -t ed25519 -N "" -C "board-tunnel client"');
  });

  test("a first login that fails writes no unit, leaves the tunnel and the install to do, and exits 1", async () => {
    await fakeProgram(
      join(fakeBin, "ssh"),
      '#!/bin/sh\necho "$*" >> "$HOME/.ssh-log"\necho "ssh: connect to host homelab port 22: Connection timed out" >&2\nexit 255\n',
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"]);
    expect(t.code).toBe(1);
    expect(t.asked).not.toContain("Install the engine on homelab?");
    expect(
      await Bun.file(
        join(home, ".config", "systemd", "user", "board-tunnel-engine.service"),
      ).exists(),
    ).toBe(false);
    expect(await read(join(home, ".systemctl-log"))).toBe("");
    expect(t.out).toContain(
      "Failed: this machine can't log in to homelab with the tunnel's key (ssh: connect to host homelab port 22: Connection timed out), so the board's tunnel service isn't written or changed",
    );
    expect(t.out).toContain("The tunnel isn't complete, so the engine isn't installed yet");
    expect(t.out).toContain("2 step(s) left to do by hand (1 of them failed) (above).");
  });

  test("a write of authorized_keys there that fails is said with why, left to do, and the run goes on", async () => {
    // ~/.ssh on the machine is a file: its authorized_keys can't be written.
    await writeFile(join(node, ".ssh"), "not a folder\n");
    // An rm -f that succeeds on a path under a file, as GNU rm does (BSD rm
    // fails): the write must fail on its own, not by its last command.
    await fakeProgram(join(fakeBin, "rm"), '#!/bin/sh\n/bin/rm "$@" 2>/dev/null\nexit 0\n');
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"]);
    expect(t.code).toBe(1);
    expect(t.out).toContain("Failed: changing ~/.ssh/authorized_keys on homelab:");
    expect(t.out).toContain(
      "add this line to ~/.ssh/authorized_keys on homelab: restrict,port-forwarding,",
    );
    // Without the line the tunnel's key can't log in: no first login is
    // tried (which would fail too, and count the one failure twice).
    expect(t.asked).not.toContain("Log in once, write it and start the tunnel?");
    expect(await read(join(home, ".ssh-log"))).toBe("");
    expect(t.out).toContain("they need its key's line on homelab first");
    // The install needs a tunnel that is all there.
    expect(t.asked).not.toContain("Install the engine on homelab?");
    expect(t.out).toContain("The tunnel isn't complete, so the engine isn't installed yet");
    expect(t.out).toContain("2 step(s) left to do by hand (1 of them failed) (above).");
  });

  test("the line in authorized_keys there declined: no login is tried, and a decline exits 0", async () => {
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Add it to ~/.ssh/authorized_keys"),
    });
    expect(t.code).toBe(0);
    expect(t.asked).toContain("Add it to ~/.ssh/authorized_keys on homelab?");
    expect(t.asked).not.toContain("Log in once, write it and start the tunnel?");
    expect(await read(join(home, ".ssh-log"))).toBe("");
    expect(t.out).not.toContain("Failed:");
    expect(t.out).toContain("they need its key's line on homelab first");
    expect(t.out).toContain("The tunnel isn't complete, so the engine isn't installed yet");
    expect(t.out).toMatch(/\d+ step\(s\) left to do by hand \(above\)\./);
  });

  test("a tunnel service that fails to start is said with why, left to do, and the install isn't offered", async () => {
    await fakeProgram(
      join(fakeBin, "systemctl"),
      '#!/bin/sh\necho "Failed to connect to bus: No medium found" >&2\nexit 1\n',
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"]);
    expect(t.code).toBe(1);
    expect(t.out).toContain("Failed: writing and starting the tunnel's service:");
    expect(t.out).toContain("Failed to connect to bus");
    expect(t.out).not.toContain("The tunnel runs:");
    expect(t.asked).not.toContain("Install the engine on homelab?");
    expect(t.out).toContain("2 step(s) left to do by hand (1 of them failed) (above).");
  });

  test("an engine install that fails is said with why, left to do, and exits 1", async () => {
    const missing = join(home, "no-such-engine");
    const t = await setup(["--engine", "homelab", "--reach", "tunnel", "--bin", missing]);
    expect(t.code).toBe(1);
    expect(t.asked).toContain("Install the engine on homelab?");
    expect(t.out).toContain("Failed: installing the engine on homelab:");
    expect(t.out).toContain(
      `board engine install --on homelab --bind 127.0.0.1:7317 --url http://127.0.0.1:7317 --bin ${missing}`,
    );
    expect(t.out).toContain("Next, add each worker");
    expect(t.out).toContain("1 step(s) left to do by hand (1 of them failed) (above).");
  });

  test("the install asks for the update channel; with --yes it asks nothing and the channel is off", async () => {
    const args = ["--engine", "homelab", "--reach", "tunnel", "--bin", join(home, "no-engine")];
    // The machine passes install's checks: herdr-core is there, and lingering is on.
    const fakes = {
      hc: "exit 0",
      loginctl: "echo yes",
      uname: 'if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi',
    };
    for (const [name, text] of Object.entries(fakes)) {
      await fakeProgram(join(fakeBin, name), `#!/bin/sh\n${text}\n`);
    }
    const asking = await setup(args);
    expect(asking.asked.at(-1)).toContain("update channel stable");
    expect(asking.out).not.toContain("Update channel: off");
    const yes = await setup([...args, "--yes"]);
    expect(yes.asked).toEqual([]);
    expect(yes.out).toContain("Update channel: off");
  });

  test("key declined: the engine install isn't offered, and is left to do", async () => {
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Make it"),
    });
    expect(t.code).toBe(0);
    expect(t.asked).toEqual(["Make it (~/.ssh/board-tunnel-engine)?"]);
    expect(await Bun.file(join(configDir, "client.toml")).exists()).toBe(false);
    const text = t.out;
    expect(text).toContain(
      "The tunnel isn't complete, so the engine isn't installed yet; once the tunnel is complete, run board setup again: it installs the engine on homelab (board engine install --on homelab --bind 127.0.0.1:7317 --url http://127.0.0.1:7317)",
    );
    expect(text).toContain("2 step(s) left to do by hand (above).");

    // Any declined step of the tunnel does the same: here its service.
    const service = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Log in once"),
    });
    expect(service.asked).not.toContain("Install the engine on homelab?");
    expect(service.out).toContain("The tunnel isn't complete");
  });

  test("a hand-made autossh tunnel for the same port is replaced only after a yes", async () => {
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    const handMade = join(units, "homelab-tunnel.service");
    const text =
      "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 7317:127.0.0.1:7317 homelab\nRestart=always\n";
    await writeFile(handMade, text);
    const replace = "Replace homelab-tunnel with the board's tunnel?";

    // A no: it is kept and the board's service isn't written (it couldn't listen).
    const no = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => q !== replace,
    });
    expect(no.code).toBe(0);
    expect(no.asked).toContain(replace);
    expect(no.asked).not.toContain("Install the engine on homelab?");
    expect(no.out).toContain(
      "~/.config/systemd/user/homelab-tunnel.service is a tunnel systemd user unit the board didn't write (homelab-tunnel, autossh",
    );
    expect(no.out).toContain("autossh waits longer and longer between tries");
    expect(no.out).toContain("The tunnel isn't complete");
    expect(await read(handMade)).toBe(text);
    expect(await Bun.file(join(units, "board-tunnel-engine.service")).exists()).toBe(false);
    expect(await read(join(home, ".systemctl-log"))).not.toContain("disable");

    // A yes: stopped, its file moved aside, and the board's service started.
    const yes = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(yes.asked).toContain(replace);
    expect(await Bun.file(handMade).exists()).toBe(false);
    expect(
      await read(join(home, ".config", "herdr-board", "replaced", "homelab-tunnel.service")),
    ).toBe(text);
    const log = await read(join(home, ".systemctl-log"));
    expect(log).toContain("--user disable --now homelab-tunnel.service");
    expect(log.indexOf("homelab-tunnel.service")).toBeLessThan(
      log.indexOf("restart board-tunnel-engine.service"),
    );
    expect(await read(join(units, "board-tunnel-engine.service"))).toContain(
      "-L 127.0.0.1:7317:127.0.0.1:7317 -- homelab",
    );

    // Another hand-made tunnel, on other ports, is left alone.
    await writeFile(
      join(units, "other.service"),
      "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 9000:127.0.0.1:9000 elsewhere\n",
    );
    const again = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(again.asked).toEqual(["Install the engine on homelab?"]);
  });

  test("a failing first login keeps the working hand-made tunnel and writes no service", async () => {
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    const handMade = join(units, "homelab-tunnel.service");
    const text = "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 7317:127.0.0.1:7317 homelab\n";
    await writeFile(handMade, text);
    await fakeProgram(
      join(fakeBin, "ssh"),
      `#!/bin/sh\necho "$*" >> "$HOME/.ssh-log"\necho "ssh: Could not resolve hostname homelab" >&2\nexit 255\n`,
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(t.asked).not.toContain("Replace homelab-tunnel with the board's tunnel?");
    expect(t.out).toContain(
      "this machine can't log in to homelab with the tunnel's key (ssh: Could not resolve hostname homelab), so the board's tunnel service isn't written or changed, and no tunnel made by hand is replaced.",
    );
    expect(t.out).toContain("The tunnel isn't complete");
    expect(await read(handMade)).toBe(text);
    expect(await Bun.file(join(units, "board-tunnel-engine.service")).exists()).toBe(false);
    expect(await read(join(home, ".systemctl-log"))).toBe("");
  });

  test("without any hand-made tunnel, a failing first login writes no service either, and leaves the tunnel to do", async () => {
    await fakeProgram(
      join(fakeBin, "ssh"),
      `#!/bin/sh\necho "$*" >> "$HOME/.ssh-log"\necho "ssh: connect to host homelab port 22: Connection timed out" >&2\nexit 255\n`,
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(t.out).toContain(
      "this machine can't log in to homelab with the tunnel's key (ssh: connect to host homelab port 22: Connection timed out), so the board's tunnel service isn't written or changed, and no tunnel made by hand is replaced.",
    );
    expect(t.out).toContain("The tunnel isn't complete");
    expect(
      await Bun.file(
        join(home, ".config", "systemd", "user", "board-tunnel-engine.service"),
      ).exists(),
    ).toBe(false);
  });

  test("several hand-made tunnels in the way: all are asked first, and none is stopped unless all are accepted", async () => {
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    const first = "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 7317:127.0.0.1:7317 homelab\n";
    const second =
      "[Service]\nExecStart=/usr/bin/ssh -N -L 127.0.0.1:7317:127.0.0.1:7317 homelab\n";
    await writeFile(join(units, "a-tunnel.service"), first);
    await writeFile(join(units, "b-tunnel.service"), second);

    // A yes to the first and a no to the second: both keep running.
    const partly = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install") && !q.startsWith("Replace b-tunnel"),
    });
    expect(partly.asked).toContain("Replace a-tunnel with the board's tunnel?");
    expect(partly.asked).toContain("Replace b-tunnel with the board's tunnel?");
    expect(partly.out).toContain("Nothing is replaced: a-tunnel keep(s) running too");
    expect(await read(join(units, "a-tunnel.service"))).toBe(first);
    expect(await read(join(units, "b-tunnel.service"))).toBe(second);
    expect(await read(join(home, ".systemctl-log"))).not.toContain("disable");
    expect(await Bun.file(join(units, "board-tunnel-engine.service")).exists()).toBe(false);

    // Both accepted: both replaced, then the board's service started.
    await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    const log = await read(join(home, ".systemctl-log"));
    expect(log).toContain("disable --now a-tunnel.service");
    expect(log).toContain("disable --now b-tunnel.service");
    expect(await Bun.file(join(units, "a-tunnel.service")).exists()).toBe(false);
    expect(await Bun.file(join(units, "b-tunnel.service")).exists()).toBe(false);
    expect(await read(join(units, "board-tunnel-engine.service"))).toContain("-- homelab");
  });

  test("the board's tunnel kept, a hand-made one on its port declined: says it can't listen", async () => {
    await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    const units = join(home, ".config", "systemd", "user");
    await writeFile(
      join(units, "homelab-tunnel.service"),
      "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 7317:127.0.0.1:7317 homelab\n",
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install") && !q.startsWith("Replace"),
    });
    expect(t.out).toContain("Kept ~/.config/systemd/user/board-tunnel-engine.service");
    expect(t.out).toContain(
      "The board's tunnel can't listen while that one runs; run board setup again once it is replaced.",
    );
    expect(t.out).toContain("The tunnel isn't complete");
  });

  test("a line for the key with another port is replaced", async () => {
    await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    const keys = join(node, ".ssh", "authorized_keys");
    const line = (await read(keys)).trim();
    await writeFile(keys, `ssh-ed25519 AAAAother someone\n${line.replace("7317", "7400")}\n`);
    const t = await setup(
      ["--engine", "homelab", "--reach", "tunnel", "--bind", "127.0.0.1:7317"],
      {
        ask: (q) => !q.startsWith("Install"),
      },
    );
    expect(t.out).toContain("(it replaces the key's line there)");
    expect(await read(keys)).toBe(`ssh-ed25519 AAAAother someone\n${line}\n`);
  });

  test("a worker's line without the engine is replaced, keeping its forwards and a cleaned comment", async () => {
    await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    const keys = join(node, ".ssh", "authorized_keys");
    const pub = (await read(join(home, ".ssh", "board-tunnel-engine.pub")))
      .split(" ")
      .slice(0, 2)
      .join(" ");
    await writeFile(
      keys,
      `restrict,port-forwarding,permitopen="127.0.0.1:7400",permitlisten="127.0.0.1:20001",command="/bin/false" ${pub} laptop (büro) #1\n`,
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(t.code).toBe(0);
    expect(t.asked).toContain("Add it to ~/.ssh/authorized_keys on homelab?");
    expect(t.out).toContain("(it replaces the key's line there)");
    expect(await read(keys)).toBe(
      `restrict,port-forwarding,permitopen="127.0.0.1:7317",permitlisten="127.0.0.1:20001",command="/bin/false" ${pub} laptop b ro 1\n`,
    );
  });

  test("a looser line that reaches the engine is replaced by the restricted one", async () => {
    await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    const keys = join(node, ".ssh", "authorized_keys");
    const line = (await read(keys)).trim();
    await writeFile(
      keys,
      `${line.replace("restrict,", "").replace(',command="/bin/false"', "")}\n`,
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(t.asked).toContain("Add it to ~/.ssh/authorized_keys on homelab?");
    expect(await read(keys)).toBe(`${line}\n`);
  });

  test("the board's tunnel kept, but its login fails: a hand-made one on its port is kept and not offered", async () => {
    await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    const units = join(home, ".config", "systemd", "user");
    const handMade = join(units, "homelab-tunnel.service");
    const text = "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 7317:127.0.0.1:7317 homelab\n";
    await writeFile(handMade, text);
    await writeFile(join(home, ".systemctl-log"), "");
    await fakeProgram(
      join(fakeBin, "ssh"),
      `#!/bin/sh\necho "$*" >> "$HOME/.ssh-log"\necho "ssh: Could not resolve hostname homelab" >&2\nexit 255\n`,
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(t.out).toContain("Kept ~/.config/systemd/user/board-tunnel-engine.service");
    expect(t.asked).not.toContain("Replace homelab-tunnel with the board's tunnel?");
    expect(t.out).toContain(
      "this machine can't log in to homelab with the tunnel's key (ssh: Could not resolve hostname homelab), so the board's tunnel service isn't written or changed, and no tunnel made by hand is replaced.",
    );
    expect(t.out).not.toContain("can't listen while that one runs");
    expect(t.out).toContain("The tunnel isn't complete");
    expect(await read(handMade)).toBe(text);
    const log = await read(join(home, ".systemctl-log"));
    expect(log).not.toContain("disable");
    expect(log).not.toContain("restart");

    // Nothing in the way: no login is needed, and none is made.
    await rm(handMade);
    await writeFile(join(home, ".ssh-log"), "");
    const clear = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(clear.out).not.toContain("can't log in");
    expect(await read(join(home, ".ssh-log"))).toBe("");
  });

  test("a worker tunnel made here already forwards the engine: it is kept", async () => {
    // Made by today's board nodes add: nothing to update.
    const path = join(home, ".config", "systemd", "user", "board-tunnel-engine.service");
    await mkdir(join(home, ".config", "systemd", "user"), { recursive: true });
    const unit = workerUnit();
    await writeFile(path, unit);
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(t.out).toContain("its tunnel reaches the engine at 127.0.0.1:7317 already");
    expect(t.asked).not.toContain("Update it and restart the tunnel?");
    expect(await read(path)).toBe(unit);
  });

  test("a worker tunnel kept, but its route's login fails: a hand-made one on its port is kept and not offered", async () => {
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    const path = join(units, "board-tunnel-engine.service");
    const unit = workerUnit("control-alias");
    await writeFile(path, unit);
    const handMade = join(units, "worker-tunnel.service");
    const text =
      "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -R 20001:127.0.0.1:22 -L 7317:127.0.0.1:7317 homelab\n";
    await writeFile(handMade, text);
    await fakeProgram(
      join(fakeBin, "ssh"),
      `#!/bin/sh\necho "$*" >> "$HOME/.ssh-log"\necho "ssh: Could not resolve hostname control-alias" >&2\nexit 255\n`,
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(t.out).toContain("its tunnel reaches the engine at 127.0.0.1:7317 already");
    // The route checked is the kept unit's, not the engine's host name here.
    expect(await read(join(home, ".ssh-log"))).toContain("-- control-alias true");
    expect(t.asked).not.toContain("Replace worker-tunnel with the board's tunnel?");
    expect(t.out).toContain("this machine can't log in to control-alias with the tunnel's key");
    expect(await read(handMade)).toBe(text);
    expect(await read(path)).toBe(unit);
    expect(await read(join(home, ".systemctl-log"))).not.toContain("disable");

    // Its route works: offered, and replaced with a yes.
    await fakeProgram(join(fakeBin, "ssh"), `#!/bin/sh\necho "$*" >> "$HOME/.ssh-log"\nexit 1\n`);
    const yes = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(yes.asked).toContain("Replace worker-tunnel with the board's tunnel?");
    expect(await Bun.file(handMade).exists()).toBe(false);
    expect(await read(join(home, ".systemctl-log"))).toContain(
      "--user restart board-tunnel-engine.service",
    );
  });

  test("a worker tunnel from an older board nodes add gets today's ssh options, with a yes, once its route works", async () => {
    const path = join(home, ".config", "systemd", "user", "board-tunnel-engine.service");
    await mkdir(join(home, ".config", "systemd", "user"), { recursive: true });
    const old =
      "ExecStart=/usr/bin/ssh -N -i /k -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:7317:127.0.0.1:7317 -R 127.0.0.1:20001:127.0.0.1:22 -- homelab\n";
    await writeFile(path, old);

    // Its login fails: left as it is, and left to do.
    await fakeProgram(
      join(fakeBin, "ssh"),
      `#!/bin/sh\necho "$*" >> "$HOME/.ssh-log"\necho "ssh: Could not resolve hostname homelab" >&2\nexit 255\n`,
    );
    const failing = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(failing.out).toContain("has older ssh options");
    expect(failing.asked).not.toContain("Update it and restart the tunnel?");
    expect(failing.out).toContain("The tunnel isn't complete");
    expect(await read(path)).toBe(old);

    // A no: kept as it is, and left to do.
    await fakeProgram(join(fakeBin, "ssh"), `#!/bin/sh\necho "$*" >> "$HOME/.ssh-log"\n`);
    const no = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install") && !q.startsWith("Update"),
    });
    expect(no.asked).toContain("Update it and restart the tunnel?");
    expect(no.out).toContain("The tunnel isn't complete");
    expect(await read(path)).toBe(old);

    // A yes: the same tunnel, with today's options, restarted.
    const yes = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(yes.asked).toContain("Update it and restart the tunnel?");
    const unit = await read(path);
    expect(unit).toContain("ConnectTimeout=20");
    expect(unit).toContain("ServerAliveInterval=15");
    expect(unit).toContain(
      "-L 127.0.0.1:7317:127.0.0.1:7317 -R 127.0.0.1:20001:127.0.0.1:22 -- homelab",
    );
    expect(unit).toContain(`-i ${home}/.ssh/board-tunnel-engine`);
    expect(await read(join(home, ".systemctl-log"))).toContain(
      "--user restart board-tunnel-engine.service",
    );
    // Then nothing more to update.
    const again = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(again.asked).not.toContain("Update it and restart the tunnel?");
  });
});

/** The unit today's `board nodes add` writes on a worker that is this machine. */
function workerUnit(host = "homelab"): string {
  return tunnelServiceFile(
    {
      id: "engine",
      host,
      key: `${home}/.ssh/board-tunnel-engine`,
      local: [{ listen: "127.0.0.1:7317", to: "127.0.0.1:7317" }],
      remote: [{ listen: "127.0.0.1:20001", to: "127.0.0.1:22" }],
    },
    "Linux",
    "/usr/bin/ssh",
    home,
    "board nodes add worker",
  );
}

describe("board setup --tailscale-serve", () => {
  const WEB = `https://${TAILNET_NAME}`;
  const SERVE = (port: number, https = 443) =>
    `serve --bg --https=${https} http://127.0.0.1:${port}`;
  const other = (port: number) =>
    JSON.stringify({
      TCP: { [port]: { HTTPS: true } },
      Web: {
        [`${TAILNET_NAME}:${port}`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
      },
    });
  const config = () => read(join(configDir, "config.toml"));

  describe("the engine here", () => {
    let port: number;
    let tailscale: FakeTailscale;
    let args: string[];

    beforeEach(async () => {
      port = freePort();
      tailscale = await fakeTailscale(fakeBin, home);
      args = ["--engine", "here", "--bind", `127.0.0.1:${port}`, "--tailscale-serve"];
      // The fake terminal's engine is in this process: its hang-up is this.
      const kill = runtime.kill.bind(runtime);
      runtime.kill = async (address) => {
        await engine?.stop();
        return kill(address);
      };
    });

    /** The engine here as one from before the settings schema (#241): 404 for it, once it runs. */
    const beforeSchema = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await fetch(input, init);
      return String(input).endsWith("/v1/settings/schema")
        ? new Response("not found", { status: 404 })
        : response;
    }) as typeof fetch;

    /** Whether the running engine takes a sign-in from the tailnet's address. */
    async function signsIn(): Promise<number> {
      const token = (await read(join(configDir, "token"))).trim();
      const response = await fetch(`http://127.0.0.1:${port}/v1/session`, {
        method: "POST",
        headers: { Host: TAILNET_NAME, Origin: WEB },
        body: JSON.stringify({ token }),
      });
      return response.status;
    }

    test("a new engine starts, then gets it; each command is shown and asked; a second run changes nothing", async () => {
      const t = await setup(args);
      expect(t.out).not.toContain("err:");
      expect(t.code).toBe(0);
      expect(t.asked).toEqual([
        "Create it?",
        `Write ${join(configDir, "client.toml")} so this machine's board and the mods use http://127.0.0.1:${port}?`,
        "Run it on this machine?",
        `Add it to ${join(configDir, "config.toml")} on this machine?`,
        "Restart the engine on this machine to read web_url? Agent runs keep going.",
      ]);
      expect(t.out).toContain(`    tailscale ${SERVE(port)}`);
      expect(t.out).toContain(`    web_url = "${WEB}"`);
      expect(await tailscale.changes()).toEqual([SERVE(port)]);
      expect(await config()).toContain(`web_url = "${WEB}"`);
      expect(await config()).toContain(`bind = "127.0.0.1:${port}"`);
      expect(t.out).toContain(`The web board is at ${WEB} for your tailnet`);
      expect(await signsIn()).toBe(200);

      const before = await config();
      const again = await setup(args);
      expect(again.code).toBe(0);
      expect(again.asked).toEqual([]);
      expect(again.out).not.toContain("left to do");
      expect(await config()).toBe(before);
      expect(await tailscale.changes()).toHaveLength(1);
      expect(runtime.callsOf("start")).toHaveLength(2);
    });

    test("without --bind, an engine on any loopback port gets it, and nothing else changes", async () => {
      await setup(["--engine", "here", "--reach", "network", "--bind", `127.0.0.1:${port}`]);
      // Written by hand, but it leads to the engine: kept.
      const client = `url = "http://localhost:${port}" # mine\n`;
      await writeFile(join(configDir, "client.toml"), client);
      const before = await config();
      const t = await setup(["--engine", "here", "--tailscale-serve"]);
      expect(t.out).not.toContain("Failed");
      expect(t.code).toBe(0);
      expect(t.asked).toEqual([
        "Run it on this machine?",
        `Add it to ${join(configDir, "config.toml")} on this machine?`,
        "Restart the engine on this machine to read web_url? Agent runs keep going.",
      ]);
      expect(await tailscale.changes()).toEqual([SERVE(port)]);
      expect((await config()).replace(`web_url = "${WEB}"\n`, "")).toBe(before);
      expect(await read(join(configDir, "client.toml"))).toBe(client);
      expect(await signsIn()).toBe(200);
    });

    test("an engine that is stopped is started first; one too old never gets web_url", async () => {
      await setup(["--engine", "here", "--reach", "network", "--bind", `127.0.0.1:${port}`]);
      const before = await config();
      const client = await read(join(configDir, "client.toml"));
      for (const terminal of await runtime.list("self", {})) await runtime.kill(terminal.address);
      const serve = ["--engine", "here", "--tailscale-serve"];

      const stopped = await setup(serve, { fetch: beforeSchema });
      expect(stopped.code).toBe(1);
      expect(stopped.asked).toEqual([]);
      expect(stopped.out).toContain("the engine on this machine is too old for tailscale serve");
      expect(stopped.out).toContain("board engine update");
      expect(runtime.callsOf("start")).toHaveLength(2);

      // Running, it is refused before anything else.
      const running = await setup(serve, { fetch: beforeSchema });
      expect(running.code).toBe(1);
      expect(running.asked).toEqual([]);
      expect(running.out).toContain("too old for tailscale serve");
      expect(running.out).toContain("Nothing was changed");
      expect(runtime.callsOf("start")).toHaveLength(2);

      expect(await tailscale.calls()).toEqual([]);
      expect(await config()).toBe(before);
      expect(await read(join(configDir, "client.toml"))).toBe(client);
    });

    test("an engine that answers with an error isn't taken for a stopped one", async () => {
      await setup(["--engine", "here", "--reach", "network", "--bind", `127.0.0.1:${port}`]);
      const t = await setup(["--engine", "here", "--tailscale-serve"], {
        fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch,
      });
      expect(t.code).toBe(1);
      expect(t.asked).toEqual([]);
      expect(t.out).toContain("whether it knows web_url (it answered 500). Nothing was changed");
      expect(await tailscale.calls()).toEqual([]);
      expect(await config()).not.toContain("web_url");
    });

    test("an engine that runs already is restarted with a yes, and asked again after a no", async () => {
      await setup(args.slice(0, -1).concat("--reach", "tunnel"));
      const no = await setup(args, { ask: (q) => !q.startsWith("Restart") });
      expect(no.code).toBe(0);
      expect(no.asked.at(-1)).toContain("Restart the engine on this machine to read web_url?");
      expect(no.out).toContain("hc kill board-engine, then board engine start");
      expect(await signsIn()).toBe(403);

      const yes = await setup(args);
      expect(yes.out).not.toContain("Failed");
      expect(yes.code).toBe(0);
      expect(yes.asked).toEqual([
        "Restart the engine on this machine to read web_url? Agent runs keep going.",
      ]);
      expect(await signsIn()).toBe(200);
      expect(await tailscale.changes()).toHaveLength(1);
    });

    test("a no to tailscale serve changes nothing, and the engine starts without it", async () => {
      const t = await setup(args, { ask: (q) => q !== "Run it on this machine?" });
      expect(t.code).toBe(0);
      expect(t.out).toContain(`on this machine: tailscale ${SERVE(port)}`);
      expect(await tailscale.changes()).toEqual([]);
      expect(await config()).not.toContain("web_url");
      expect(runtime.callsOf("start")).toHaveLength(1);
    });

    test("a port served to something else, or to the internet by Funnel, is left alone", async () => {
      await tailscale.write("serve.json", other(443));
      const taken = await setup(args);
      expect(taken.code).toBe(1);
      expect(taken.out).toContain("serves something else on port 443 already; it is left as it is");
      expect(taken.out).toContain(`web_url = "${WEB}:8443"`);
      await tailscale.write(
        "serve.json",
        JSON.stringify({
          ...JSON.parse(other(443)),
          AllowFunnel: { [`${TAILNET_NAME}:443`]: true },
        }),
      );
      const funnel = await setup(args);
      expect(funnel.code).toBe(1);
      expect(funnel.out).toContain("on the public internet through Tailscale Funnel");
      expect(await tailscale.changes()).toEqual([]);
      expect(await config()).not.toContain("web_url");
    });

    test("a port in web_url is used beside what is served already; another machine's name is refused", async () => {
      await tailscale.write("serve.json", other(443));
      await mkdir(configDir, { recursive: true });
      const text = `# mine\nbind = "127.0.0.1:${port}" # here\nweb_url = "${WEB}:8443"\n`;
      await writeFile(join(configDir, "config.toml"), text);
      const t = await setup(args);
      expect(t.code).toBe(0);
      expect(await tailscale.changes()).toEqual([SERVE(port, 8443)]);
      expect(await config()).toBe(text);

      await writeFile(
        join(configDir, "config.toml"),
        text.replace(TAILNET_NAME, "server.tailnet.example"),
      );
      const wrong = await setup(args);
      expect(wrong.code).toBe(1);
      expect(wrong.out).toContain(`the machine's name on the tailnet is ${TAILNET_NAME}`);
      expect(await tailscale.changes()).toHaveLength(1);
    });

    test.each([
      [{ ...RUNNING, BackendState: "NeedsLogin" }, "isn't connected (NeedsLogin); sign in"],
      [{ ...RUNNING, BackendState: "Stopped" }, "isn't connected (Stopped)"],
      [{ ...RUNNING, BackendState: "NeedsMachineAuth" }, "an admin of the tailnet must approve"],
      [{ ...RUNNING, CertDomains: null }, "HTTPS certificates are off for the tailnet"],
    ])("a Tailscale that can't serve is said with what to do (%#)", async (status, message) => {
      await tailscale.write("status.json", JSON.stringify(status));
      const t = await setup(args);
      expect(t.code).toBe(1);
      expect(t.out).toContain(message);
      expect(t.out).toContain("run board setup again with --tailscale-serve");
      expect(await tailscale.changes()).toEqual([]);
      expect(await config()).not.toContain("web_url");
      // The engine is set up all the same.
      expect(runtime.callsOf("start")).toHaveLength(1);
    });

    test("no tailscale command, and a daemon that doesn't answer", async () => {
      const missing = await setup(args, {
        script: (input) =>
          input.includes("command -v tailscale")
            ? {
                code: 0,
                stdout: "board-setup-answer-begins\n\n\nboard-setup-answer-ends\n",
                stderr: "",
              }
            : undefined,
      });
      expect(missing.code).toBe(1);
      expect(missing.out).toContain("Tailscale isn't installed on this machine");
      await tailscale.write(
        "down",
        "failed to connect to local tailscaled; it doesn't appear to be running\n",
      );
      const down = await setup(args);
      expect(down.code).toBe(1);
      expect(down.out).toContain("doesn't answer: failed to connect to local tailscaled");
    });

    test("a serve that is refused, or ends without serving, sets no web_url", async () => {
      await tailscale.write(
        "fail",
        "Access denied: serve config denied\n\nUse 'sudo tailscale serve'.\n",
      );
      const denied = await setup(args);
      expect(denied.code).toBe(1);
      expect(denied.out).toContain("Access denied: serve config denied");
      await rm(join(home, ".tailscale", "fail"));
      await tailscale.write("noop", "Serve is not enabled on your tailnet.\n");
      const noop = await setup(args);
      expect(noop.code).toBe(1);
      expect(noop.out).toContain("ended without serving the engine: Serve is not enabled");
      expect(await config()).not.toContain("web_url");
    });

    test("needs an engine on 127.0.0.1 without TLS", async () => {
      const bind = await setup([
        "--engine",
        "here",
        "--bind",
        "100.64.0.5:7317",
        "--tailscale-serve",
      ]);
      expect(bind.code).toBe(2);
      expect(bind.out).toContain("--tailscale-serve needs an engine on 127.0.0.1");
      await mkdir(configDir, { recursive: true });
      await writeFile(
        join(configDir, "config.toml"),
        `bind = "127.0.0.1:${port}"\ntls_cert = "cert.pem"\ntls_key = "key.pem"\n`,
      );
      const tls = await setup(args);
      expect(tls.code).toBe(1);
      expect(tls.out).toContain("serves HTTPS itself (tls_cert)");
      expect(await tailscale.calls()).toEqual([]);
    });

    /** An engine set up here on loopback, without `tailscale serve`. */
    const engineHere = () =>
      setup(["--engine", "here", "--reach", "network", "--bind", `127.0.0.1:${port}`]);

    describe("what answers here is another machine's engine, through a tunnel", () => {
      const FROM_INSTALL = "# Written by board engine install --on homelab (spec §4.5, §12.4).\n";
      let there: Engine | undefined;

      afterEach(async () => {
        await there?.stop();
        there = undefined;
      });

      /** homelab's real engine; its port here stands for this machine's end of the tunnel. */
      async function engineOnHomelab(): Promise<void> {
        const dir = join(node, ".config", "herdr-board");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "config.toml"), `# homelab\nbind = "127.0.0.1:${port}"\n`);
        there = await startEngine({
          update: false,
          home: node,
          configDir: dir,
          runtime: () => new FakeRuntime(),
          nodeCheckInterval: 3_600_000,
          store: { commitInterval: 3_600_000, watchDebounce: 20 },
        });
        await mkdir(configDir, { recursive: true });
        await writeFile(join(configDir, "token"), await read(join(dir, "token")));
      }

      /** Runs setup and expects it to refuse, with nothing asked, run, started or written. */
      async function refuses(argv: string[], ...messages: string[]): Promise<void> {
        const files = async () =>
          Promise.all(["config.toml", "client.toml"].map((f) => read(join(configDir, f))));
        const before = await files();
        const starts = runtime.callsOf("start").length;
        const t = await setup(argv);
        for (const message of messages) expect(t.out).toContain(message);
        expect(t.out).toContain("Nothing was changed");
        expect(t.out).not.toContain("The web board is at");
        expect(t.code).toBe(1);
        expect(t.asked).toEqual([]);
        expect(await tailscale.calls()).toEqual([]);
        expect(runtime.callsOf("start")).toHaveLength(starts);
        expect(await files()).toEqual(before);
      }
      const clientToml = (header: string) =>
        writeFile(join(configDir, "client.toml"), `${header}url = "http://127.0.0.1:${port}"\n`);
      const oldConfig = () =>
        writeFile(join(configDir, "config.toml"), `bind = "127.0.0.1:${port}"\n`);

      test("client.toml names homelab: refused, with the command for it, tunnel up or down", async () => {
        await engineOnHomelab();
        await oldConfig();
        await clientToml(FROM_INSTALL);
        const command = "run board setup --engine homelab --tailscale-serve";
        // Without --engine, `here` is the default.
        await refuses(["--tailscale-serve"], "the engine runs on homelab", command);
        await refuses(["--engine", "here", "--tailscale-serve", "--yes"], command);
        await there?.stop();
        there = undefined;
        await refuses(["--tailscale-serve"], command);
      });

      test("client.toml made by hand: no engine here holds the data folder", async () => {
        await engineOnHomelab();
        await oldConfig();
        await clientToml("");
        await refuses(
          ["--tailscale-serve"],
          "isn't an engine on this machine",
          "board setup --engine <its SSH host> --tailscale-serve",
        );
      });

      test("no config here yet: refused before one is made", async () => {
        await engineOnHomelab();
        await refuses(args, "isn't an engine on this machine");
        expect(await config()).toBe("");
      });

      test("an engine runs here too, but on another port than its config now names", async () => {
        const tunnel = port;
        port = freePort();
        await engineHere();
        port = tunnel;
        await engineOnHomelab();
        await oldConfig();
        await refuses(["--tailscale-serve"], "isn't an engine on this machine");
      });

      test("an engine runs here too, and homelab's has a config with the same text", async () => {
        const tunnel = port;
        port = freePort();
        await engineHere();
        port = tunnel;
        const token = await read(join(configDir, "token"));
        await engineOnHomelab();
        const homelabs = await read(join(node, ".config", "herdr-board", "token"));
        await writeFile(join(configDir, "config.toml"), `# homelab\nbind = "127.0.0.1:${port}"\n`);
        expect(token).not.toBe(homelabs);
        await refuses(["--tailscale-serve"], "isn't an engine on this machine");
      });

      test("a tunnel whose engine is down isn't a stopped engine here", async () => {
        await mkdir(configDir, { recursive: true });
        await oldConfig();
        const tunnel = Bun.listen({
          hostname: "127.0.0.1",
          port,
          socket: { open: (socket) => void socket.end(), data: () => {} },
        });
        try {
          await refuses(["--tailscale-serve"], "doesn't answer at");
        } finally {
          tunnel.stop(true);
        }
      });
    });

    test("a setting changed while it asks is kept; a link to the config and its mode stay", async () => {
      await engineHere();
      const path = join(configDir, "config.toml");
      const target = join(home, "dotfiles", "board.toml");
      await mkdir(join(home, "dotfiles"));
      await writeFile(target, await config());
      await chmod(target, 0o640);
      await rm(path);
      await symlink("../../dotfiles/board.toml", path);
      const inode = (await stat(target)).ino;
      const t = await setup(["--tailscale-serve"], {
        ask: (q) => {
          if (q.startsWith("Add it to")) {
            writeFileSync(target, `${readFileSync(target, "utf8")}commit_interval = "45s"\n`);
          }
          return true;
        },
      });
      expect(t.out).not.toContain("Failed");
      expect(t.code).toBe(0);
      expect(await config()).toContain('commit_interval = "45s"');
      expect(await config()).toContain(`web_url = "${WEB}"`);
      expect((await lstat(path)).isSymbolicLink()).toBe(true);
      expect((await stat(target)).mode & 0o777).toBe(0o640);
      // Replaced by a rename, not written in place.
      expect((await stat(target)).ino).not.toBe(inode);
      expect(await readdir(join(home, "dotfiles"))).toEqual(["board.toml"]);
    });

    test("bind or web_url changed while it asks: the config is left as it is", async () => {
      await engineHere();
      const path = join(configDir, "config.toml");
      const changed = `web_url = "${WEB}:8443"\n${await config()}`;
      const t = await setup(["--tailscale-serve"], {
        ask: (q) => {
          if (q.startsWith("Add it to")) writeFileSync(path, changed);
          return true;
        },
      });
      expect(t.code).toBe(1);
      expect(t.out).toContain("changed meanwhile; it is left as it is");
      // tailscale serve runs by then, and that is said.
      expect(t.out).toContain(
        `Failed: tailscale serve on this machine leads ${WEB} to the engine, but setup couldn't set web_url`,
      );
      expect(t.out).not.toContain("tailscale serve isn't set up");
      expect(await config()).toBe(changed);
    });

    test("a port taken while it asks is left alone", async () => {
      await engineHere();
      const t = await setup(["--tailscale-serve"], {
        ask: (q) => {
          if (q.startsWith("Run it")) {
            writeFileSync(join(home, ".tailscale", "serve.json"), other(443));
          }
          return true;
        },
      });
      expect(t.code).toBe(1);
      expect(t.out).toContain("serves something else on port 443 already");
      expect(await tailscale.changes()).toEqual([]);
    });

    test("an engine the start script started is restarted with its whole command line", async () => {
      await engineHere();
      const program = ["env", "BOARD_X=1", ENGINE_TERMINAL_NAME];
      const start = runtime.start.bind(runtime);
      const list = runtime.list.bind(runtime);
      runtime.list = async (...a) => (await list(...a)).map((t) => ({ ...t, argv: program }));
      runtime.start = (n, argv, o) => start(n, argv[0] === "env" ? argv.slice(2) : argv, o);
      const started: string[][] = [];
      const spied = runtime.start;
      runtime.start = (n, argv, o) => {
        started.push(argv);
        return spied(n, argv, o);
      };
      const t = await setup(["--tailscale-serve"]);
      expect(t.out).not.toContain("Failed");
      expect(started).toEqual([program]);
    });

    test("an ignored --reach or --bin is refused, not printed", async () => {
      await engineHere();
      for (const reach of ["tailscale", "network"]) {
        const t = await setup(["--reach", reach, "--tailscale-serve"]);
        expect(t.code).toBe(2);
        expect(t.out).toContain(`not --reach ${reach}`);
        expect(t.out).not.toContain("listening on");
      }
      const bin = await setup(["--tailscale-serve", "--bin", "board-engine"]);
      expect(bin.code).toBe(2);
      expect(bin.out).toContain("--bin isn't used");
      expect(await tailscale.calls()).toEqual([]);
    });

    test("localhost isn't 127.0.0.1: refused before anything is changed, naming the bind to have", async () => {
      const flag = await setup([
        "--engine",
        "here",
        "--bind",
        `localhost:${port}`,
        "--tailscale-serve",
      ]);
      expect(flag.code).toBe(2);
      expect(flag.out).toContain(`not on localhost:${port}; use --bind 127.0.0.1:${port}`);
      expect(await config()).toBe("");

      // One that runs, on `::1` only or on both: it isn't looked for elsewhere.
      await setup(["--engine", "here", "--reach", "network", "--bind", `localhost:${port}`]);
      const before = await config();
      const starts = runtime.callsOf("start").length;
      for (const more of [[], ["--yes"], ["--bind", `localhost:${port}`]]) {
        const t = await setup(["--engine", "here", "--tailscale-serve", ...more]);
        expect(t.code).toBe(1);
        expect(t.asked).toEqual([]);
        expect(t.out).toContain(`listens on localhost:${port}, not on 127.0.0.1`);
        expect(t.out).toContain(
          `set bind = "127.0.0.1:${port}" in ${join(configDir, "config.toml")}`,
        );
        expect(t.out).not.toContain("The web board is at");
      }
      expect(await tailscale.calls()).toEqual([]);
      expect(await config()).toBe(before);
      expect(runtime.callsOf("start")).toHaveLength(starts);
    });

    test.each(["127.0.0.2:7317", "[::1]:7317", "127.0.0.1:0"])(
      "bind = %p isn't where the proxy looks: refused",
      async (bind) => {
        const flag = await setup(["--engine", "here", "--bind", bind, "--tailscale-serve"]);
        expect(flag.code).toBe(2);
        expect(flag.out).toContain("use --bind 127.0.0.1:7317");
        // The config takes no port 0 at all.
        if (bind.endsWith(":0")) return;
        await mkdir(configDir, { recursive: true });
        await writeFile(join(configDir, "config.toml"), `bind = "${bind}"\n`);
        const t = await setup(["--engine", "here", "--tailscale-serve"]);
        expect(t.code).toBe(1);
        expect(t.out).toContain('set bind = "127.0.0.1:7317"');
        expect(await tailscale.calls()).toEqual([]);
        expect(runtime.callsOf("start")).toEqual([]);
      },
    );

    test("a bind changed since the engine started: refused, with the restart it needs", async () => {
      await engineHere();
      const now = freePort();
      const text = (await config()).replace(String(port), String(now));
      await writeFile(join(configDir, "config.toml"), text);
      const t = await setup(["--tailscale-serve", "--yes"]);
      expect(t.code).toBe(1);
      expect(t.out).toContain(`an engine runs here, but doesn't answer at http://127.0.0.1:${now}`);
      expect(t.out).toContain("restart it (hc kill board-engine, then board engine start)");
      expect(t.out).toContain("Nothing was changed");
      expect(await tailscale.calls()).toEqual([]);
      expect(await config()).toBe(text);
      expect(runtime.callsOf("start")).toHaveLength(1);
    });

    test("an engine here that couldn't start again is refused before any change, and runs on", async () => {
      await engineHere();
      await writeFile(
        join(configDir, "client.toml"),
        '# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "http://100.64.0.5:7317"\n',
      );
      const before = await config();
      const t = await setup(["--engine", "here", "--tailscale-serve", "--yes"]);
      expect(t.code).toBe(1);
      expect(t.out).toContain("Nothing was changed");
      expect(t.out).toContain("the engine runs on homelab");
      expect(t.out).toContain(`remove url from ${join(configDir, "client.toml")}`);
      expect(await tailscale.calls()).toEqual([]);
      expect(await config()).toBe(before);
      expect(runtime.callsOf("kill")).toEqual([]);
      expect(await signsIn()).toBe(403);
    });

    test("what would keep it from starting again comes up while it asks: it isn't stopped", async () => {
      await engineHere();
      const t = await setup(["--tailscale-serve"], {
        ask: (q) => {
          if (q.startsWith("Restart")) {
            writeFileSync(
              join(configDir, "client.toml"),
              '# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "http://100.64.0.5:7317"\n',
            );
          }
          return true;
        },
      });
      expect(t.code).toBe(1);
      expect(t.out).toContain(
        "Failed: restarting the engine on this machine: the engine runs on homelab",
      );
      expect(t.out).not.toContain("The web board is at");
      expect(runtime.callsOf("kill")).toEqual([]);
      expect(await signsIn()).toBe(403);
    });

    test("an engine that doesn't start again is said to be stopped", async () => {
      await engineHere();
      runtime.program(ENGINE_TERMINAL_NAME, {
        start: (terminal) => void terminal.print("board-engine: no").exit(1),
      });
      const t = await setup(["--tailscale-serve"]);
      expect(t.code).toBe(1);
      expect(t.out).toContain("the engine was stopped, and didn't start again");
      expect(t.out).toContain("board engine start");
      expect(t.out).not.toContain("The web board is at");
    });

    test("an engine outside herdr-core isn't offered a restart; it is left to do", async () => {
      await engineHere();
      runtime.list = async () => [];
      const t = await setup(["--tailscale-serve"]);
      expect(t.code).toBe(1);
      expect(t.asked.join()).not.toContain("Restart");
      expect(t.out).toContain(`the engine here runs without web_url = ${WEB}`);
      expect(t.out).toContain("restart the engine here the way it was started");
      expect(t.out).not.toContain("hc kill");
      expect(t.out).not.toContain("The web board is at");
    });

    test("a client.toml made by hand that names another engine, with its token, is no hindrance", async () => {
      await engineHere();
      await writeFile(join(configDir, "server.token"), "another\n");
      const client = `url = "http://127.0.0.1:${freePort()}"\ntoken_file = "${join(configDir, "server.token")}"\n`;
      await writeFile(join(configDir, "client.toml"), client);
      const t = await setup(["--engine", "here", "--tailscale-serve"], {
        ask: (q) => !q.startsWith("Replace"),
      });
      expect(t.out).not.toContain("Failed");
      expect(t.out).toContain(`The web board is at ${WEB}`);
      expect(await signsIn()).toBe(200);
      expect(await read(join(configDir, "client.toml"))).toBe(client);
    });

    test("an engine that runs without a config is this machine's", async () => {
      await engineHere();
      const text = await config();
      await rm(join(configDir, "config.toml"));
      const t = await setup(args);
      expect(t.out).not.toContain("isn't an engine on this machine");
      expect(t.code).toBe(0);
      expect((await config()).replace(`web_url = "${WEB}"\n`, "")).toBe(text);
      expect(await signsIn()).toBe(200);
    });

    test("without --reach, tunnels ask for it", async () => {
      const t = await setup(["--engine", "here", "--bind", `127.0.0.1:${port}`], {
        prompts: ["tunnel", "yes"],
      });
      expect(t.code).toBe(0);
      expect(await tailscale.changes()).toEqual([SERVE(port)]);
    });
  });

  describe("the engine on another machine", () => {
    const ARGS = ["--engine", "homelab", "--tailscale-serve"];
    const NODE_CONFIG = '# homelab\nbind = "127.0.0.1:7317"\n\n[update]\nchannel = "off" # mine\n';
    const nodeConfig = () => read(join(node, ".config", "herdr-board", "config.toml"));
    let tailscale: FakeTailscale;
    /** The `web_url` the pretend engine there runs with. */
    let running: string | null;
    /** The id of the engine this machine reaches. */
    let reached: string;
    const lockThere = () => join(node, ".local", "share", "herdr-board", "runtime", "engine.lock");
    /** What a `curl` on homelab gets at the engine's port there; `undefined`: nothing listens. */
    const answersThere = (id: string | undefined) =>
      id === undefined
        ? rm(join(node, ".tailscale", "curl"))
        : tailscale.write(
            "curl",
            `HTTP/1.1 400 Bad Request\r\nBoard-Engine-Id: ${id}\r\nContent-Length: 2\r\n\r\n`,
          );

    beforeEach(async () => {
      tailscale = await fakeTailscale(fakeBin, node);
      running = null;
      reached = "id-homelab";
      await mkdir(join(lockThere(), ".."), { recursive: true });
      await writeFile(
        lockThere(),
        `${JSON.stringify({ pid: 1, host: "homelab", since: "", id: "id-homelab" })}\n`,
      );
      await answersThere("id-homelab");
      await writeFile(
        join(fakeBin, "curl"),
        `#!/bin/sh
for url; do :; done
echo "$url" >> "$HOME/.tailscale/curl-log"
cat "$HOME/.tailscale/curl" 2>/dev/null || { echo "curl: (7) Failed to connect" >&2; exit 7; }
`,
        { mode: 0o755 },
      );
      await mkdir(join(node, ".config", "herdr-board"), { recursive: true });
      await mkdir(join(node, ".local", "bin"), { recursive: true });
      await writeFile(join(node, ".config", "herdr-board", "config.toml"), NODE_CONFIG);
      await writeFile(
        join(node, ".local", "bin", "board-engine-start"),
        '#!/bin/sh\necho restarted >> "$HOME/restarts"\necho "board-engine listening on http://127.0.0.1:7317/"\n',
      );
      await mkdir(configDir, { recursive: true });
      await writeFile(join(configDir, "token"), "secret\n");
      await writeFile(
        join(configDir, "client.toml"),
        '# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "http://127.0.0.1:7317"\n',
      );
    });

    /** The engine there, as this machine reaches it at `at`; `known` null is one without a schema. */
    const engineThere = (known: boolean | null = true, at = "http://127.0.0.1:7317") =>
      (async (input: string | URL | Request) => {
        const url = String(input);
        if (!url.startsWith(`${at}/`)) throw new Error(`nothing listens at ${url}`);
        if (url.endsWith("/v1/session")) {
          return new Response("{}", { status: 400, headers: { "Board-Engine-Id": reached } });
        }
        if (url.endsWith("/v1/settings/schema")) {
          if (known === null) return new Response("not found", { status: 404 });
          return Response.json({ settings: [{ setting: known ? "web_url" : "public_url" }] });
        }
        if (url.endsWith("/v1/settings")) {
          const file = /web_url = "([^"]+)"/.exec(await nodeConfig())?.[1] ?? null;
          if ((await read(join(node, "restarts"))) !== "") running = file;
          return Response.json({
            version: settingsVersion(await nodeConfig()),
            settings: file === null ? {} : { web_url: file },
            restart_pending: file === running ? [] : [{ setting: "web_url", running, file }],
          });
        }
        return Response.json({});
      }) as typeof fetch;

    /** Every file of both machines but `tailscale`'s state, by its path. */
    async function files(): Promise<Record<string, string>> {
      const all: Record<string, string> = {};
      for (const entry of await readdir(home, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name);
        if (entry.isFile() && !path.includes("/.tailscale/")) all[path] = await read(path);
      }
      return all;
    }

    /** Sets the engine there up through a tunnel, on `port`, with a `client.toml` that matches. */
    async function setUpOn(port: number): Promise<void> {
      await writeFile(
        join(node, ".config", "herdr-board", "config.toml"),
        NODE_CONFIG.replace("7317", String(port)),
      );
      const url = `http://127.0.0.1:${port}`;
      await writeFile(
        join(configDir, "client.toml"),
        `# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "${url}"\n`,
      );
      const t = await setup(
        ["--engine", "homelab", "--reach", "tunnel", "--bind", `127.0.0.1:${port}`],
        { fetch: engineThere(true, url) },
      );
      expect(t.code).toBe(0);
      expect(await read(join(node, ".ssh", "authorized_keys"))).toContain(
        `permitopen="127.0.0.1:${port}"`,
      );
    }

    test("an engine on another loopback port: the tunnel, its key, client.toml and the install stay", async () => {
      await setUpOn(9000);
      const before = await files();
      const t = await setup([...ARGS, "--yes"], {
        fetch: engineThere(true, "http://127.0.0.1:9000"),
      });
      expect(t.out).not.toContain("Failed");
      expect(t.code).toBe(0);
      expect(t.out).not.toContain("board engine install");
      expect(await tailscale.changes()).toEqual([SERVE(9000)]);
      const after = await files();
      const configPath = join(node, ".config", "herdr-board", "config.toml");
      expect(after[configPath]?.replace(`web_url = "${WEB}"\n`, "")).toBe(
        before[configPath] as string,
      );
      // Only web_url and the restart are new: no other file, on either machine.
      const restarts = join(node, "restarts");
      expect(after).toEqual({
        ...before,
        [configPath]: after[configPath] as string,
        [restarts]: "restarted\n",
      });
    });

    test("what the login shell there prints is no part of an answer", async () => {
      await setUpOn(9000);
      const before = await files();
      const t = await setup([...ARGS, "--yes"], {
        fetch: engineThere(true, "http://127.0.0.1:9000"),
        script: (input) => {
          // Every script is homelab's: this machine runs none, as its tunnel stays.
          const ran = runIn(node, input);
          return { ...ran, stdout: `Welcome to homelab\nconfig=no\n${ran.stdout}Goodbye\n` };
        },
      });
      expect(t.out).not.toContain("Failed");
      expect(t.code).toBe(0);
      expect(await tailscale.changes()).toEqual([SERVE(9000)]);
      const after = await files();
      const configPath = join(node, ".config", "herdr-board", "config.toml");
      expect(after[configPath]?.replace(`web_url = "${WEB}"\n`, "")).toBe(
        before[configPath] as string,
      );
      // The tunnel, its key and client.toml stay.
      expect({ ...after, [configPath]: "" }).toEqual({
        ...before,
        [configPath]: "",
        [join(node, "restarts")]: "restarted\n",
      });
    });

    test("an answer without the script's own output changes nothing", async () => {
      await setUpOn(9000);
      const before = await files();
      const t = await setup([...ARGS, "--yes"], {
        fetch: engineThere(true, "http://127.0.0.1:9000"),
        script: () => ({ code: 0, stdout: "Welcome to homelab\n", stderr: "" }),
      });
      expect(t.code).toBe(1);
      expect(t.out).toContain("can't read what homelab answered");
      expect(await files()).toEqual(before);
      expect(await tailscale.calls()).toEqual([]);
    });

    test("an engine there without a start script is refused before any change, unless it uses web_url", async () => {
      await rm(join(node, ".local", "bin", "board-engine-start"));
      const before = await files();
      const t = await setup([...ARGS, "--yes"], { fetch: engineThere() });
      expect(t.code).toBe(1);
      expect(t.out).toContain("~/.local/bin/board-engine-start");
      expect(t.out).toContain(
        "Nothing was changed; run this on homelab itself: board setup --engine here --tailscale-serve",
      );
      expect(await files()).toEqual(before);
      expect(await tailscale.calls()).toEqual([]);

      // Once that was done there, nothing is left to restart.
      await writeFile(
        join(node, ".config", "herdr-board", "config.toml"),
        `web_url = "${WEB}"\n${NODE_CONFIG}`,
      );
      running = WEB;
      const done = await setup([...ARGS, "--yes"], { fetch: engineThere() });
      expect(done.out).not.toContain("Failed");
      expect(done.code).toBe(0);
    });

    test("an engine on its Tailscale address is refused before anything is asked or changed", async () => {
      await writeFile(
        join(node, ".config", "herdr-board", "config.toml"),
        'bind = "100.64.0.5:7317"\n',
      );
      await writeFile(
        join(configDir, "client.toml"),
        '# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "http://100.64.0.5:7317"\n',
      );
      const before = await files();
      for (const more of [[], ["--yes"], ["--reach", "tunnel"]]) {
        const t = await setup([...ARGS, ...more], {
          fetch: engineThere(true, "http://100.64.0.5:7317"),
        });
        expect(t.code).toBe(1);
        expect(t.asked).toEqual([]);
        expect(t.out).toContain("listens on 100.64.0.5:7317, not on 127.0.0.1");
      }
      expect(await files()).toEqual(before);
      expect(await tailscale.calls()).toEqual([]);
    });

    test("a tunnel and client.toml made by hand that work are kept", async () => {
      await writeFile(join(node, ".config", "herdr-board", "token"), "secret\n");
      await writeFile(join(configDir, "client.toml"), 'url = "http://127.0.0.1:9100"\n');
      const t = await setup(ARGS, { fetch: engineThere(true, "http://127.0.0.1:9100") });
      expect(t.code).toBe(0);
      expect(t.asked).toHaveLength(3);
      expect(await tailscale.changes()).toEqual([SERVE(7317)]);
      expect(await read(join(node, ".ssh", "authorized_keys"))).toBe("");
      expect(await read(join(configDir, "client.toml"))).toBe('url = "http://127.0.0.1:9100"\n');
    });

    test("an engine that doesn't answer, another --bind, and a machine out of reach change nothing", async () => {
      const before = await files();
      const down = await setup([...ARGS, "--yes"], {
        fetch: (async () => {
          throw new Error("connection refused");
        }) as unknown as typeof fetch,
      });
      expect(down.code).toBe(1);
      expect(down.out).toContain("doesn't answer at http://127.0.0.1:7317 (connection refused)");
      expect(down.out).toContain("Nothing was changed");
      const bind = await setup([...ARGS, "--yes", "--bind", "127.0.0.1:9000"]);
      expect(bind.code).toBe(1);
      expect(bind.out).toContain('has bind = "127.0.0.1:7317", not "127.0.0.1:9000"');
      const unreachable = await setup([...ARGS, "--yes"], {
        script: () => ({ code: 255, stdout: "", stderr: "Permission denied (publickey)." }),
      });
      expect(unreachable.code).toBe(1);
      expect(unreachable.out).toContain("ssh-copy-id homelab");
      expect(await files()).toEqual(before);
      expect(await tailscale.calls()).toEqual([]);
    });

    test("adds it to an engine that is set up already, restarts it, and changes nothing again", async () => {
      const t = await setup(ARGS, { fetch: engineThere() });
      expect(t.out).not.toContain("Failed");
      expect(t.code).toBe(0);
      expect(t.asked).toEqual([
        "Run it on homelab?",
        "Add it to ~/.config/herdr-board/config.toml on homelab?",
        "Restart the engine on homelab to read web_url? Agent runs keep going.",
      ]);
      expect(await tailscale.changes()).toEqual([SERVE(7317)]);
      // The rest of the file, comments included, stays.
      expect((await nodeConfig()).replace(`web_url = "${WEB}"\n`, "")).toBe(NODE_CONFIG);
      expect(await nodeConfig()).toContain(`web_url = "${WEB}"`);
      expect(await read(join(node, "restarts"))).toBe("restarted\n");
      // Nothing of it here: no config, and no call of a tailscale on this machine.
      expect(await config()).toBe("");
      expect(await read(join(home, ".tailscale", "log"))).toBe("");

      const before = await nodeConfig();
      const again = await setup(ARGS, { fetch: engineThere() });
      expect(again.code).toBe(0);
      expect(again.asked).toEqual([]);
      expect(await nodeConfig()).toBe(before);
      expect(await tailscale.changes()).toHaveLength(1);
      expect(await read(join(node, "restarts"))).toBe("restarted\n");
    });

    test("a connection lost once tailscale serve ran: what may serve by now is said", async () => {
      let lost = false;
      const cut = { code: 255, stdout: "", stderr: "Connection to homelab closed" };
      const t = await setup(ARGS, {
        fetch: engineThere(),
        script: (input) => {
          if (input.includes("serve --bg")) {
            runIn(node, input);
            lost = true;
          }
          return lost ? cut : undefined;
        },
      });
      expect(t.code).toBe(1);
      expect(t.out).toContain(`tailscale serve ran on homelab, and may lead ${WEB} to the engine`);
      expect(t.out).toContain("Connection to homelab closed");
      expect(t.out).not.toContain("tailscale serve isn't set up");
      expect(await nodeConfig()).toBe(NODE_CONFIG);
      // Again, once it is back: it goes on from there.
      const again = await setup(ARGS, { fetch: engineThere() });
      expect(again.code).toBe(0);
      expect(again.asked).toHaveLength(2);
      expect(await tailscale.changes()).toHaveLength(1);
    });

    test("a restart there that fails is said, and nothing is claimed", async () => {
      await writeFile(
        join(node, ".local", "bin", "board-engine-start"),
        "#!/bin/sh\necho 'board-engine ended: no' >&2\nexit 1\n",
      );
      const t = await setup(ARGS, { fetch: engineThere() });
      expect(t.code).toBe(1);
      expect(t.out).toContain("Failed: restarting the engine on homelab");
      expect(t.out).toContain("board-engine ended: no");
      expect(t.out).not.toContain("The web board is at");
    });

    test("a port already served there is left alone", async () => {
      await tailscale.write("serve.json", other(443));
      const t = await setup(ARGS, { fetch: engineThere() });
      expect(t.code).toBe(1);
      expect(t.out).toContain("tailscale serve on homelab serves something else on port 443");
      expect(await tailscale.changes()).toEqual([]);
      expect(await nodeConfig()).toBe(NODE_CONFIG);
    });

    test.each([
      [false, "whose schema lacks it"],
      [null, "without a schema (404)"],
    ])("an engine from before web_url (%p: %s) is refused, and nothing changes", async (known) => {
      const before = await files();
      const old = await setup([...ARGS, "--yes"], { fetch: engineThere(known) });
      expect(old.code).toBe(1);
      expect(old.out).toContain("the engine on homelab is too old for tailscale serve");
      expect(old.out).toContain("update the engine on homelab (board engine update)");
      expect(await files()).toEqual(before);
      expect(await tailscale.calls()).toEqual([]);
    });

    /** `engineThere`, with other `GET /v1/settings` answers. */
    const withSettings = (change: (view: Record<string, unknown>) => Record<string, unknown>) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await engineThere()(input, init);
        if (!String(input).endsWith("/v1/settings")) return response;
        return Response.json(change((await response.json()) as Record<string, unknown>));
      }) as typeof fetch;

    test("a tunnel that leads to another engine than homelab's is refused before any change", async () => {
      const before = await files();
      const t = await setup([...ARGS, "--yes"], {
        fetch: withSettings((view) => ({ ...view, version: settingsVersion("# another\n") })),
      });
      expect(t.code).toBe(1);
      expect(t.out).toContain("isn't the one on homelab");
      expect(t.out).toContain("Nothing was changed");
      expect(await files()).toEqual(before);
      expect(await tailscale.calls()).toEqual([]);
    });

    test.each([
      ["another fresh install, with the same config text", "id-server", "id-homelab", "id-homelab"],
      ["the engine homelab itself is a client of", "id-server", "id-server", "id-homelab"],
      ["one, and homelab has never run any", "id-server", "id-server", undefined],
    ])("a tunnel that leads to %s is refused before any change", async (_, here, port, lock) => {
      reached = here;
      await answersThere(port);
      if (lock === undefined) await rm(lockThere());
      const before = await files();
      const t = await setup([...ARGS, "--yes"], { fetch: engineThere() });
      expect(t.code).toBe(1);
      expect(t.out).toContain("isn't the one on homelab");
      expect(t.out).toContain("Nothing was changed");
      expect(await files()).toEqual(before);
      expect(await tailscale.calls()).toEqual([]);
    });

    test("an engine that doesn't answer there where the proxy would look is refused before any change", async () => {
      const before = await files();
      const refused = async (
        message: string,
        script?: (input: string) => ExecResult | undefined,
      ) => {
        const t = await setup([...ARGS, "--yes"], {
          fetch: engineThere(),
          ...(script ? { script } : {}),
        });
        expect(t.code).toBe(1);
        expect(t.out).toContain(message);
        expect(t.out).toContain("Nothing was changed");
        expect(await files()).toEqual(before);
        expect(await tailscale.calls()).toEqual([]);
      };
      await answersThere("id-server");
      await refused("doesn't answer at http://127.0.0.1:7317 there, where tailscale serve looks");
      await answersThere(undefined);
      await refused("(curl: (7) Failed to connect)");
      expect(await read(join(node, ".tailscale", "curl-log"))).toContain(
        "http://127.0.0.1:7317/v1/session",
      );
      await refused("install curl on homelab", (input) =>
        input.includes("command -v curl") ? { code: 127, stdout: "", stderr: "" } : undefined,
      );
    });

    test("bind = localhost there is refused before anything is asked or changed", async () => {
      await writeFile(
        join(node, ".config", "herdr-board", "config.toml"),
        'bind = "localhost:7400"\n',
      );
      const before = await files();
      const t = await setup([...ARGS, "--yes"], { fetch: engineThere() });
      expect(t.code).toBe(1);
      expect(t.out).toContain('set bind = "127.0.0.1:7400" in ~/.config/herdr-board/config.toml');
      expect(await files()).toEqual(before);
      expect(await tailscale.calls()).toEqual([]);
    });

    test("a data folder elsewhere there is looked at", async () => {
      const path = join(node, "it's data", "runtime", "engine.lock");
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, await read(lockThere()));
      await rm(lockThere());
      await writeFile(
        join(node, ".config", "herdr-board", "config.toml"),
        `data_dir = "~/it's data"\n${NODE_CONFIG}`,
      );
      const t = await setup(ARGS, { fetch: engineThere() });
      expect(t.out).not.toContain("Failed");
      expect(t.code).toBe(0);
    });

    test("a first install there, then tailscale serve; a second run changes nothing", async () => {
      await rm(join(node, ".config"), { recursive: true });
      await rm(join(node, ".local"), { recursive: true });
      await rm(configDir, { recursive: true });
      // hc runs the pretend engine: it takes the data folder and writes its token.
      const fakes = {
        hc: `d="$HOME/.hc"; mkdir -p "$d"
case "$1" in
  run)
    echo run >> "$d/runs"
    mkdir -p "$HOME/.local/share/herdr-board/runtime"
    echo '{"pid":1,"host":"homelab","since":"","id":"id-homelab"}' > "$HOME/.local/share/herdr-board/runtime/engine.lock"
    echo secret > "$HOME/.config/herdr-board/token" ;;
  ls) echo '{"terminals":[{"address":"t9","name":"board-engine","state": "live"}]}' ;;
  read) echo "board-engine listening on http://127.0.0.1:7317/" ;;
esac`,
        loginctl: "echo yes",
        uname: 'if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi',
      };
      for (const [name, text] of Object.entries(fakes)) {
        await writeFile(join(fakeBin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
      }
      const bin = join(home, "new-engine");
      await writeFile(bin, "#!/bin/sh\necho 1.2.3\n", { mode: 0o755 });
      const runs = async () => (await read(join(node, ".hc", "runs"))).split("\n").length - 1;
      let restarted = 1;
      const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if ((await runs()) === 0) throw new Error("connection refused");
        const url = String(input);
        if (url.endsWith("/v1/health")) return Response.json({ status: "ok", version: "1.2.3" });
        const response = await engineThere()(input, init);
        if (!url.endsWith("/v1/settings")) return response;
        // The engine reads web_url when it starts again.
        const view = (await response.json()) as { settings: { web_url?: string } };
        const pending = view.settings.web_url !== undefined && (await runs()) === restarted;
        return Response.json({
          ...view,
          restart_pending: pending ? [{ setting: "web_url", running: null, file: WEB }] : [],
        });
      }) as typeof globalThis.fetch;

      const t = await setup([...ARGS, "--bin", bin], { fetch });
      expect(t.out).not.toContain("Failed");
      expect(t.code).toBe(0);
      const at = (q: string) => t.asked.findIndex((a) => a.startsWith(q));
      expect(at("Install the engine on homelab?")).toBeGreaterThan(-1);
      expect(at("Run it on homelab?")).toBeGreaterThan(at("Install the engine on homelab?"));
      expect(t.asked.slice(at("Run it on homelab?"))).toEqual([
        "Run it on homelab?",
        "Add it to ~/.config/herdr-board/config.toml on homelab?",
        "Restart the engine on homelab to read web_url? Agent runs keep going.",
      ]);
      expect(await tailscale.changes()).toEqual([SERVE(7317)]);
      expect(await nodeConfig()).toContain('bind = "127.0.0.1:7317"');
      expect(await nodeConfig()).toContain(`web_url = "${WEB}"`);
      expect(await runs()).toBe(2);
      expect(t.out).toContain(`The web board is at ${WEB} for your tailnet`);

      restarted = 0;
      const before = await files();
      const again = await setup(ARGS, { fetch });
      expect(again.code).toBe(0);
      expect(again.asked).toEqual([]);
      expect(await files()).toEqual(before);
      expect(await tailscale.changes()).toHaveLength(1);
    });

    test("a first install there that is declined leaves tailscale serve to do", async () => {
      await rm(join(node, ".config"), { recursive: true });
      await rm(configDir, { recursive: true });
      const t = await setup(ARGS, { ask: (q) => !q.startsWith("Install") });
      expect(t.asked).toContain("Install the engine on homelab?");
      expect(t.out).toContain("tailscale serve isn't set up yet");
      expect(t.out).not.toContain("The web board is at");
      expect(await tailscale.calls()).toEqual([]);
    });

    test("an engine that doesn't take web_url is never said to have the board", async () => {
      const missing = await setup(ARGS, {
        fetch: withSettings((view) => ({ ...view, settings: {}, restart_pending: [] })),
      });
      expect(missing.code).toBe(1);
      expect(missing.out).toContain(`doesn't have web_url = ${WEB} in its settings`);
      expect(missing.out).not.toContain("The web board is at");
      expect(missing.asked.join()).not.toContain("Restart");

      // Restarted, and still without it.
      const pending = [{ setting: "web_url", running: null, file: WEB }];
      const still = await setup(ARGS, {
        fetch: withSettings((view) => ({ ...view, restart_pending: pending })),
        startTimeoutMs: 100,
      });
      expect(still.code).toBe(1);
      expect(still.asked.join()).toContain("Restart");
      expect(still.out).toContain(`still runs without web_url = ${WEB}`);
      expect(still.out).not.toContain("The web board is at");
    });

    test("an engine this machine doesn't reach leaves it to do", async () => {
      await rm(join(configDir, "client.toml"));
      const t = await setup(ARGS, { ask: () => false });
      expect(t.out).toContain("tailscale serve isn't set up yet: once the engine on homelab runs");
      expect(await tailscale.calls()).toEqual([]);
    });
  });
});
