/**
 * `board nodes connect` (§7.10) against a stand-in engine, ssh and
 * herdr-core: the key-login check, SSH entries with ProxyJump, and that
 * neither ~/.ssh/config nor herdr-core is changed without the person's yes.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { terminalAsk } from "./commands/mods.ts";
import {
  configuredHosts,
  parseTarget,
  sshEntry,
  unsafeConfigValue,
  unsafeSshValue,
} from "./commands/nodes.ts";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";

const NODES = {
  checked_at: "2026-12-01T12:00:00Z",
  running_agents_error: null,
  nodes: [
    { node: "homelab", roles: ["control", "worker"], ssh: null },
    {
      node: "gpu-box",
      roles: ["worker"],
      ssh: { host: "gpu-box", target: "dev@10.0.0.7", via: false },
    },
    {
      node: "server",
      roles: ["worker"],
      ssh: { host: "server", target: "server:2222", via: false },
    },
    {
      node: "wsl",
      roles: ["worker"],
      ssh: { host: "wsl", target: "wsl.exe -d Ubuntu", via: true },
    },
    { node: "lost", roles: ["worker"], ssh: null },
  ],
};

let home: string;
beforeEach(async () => {
  home = await tempDir();
});
afterEach(async () => {
  await removeDir(home);
});

interface Setup {
  url?: string;
  /** Hosts ssh logs in to with a key. */
  reachable?: string[];
  answers?: (boolean | undefined)[];
  known?: string[];
  args?: string[];
  nodes?: typeof NODES.nodes;
}

