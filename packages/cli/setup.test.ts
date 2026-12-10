/**
 * `board setup` (§4.6). Here: the config, the data folder and `board engine
 * start` through the fake runtime, whose `board-engine` program starts the
 * real engine in this process. On another machine: this machine's tunnel
 * (key, restricted line there, unit here), then `board engine install`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Engine, startEngine } from "@herdr-board/engine/main";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { ENGINE_TERMINAL_NAME } from "./commands/engine.ts";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";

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
  for (const name of ["ssh", "systemctl"]) {
    await writeFile(join(fakeBin, name), `#!/bin/sh\necho "$*" >> "$HOME/.${name}-log"\n`);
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
  answers: { ask?: (q: string) => boolean; prompts?: string[] } = {},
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
  });
  return { code, out: out.join("\n"), asked };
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
      `127.0.0.2:${port}`,
    ]);
    expect(t.out).not.toContain("err:");
    expect(t.code).toBe(0);
    expect(await read(join(configDir, "config.toml"))).toContain(`bind = "127.0.0.2:${port}"`);
    expect((await stat(join(home, ".local", "share", "herdr-board", ".git"))).isDirectory()).toBe(
      true,
    );
    expect(runtime.callsOf("start")).toHaveLength(1);
    expect(await read(join(configDir, "client.toml"))).toBe(
      `# Written by board setup (spec §4.6, §12.4).\nurl = "http://127.0.0.2:${port}"\n`,
    );
    expect(t.asked).toEqual([
      "Create it?",
      `Write ${join(configDir, "client.toml")} so this machine's board and the mods use http://127.0.0.2:${port}?`,
    ]);
    expect(t.out).toContain("Next, add each worker: board nodes add <name> --ssh <worker>");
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
      "Add it to ~/.ssh/authorized_keys on homelab?",
      "Write it and start the tunnel?",
      "Install the engine on homelab?",
    ]);
    expect(t.out).toContain(
      "board engine install --on homelab --bind 127.0.0.1:7317 --url http://127.0.0.1:7317",
    );

    // Again: the key and unit are there; only the install is asked.
    const again = await setup(["--engine", "homelab", "--reach", "tunnel"], {
      ask: (q) => !q.startsWith("Install the engine"),
    });
    expect(again.asked).toEqual(["Install the engine on homelab?"]);
    expect((await read(join(node, ".ssh", "authorized_keys"))).trim().split("\n")).toHaveLength(1);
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
