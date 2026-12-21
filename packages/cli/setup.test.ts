/**
 * `board setup` (§4.7). Here: the config, the data folder and `board engine
 * start` through the fake runtime, whose `board-engine` program starts the
 * real engine in this process. On another machine: this machine's tunnel
 * (key, restricted line there, unit here), then `board engine install`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Engine, startEngine } from "@herdr-board/engine/main";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { ENGINE_TERMINAL_NAME } from "./commands/engine.ts";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";
import { Progress } from "./progress.ts";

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
    await writeFile(join(fakeBin, name), text);
    await chmod(join(fakeBin, name), 0o755);
  }
  runtime = new FakeRuntime();
  runtime.program(ENGINE_TERMINAL_NAME, {
    start: async (terminal) => {
      try {
        engine = await startEngine({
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
    startTimeoutMs: 5_000,
    startPollMs: 20,
    platform: "linux",
    exec: async (argv, opts = {}) => {
      if (argv[0] === "sh") return runIn(home, opts.input);
      expect(argv.slice(-3)).toEqual(["homelab", "sh", "-s"]);
      return runIn(node, opts.input);
    },
    ask: async (q) => {
      asked.push(q);
      return answers.ask ? answers.ask(q) : true;
    },
    prompt: async () => prompts.shift(),
    ...(answers.fetch ? { fetch: answers.fetch } : {}),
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
      "Logging in to homelab once, accepting its host key…",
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
    await writeFile(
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
      "Failed: this machine can't log in to homelab with the tunnel's key (ssh: connect to host homelab port 22: Connection timed out), so the tunnel's service isn't written.",
    );
    expect(t.out).toContain("The tunnel isn't complete, so the engine isn't installed yet");
    expect(t.out).toContain("2 step(s) left to do by hand (1 of them failed) (above).");
  });

  test("a write of authorized_keys there that fails is said with why, left to do, and the run goes on", async () => {
    // ~/.ssh on the machine is a file: its authorized_keys can't be written.
    await writeFile(join(node, ".ssh"), "not a folder\n");
    // An rm -f that succeeds on a path under a file, as GNU rm does (BSD rm
    // fails): the write must fail on its own, not by its last command.
    await writeFile(join(fakeBin, "rm"), '#!/bin/sh\n/bin/rm "$@" 2>/dev/null\nexit 0\n');
    await chmod(join(fakeBin, "rm"), 0o755);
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
    await writeFile(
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

  test("a worker tunnel made here already forwards the engine: it is kept", async () => {
    const path = join(home, ".config", "systemd", "user", "board-tunnel-engine.service");
    await mkdir(join(home, ".config", "systemd", "user"), { recursive: true });
    await writeFile(
      path,
      "ExecStart=ssh -L 127.0.0.1:7317:127.0.0.1:7317 -R 127.0.0.1:20001:127.0.0.1:22 -- homelab\n",
    );
    const t = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install"),
    });
    expect(t.out).toContain("its tunnel reaches the engine at 127.0.0.1:7317 already");
    expect(await read(path)).toContain(" -R ");
  });
});