function cli(setup: Setup = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const ran: { argv: readonly string[]; interactive: boolean }[] = [];
  const added: string[] = [];
  const answers = [...(setup.answers ?? [])];
  const reachable = new Set(setup.reachable ?? ["homelab"]);
  const runtime = new FakeRuntime();
  for (const name of setup.known ?? []) runtime.machine(name, "connected");
  const options = {
    env: { BOARD_URL: setup.url ?? "http://homelab:7317", BOARD_TOKEN: "tok" },
    home,
    configDir: join(home, ".config/herdr-board"),
    fetch: (async () =>
      Response.json({ ...NODES, nodes: setup.nodes ?? NODES.nodes })) as unknown as typeof fetch,
    runtime: () => runtime,
    ask: async (question: string) => {
      asked.push(question);
      return answers.shift();
    },
    addMachine: async (target: string, name: string) => {
      added.push(`${name} ${target}`);
      return 0;
    },
    exec: async (
      argv: readonly string[],
      opts: { interactive?: boolean } = {},
    ): Promise<ExecResult> => {
      ran.push({ argv, interactive: opts.interactive ?? false });
      if (argv[0] === "ssh") {
        const host = argv.at(-2) as string;
        return reachable.has(host)
          ? { code: 0, stdout: "", stderr: "" }
          : { code: 255, stdout: "", stderr: `${host}: Permission denied (publickey,password).` };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t),
  };
  const run = () => main(["nodes", "connect", ...(setup.args ?? [])], options);
  const runWithoutAsk = () => {
    const { ask: _ask, ...rest } = options;
    return main(["nodes", "connect", ...(setup.args ?? [])], rest);
  };
  const hcAdds = () => added;
  return { run, runWithoutAsk, out, err, asked, ran, hcAdds, text: () => out.join("\n") };
}

const sshConfig = () => join(home, ".ssh/config");
const readConfig = () => readFile(sshConfig(), "utf8").catch(() => null);

test("checks the key login, prints ProxyJump entries, and adds them and the machines on yes", async () => {
  const t = cli({ reachable: ["homelab", "dev@10.0.0.7"], answers: [true, true] });
  expect(await t.run()).toBe(0);
  // Key login first, with password prompts off.
  expect(t.ran[0]?.argv).toEqual([
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "--",
    "homelab",
    "true",
  ]);
  // gpu-box is reached directly; server isn't, so it jumps through homelab.
  expect(t.ran.find((r) => r.argv.includes("server"))?.argv).toContain("-p");
  expect(t.text()).toContain("Host server\n  HostName server\n  Port 2222\n  ProxyJump homelab");
  expect(t.text()).toContain("wsl: skipped");
  expect(t.text()).toContain("lost: skipped");
  expect(t.asked).toEqual([`Add these entries to ${sshConfig()}?`, "Run these 2 now?"]);
  expect(await readConfig()).toBe(
    "# Added by board nodes connect\nHost server\n  HostName server\n  Port 2222\n  ProxyJump homelab\n",
  );
  expect((await stat(sshConfig())).mode & 0o777).toBe(0o600);
  expect(t.hcAdds()).toEqual(["gpu-box dev@10.0.0.7", "server server"]);
  expect(t.text()).toContain("hc machine add --name server server");
});

test("never edits ~/.ssh/config without a yes (§7.10)", async () => {
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(sshConfig(), "Host homelab\n  User dev\n");
  for (const answers of [[false, true], [undefined, undefined], []]) {
    const t = cli({ answers });
    expect(await t.run()).toBe(0);
    expect(t.asked[0]).toBe(`Add these entries to ${sshConfig()}?`);
    expect(await readConfig()).toBe("Host homelab\n  User dev\n");
    expect(t.text()).toContain("is unchanged");
    // Without the entries, the workers that need them aren't added either.
    expect(t.hcAdds()).toEqual([]);
  }
});

test("a no to hc machine add adds no machines", async () => {
  const t = cli({ reachable: ["homelab", "dev@10.0.0.7", "server"], answers: [false] });
  expect(await t.run()).toBe(0);
  expect(t.asked).toEqual(["Run these 2 now?"]);
  expect(t.hcAdds()).toEqual([]);
  expect(await readConfig()).toBeNull();
});

test("fails without a key login to the control node, and changes nothing", async () => {
  const t = cli({ reachable: [] });
  expect(await t.run()).toBe(1);
  expect(t.err.join("\n")).toContain("can't log in to the control node (homelab) with an SSH key");
  expect(t.err.join("\n")).toContain("ssh-copy-id homelab");
  expect(t.asked).toEqual([]);
  expect(t.ran).toHaveLength(1);
  expect(await readConfig()).toBeNull();
});

test("skips workers this machine's herdr-core knows, and uses the person's own Host entries", async () => {
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(sshConfig(), "Host server\n  HostName 192.168.1.9\n");
  const t = cli({
    known: ["gpu-box"],
    reachable: ["dev@homelab"],
    answers: [true],
    args: ["--jump", "dev@homelab"],
  });
  expect(await t.run()).toBe(0);
  expect(t.ran[0]?.argv.at(-2)).toBe("dev@homelab");
  expect(t.text()).toContain("gpu-box: skipped, this machine's herdr-core knows gpu-box");
  expect(t.asked).toEqual(["Run it now?"]);
  expect(t.hcAdds()).toEqual(["server server"]);
  expect(await readConfig()).toBe("Host server\n  HostName 192.168.1.9\n");
});

test("on the control node itself there is nothing to connect", async () => {
  const t = cli({ url: "http://127.0.0.1:7317" });
  expect(await t.run()).toBe(0);
  expect(t.text()).toContain("This machine is the control node");
  expect(t.ran).toEqual([]);
});

test("parseTarget, sshEntry and configuredHosts", () => {
  expect(parseTarget("dev@10.0.0.7:2222")).toEqual({ user: "dev", host: "10.0.0.7", port: "2222" });
  expect(parseTarget("gpu-box")).toEqual({ host: "gpu-box" });
  expect(parseTarget("dev@[fd00::7]:22")).toEqual({ user: "dev", host: "fd00::7", port: "22" });
  expect(parseTarget("fd00::7")).toEqual({ host: "fd00::7" });
  expect(sshEntry("gpu-box", "dev@10.0.0.7", "homelab")).toBe(
    "Host gpu-box\n  HostName 10.0.0.7\n  User dev\n  ProxyJump homelab\n",
  );
  expect([...configuredHosts("Host a B\n  HostName x\nhost c\nMatch host d\n")]).toEqual([
    "a",
    "b",
    "c",
  ]);
});

test("board nodes needs connect", async () => {
  const err: string[] = [];
  const options = { home, out: () => {}, err: (e: string) => err.push(e) };
  expect(await main(["nodes"], options)).toBe(2);
  expect(await main(["nodes", "list"], options)).toBe(2);
  expect(err.join("\n")).toContain("unknown command nodes list");
});

test("a machine name or target that could read as an option or a new line is skipped (§7.10)", async () => {
  const t = cli({
    nodes: [
      { node: "homelab", roles: ["control", "worker"], ssh: null },
      {
        node: "a",
        roles: ["worker"],
        ssh: { host: "evil\n  ProxyCommand x", target: "a", via: false },
      },
      { node: "b", roles: ["worker"], ssh: { host: "b", target: "-oProxyCommand=x", via: false } },
      {
        node: "c",
        roles: ["worker"],
        ssh: { host: "c", target: "dev@-oProxyCommand=x", via: false },
      },
      { node: "d", roles: ["worker"], ssh: { host: "d", target: "d host", via: false } },
      {
        node: "gpu-box",
        roles: ["worker"],
        ssh: { host: "gpu-box", target: "gpu-box", via: false },
      },
    ],
    answers: [true, true],
  });
  expect(await t.run()).toBe(0);
  for (const node of ["a", "b", "c", "d"]) expect(t.text()).toContain(`${node}: skipped, its `);
  // Only the safe worker reaches ssh, behind --.
  const probes = t.ran.filter((r) => r.argv[0] === "ssh").map((r) => r.argv.slice(-3));
  expect(probes).toEqual([
    ["--", "homelab", "true"],
    ["--", "gpu-box", "true"],
  ]);
  expect(await readConfig()).toContain("Host gpu-box\n  HostName gpu-box\n  ProxyJump homelab\n");
  expect(await readConfig()).not.toContain("ProxyCommand");
  expect(t.hcAdds()).toEqual(["gpu-box gpu-box"]);
});

test('a machine name that would be a Host pattern, or a %/" in the host or user, is skipped (§7.10)', async () => {
  const t = cli({
    nodes: [
      { node: "homelab", roles: ["control", "worker"], ssh: null },
      { node: "a", roles: ["worker"], ssh: { host: "*", target: "a", via: false } },
      { node: "b", roles: ["worker"], ssh: { host: "!x", target: "b", via: false } },
      { node: "c", roles: ["worker"], ssh: { host: "a,b", target: "c", via: false } },
      { node: "d", roles: ["worker"], ssh: { host: "d", target: "%h.example", via: false } },
      { node: "e", roles: ["worker"], ssh: { host: "e", target: '"x"@e', via: false } },
      {
        node: "gpu-box",
        roles: ["worker"],
        ssh: { host: "gpu-box", target: "dev@[fd00::7]:2222", via: false },
      },
    ],
    answers: [true, true],
  });
  expect(await t.run()).toBe(0);
  for (const node of ["a", "b", "c", "d", "e"])
    expect(t.text()).toContain(`${node}: skipped, its `);
  const config = await readConfig();
  expect(config).toContain("Host gpu-box\n  HostName fd00::7\n  User dev\n  Port 2222\n");
  expect(config).not.toMatch(/Host [*!]|Host a,b|%|"/);
  expect(t.hcAdds()).toEqual(["gpu-box gpu-box"]);
});

test("unsafeConfigValue", () => {
  expect(unsafeConfigValue("gpu-box.lan", "name")).toBeUndefined();
  expect(unsafeConfigValue("fd00::7", "host")).toBeUndefined();
  expect(unsafeConfigValue("dev@[::1]:22", "jump")).toBeUndefined();
  for (const name of ["*", "?x", "!x", "a,b", "%h", '"a"', "a:b"]) {
    expect(unsafeConfigValue(name, "name")).toContain("has characters other than");
  }
  expect(unsafeConfigValue("%h", "host")).toContain("has characters other than");
  expect(unsafeConfigValue("a,b", "jump")).toContain("has characters other than");
  expect(unsafeConfigValue("-x", "name")).toBe("starts with -");
});

test("a --jump that could read as an option or a new line is refused", async () => {
  for (const jump of ["-oProxyCommand=x", "homelab\nHost *", "homelab,evil", "%h"]) {
    const t = cli({ args: ["--jump", jump] });
    expect(await t.run()).not.toBe(0);
    expect(t.err.join("\n")).toContain("the control node's SSH host");
    expect(t.ran).toEqual([]);
  }
});

test("unsafeSshValue", () => {
  expect(unsafeSshValue("dev@10.0.0.7")).toBeUndefined();
  expect(unsafeSshValue("[::1]:22")).toBeUndefined();
  expect(unsafeSshValue("-v")).toBe("starts with -");
  expect(unsafeSshValue("a\nb")).toBe("has white space or a control character");
  expect(unsafeSshValue("a\u001bb")).toBe("has white space or a control character");
  expect(unsafeSshValue("")).toBe("is empty");
});

test("without a terminal, nodes connect's questions say how to answer, not --yes", async () => {
  const t = cli({ answers: [] });
  const tty = process.stdin.isTTY;
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  try {
    // No `ask` of the test's own: the command asks on the terminal, which there isn't.
    expect(await t.runWithoutAsk()).toBe(0);
    const err: string[] = [];
    const context = { err: (text: string) => err.push(text) } as unknown as Parameters<
      typeof terminalAsk
    >[0];
    expect(await terminalAsk(context)("Install?")).toBeUndefined();
    expect(err).toEqual(["Install? [y/N] no (not asked: no terminal; pass --yes to agree)"]);
  } finally {
    Object.defineProperty(process.stdin, "isTTY", { value: tty, configurable: true });
  }
  expect(t.err).toContain(
    `Add these entries to ${sshConfig()}? [y/N] no (not asked: no terminal; run it in a terminal to answer)`,
  );
  expect(t.err.join("\n")).not.toContain("--yes");
});
