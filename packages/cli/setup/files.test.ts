/**
 * The files guided setup writes (§4.7): tunnel services, restricted keys,
 * node sections and the PATH line. Where the tools are on the machine, the
 * systemd unit is checked by `systemd-analyze` and a restricted key against
 * a real `sshd` on a loopback port.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGlobalConfig } from "@herdr-board/core";
import {
  engineForwardTarget,
  freeTunnelPort,
  hasKey,
  hasNodeSection,
  isProxyCommand,
  keyLimitsOf,
  launchdTunnelAgent,
  nodeAddition,
  nodeSection,
  PATH_LINE,
  parseTunnelService,
  replacementMachine,
  restrictedKey,
  safeComment,
  sameSshTarget,
  setDefaultNode,
  startTunnelScript,
  systemdTunnelUnit,
  type Tunnel,
  tunnelArgv,
  tunnelLoginKey,
  tunnelPort,
  tunnelPorts,
  tunnelServiceFile,
  tunnelServicePath,
  updateNodeSection,
  withPathLine,
} from "./files.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOvR3m0Gz1yJb8D2o5wUq5rVJ8m2b6K9nW6s9wJx0Q1a";

const WORKER: Tunnel = {
  id: "engine",
  host: "homelab",
  key: "/home/dev/.ssh/board-tunnel-engine",
  local: [{ listen: "127.0.0.1:7317", to: "127.0.0.1:7317" }],
  remote: [{ listen: "127.0.0.1:22001", to: "127.0.0.1:22" }],
};

describe("tunnelArgv", () => {
  test("forwards with explicit loopback addresses, never asks, fails on a forward it can't set up", () => {
    expect(tunnelArgv(WORKER, "/usr/bin/ssh")).toEqual([
      "/usr/bin/ssh",
      "-N",
      "-i",
      "/home/dev/.ssh/board-tunnel-engine",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=20",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-L",
      "127.0.0.1:7317:127.0.0.1:7317",
      "-R",
      "127.0.0.1:22001:127.0.0.1:22",
      "--",
      "homelab",
    ]);
  });

  test("refuses a host that reads as an option, a forward that isn't ip:port, a bad id", () => {
    expect(() => tunnelArgv({ ...WORKER, host: "-oProxyCommand=x" }, "ssh")).toThrow();
    expect(() => tunnelArgv({ ...WORKER, host: "home lab" }, "ssh")).toThrow();
    expect(() =>
      tunnelArgv({ ...WORKER, local: [{ listen: "7317", to: "127.0.0.1:7317" }] }, "ssh"),
    ).toThrow("isn't an ip:port");
    expect(() => tunnelArgv({ ...WORKER, id: "../x" }, "ssh")).toThrow("isn't a name");
  });
});

describe("systemdTunnelUnit", () => {
  const unit = systemdTunnelUnit(WORKER, "/usr/bin/ssh", "board nodes add");

  test("restarts the tunnel forever, 10 s after it ends, with a PATH for ProxyCommands", () => {
    expect(unit).toContain("# Written by `board nodes add` (spec §4.7).");
    expect(unit).toContain("Restart=always\nRestartSec=10\n");
    expect(unit).toContain("StartLimitIntervalSec=0\n");
    expect(unit).toContain("Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin\n");
    expect(unit).toContain(
      "ExecStart=/usr/bin/ssh -N -i /home/dev/.ssh/board-tunnel-engine -o IdentitiesOnly=yes",
    );
    expect(unit).toContain("-R 127.0.0.1:22001:127.0.0.1:22 -- homelab\n");
    expect(unit).toContain("[Install]\nWantedBy=default.target\n");
  });

  test("quotes a key path with a space, and escapes %", () => {
    const odd = systemdTunnelUnit({ ...WORKER, key: "/home/a b/100%/key" }, "/usr/bin/ssh", "x");
    expect(odd).toContain('-i "/home/a b/100%%/key"');
  });

  const analyze = Bun.which("systemd-analyze");
  test.skipIf(!analyze)("systemd-analyze verifies it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "board-unit-"));
    try {
      const path = join(dir, "board-tunnel-engine.service");
      const ssh = Bun.which("ssh") ?? "/usr/bin/ssh";
      await writeFile(path, systemdTunnelUnit(WORKER, ssh, "board nodes add"));
      const proc = Bun.spawnSync([analyze as string, "--user", "verify", path]);
      expect({ code: proc.exitCode, err: proc.stderr.toString() }).toEqual({ code: 0, err: "" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("launchdTunnelAgent", () => {
  const plist = launchdTunnelAgent(WORKER, "/usr/bin/ssh", "/Users/dev", "board nodes add");

  test("runs at login, keeps it alive, throttled to 10 s, with a PATH that has Homebrew", () => {
    expect(plist).toStartWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist');
    expect(plist).toContain("<key>Label</key>\n  <string>dev.herdr.board-tunnel.engine</string>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(plist).toContain("<key>ThrottleInterval</key>\n  <integer>10</integer>");
    expect(plist).toContain("<string>/Users/dev/.local/bin:/opt/homebrew/bin:");
    const array = plist.slice(plist.indexOf("<array>"), plist.indexOf("</array>"));
    const args = [...array.matchAll(/<string>(.*)<\/string>/g)].map((m) => m[1]);
    expect(args).toEqual(tunnelArgv(WORKER, "/usr/bin/ssh"));
  });

  test("escapes XML in values", () => {
    const odd = launchdTunnelAgent({ ...WORKER, key: "/Users/a&b/key" }, "/usr/bin/ssh", "/x", "x");
    expect(odd).toContain("<string>/Users/a&amp;b/key</string>");
  });
});

describe("service files by OS", () => {
  test("Linux gets a systemd user unit, macOS a launchd agent", () => {
    expect(tunnelServicePath("engine", "Linux")).toBe(
      ".config/systemd/user/board-tunnel-engine.service",
    );
    expect(tunnelServicePath("engine", "Darwin")).toBe(
      "Library/LaunchAgents/dev.herdr.board-tunnel.engine.plist",
    );
    expect(tunnelServiceFile(WORKER, "Linux", "ssh", "/h", "c")).toContain("[Service]");
    expect(tunnelServiceFile(WORKER, "Darwin", "ssh", "/h", "c")).toContain("<plist");
    expect(startTunnelScript("engine", "Linux")).toContain(
      "systemctl --user restart board-tunnel-engine.service",
    );
    expect(startTunnelScript("engine", "Darwin")).toContain(
      'launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.herdr.board-tunnel.engine.plist"',
    );
  });
});

describe("a tunnel through a ProxyCommand", () => {
  // AWS SSM's, with what a service file must keep as it is: quotes, % (ssh's
  // tokens; systemd's specifiers), $ (systemd's variables) and & (XML).
  const proxy =
    'sh -c "aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p && echo $HOME"';
  const viaProxy: Tunnel = { ...WORKER, host: "ubuntu@i-0123456789abcdef0", proxy };

  test("is an -o ProxyCommand before the forwards; a line with a control character is refused", () => {
    const argv = tunnelArgv(viaProxy, "/usr/bin/ssh");
    expect(argv.slice(-8)).toEqual([
      "-o",
      `ProxyCommand=${proxy}`,
      "-L",
      "127.0.0.1:7317:127.0.0.1:7317",
      "-R",
      "127.0.0.1:22001:127.0.0.1:22",
      "--",
      "ubuntu@i-0123456789abcdef0",
    ]);
    expect(() => tunnelArgv({ ...WORKER, proxy: "nc %h %p\nrm -rf ~" }, "ssh")).toThrow(
      "isn't a ProxyCommand",
    );
    expect(isProxyCommand("nc %h %p")).toBe(true);
    expect(isProxyCommand(" ")).toBe(false);
    expect(isProxyCommand("a\tb")).toBe(false);
  });

  test("each service file gives back its host, ProxyCommand and forwards", () => {
    for (const os of ["Linux", "Darwin"]) {
      for (const tunnel of [WORKER, viaProxy, { ...WORKER, key: "/home/a b/100%/k$y" }]) {
        const file = tunnelServiceFile(tunnel, os, "/usr/bin/ssh", "/home/dev", "board nodes add");
        const { id: _id, key: _key, ...rest } = tunnel;
        expect(parseTunnelService(file)).toEqual(rest);
      }
    }
    expect(systemdTunnelUnit(viaProxy, "/usr/bin/ssh", "x")).toContain(
      '"ProxyCommand=sh -c \\"aws ssm start-session --target %%h --document-name AWS-StartSSHSession --parameters portNumber=%%p && echo $$HOME\\""',
    );
    expect(parseTunnelService("[Service]\nExecStart=/bin/true\n")).toBeUndefined();
    expect(parseTunnelService("")).toBeUndefined();
  });

  const ssh = Bun.which("ssh");
  test.skipIf(!ssh)("ssh reads the command line as written (ssh -G)", () => {
    const parsed = parseTunnelService(systemdTunnelUnit(viaProxy, ssh as string, "x"));
    const argv = tunnelArgv({ ...viaProxy, ...parsed }, ssh as string);
    const proc = Bun.spawnSync([ssh as string, "-G", "-F", "/dev/null", ...argv.slice(2)]);
    const out = proc.stdout.toString();
    expect(out).toContain(`proxycommand ${proxy}\n`);
    expect(out).toContain("hostname i-0123456789abcdef0\n");
    expect(out).toContain("user ubuntu\n");
  });

  const plutil = Bun.which("plutil");
  test.skipIf(!plutil)("plutil accepts the launchd agent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "board-plist-"));
    try {
      const path = join(dir, "dev.herdr.board-tunnel.engine.plist");
      await writeFile(path, launchdTunnelAgent(viaProxy, "/usr/bin/ssh", "/Users/dev", "x"));
      const proc = Bun.spawnSync([plutil as string, "-lint", path]);
      expect(proc.exitCode).toBe(0);
      const json = Bun.spawnSync([plutil as string, "-convert", "json", "-o", "-", path]);
      const agent = JSON.parse(json.stdout.toString()) as { ProgramArguments: string[] };
      expect(agent.ProgramArguments).toEqual(tunnelArgv(viaProxy, "/usr/bin/ssh"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("restrictedKey", () => {
  test("only forwarding, only to and from the named loopback ports, no shell", () => {
    expect(
      restrictedKey(`${KEY} dev@laptop`, {
        open: ["127.0.0.1:7317"],
        listen: ["127.0.0.1:22001"],
        comment: "board-tunnel gpu-box",
      }),
    ).toBe(
      `restrict,port-forwarding,permitopen="127.0.0.1:7317",permitlisten="127.0.0.1:22001",command="/bin/false" ${KEY} board-tunnel gpu-box`,
    );
  });

  test("a key that mustn't listen may listen only on port 1, which sshd can't bind", () => {
    const line = restrictedKey(KEY, { open: ["127.0.0.1:7317"], listen: [], comment: "c" });
    expect(line).toContain('permitlisten="127.0.0.1:1"');
  });

  test("refuses what isn't a public key, and options smuggled into values", () => {
    const limits = { open: ["127.0.0.1:7317"], listen: [], comment: "c" };
    expect(() => restrictedKey("not a key", limits)).toThrow("isn't an SSH public key");
    expect(() =>
      restrictedKey(KEY, { ...limits, open: ['127.0.0.1:7317",command="sh'] }),
    ).toThrow();
    expect(() => restrictedKey(KEY, { ...limits, comment: "a\nb" })).toThrow();
  });

  test("the control node's key on a worker: from the tunnel's loopback only", () => {
    expect(tunnelLoginKey(KEY, "board control dev")).toBe(
      `from="127.0.0.1,::1" ${KEY} board control dev`,
    );
  });

  test("hasKey finds a key with or without options", () => {
    const blob = KEY.split(" ")[1];
    expect(hasKey(`ssh-rsa AAAA x\nrestrict ${KEY} c\n`, KEY)).toBe(true);
    expect(hasKey(`${KEY}\n`, `${KEY} other-comment`)).toBe(true);
    expect(hasKey(`ssh-ed25519 ${blob}X c\n`, KEY)).toBe(false);
  });
});

describe("keyLimitsOf", () => {
  test("reads what a key's line allows, and its comment; none listening is none", () => {
    const worker = restrictedKey(KEY, {
      open: ["127.0.0.1:7317"],
      listen: ["127.0.0.1:22001"],
      comment: "board-tunnel laptop",
    });
    const client = restrictedKey(KEY, {
      open: ["127.0.0.1:7317"],
      listen: [],
      comment: "board-tunnel client",
    });
    const text = (line: string) => `ssh-ed25519 AAAAother someone\n${line}\n`;
    expect(keyLimitsOf(text(worker), KEY)).toEqual({
      open: ["127.0.0.1:7317"],
      listen: ["127.0.0.1:22001"],
      comment: "board-tunnel laptop",
    });
    expect(keyLimitsOf(text(client), KEY)).toEqual({
      open: ["127.0.0.1:7317"],
      listen: [],
      comment: "board-tunnel client",
    });
    expect(keyLimitsOf(`${KEY} plain\n`, KEY)).toEqual({ open: [], listen: [], comment: "plain" });
    expect(keyLimitsOf("ssh-ed25519 AAAAother someone\n", KEY)).toBeUndefined();
  });
});

describe("nodeSection", () => {
  test("a worker with its machine and engine_url, valid in the engine's config", () => {
    const section = nodeSection(
      { name: "gpu-box", runtime: "gpu-box", engineUrl: "http://127.0.0.1:7317" },
      "board nodes add",
    );
    expect(section).toBe(
      "# Added by board nodes add (spec §4.7).\n" +
        "[nodes.gpu-box]\n" +
        'roles = ["worker"]\n' +
        'runtime = "gpu-box"\n' +
        'engine_url = "http://127.0.0.1:7317"\n',
    );
  });

  test("nodeAddition adds the control node to a config that declares none, and stays valid", () => {
    const section = { name: "gpu-box", runtime: "gpu-box", engineUrl: "http://127.0.0.1:7317" };
    const config = 'bind = "127.0.0.1:7317"';
    const text = config + nodeAddition(config, false, section, "board nodes add");
    expect(text).toContain("\n\n# Added by board nodes add (spec §4.7): the control node");
    const parsed = parseGlobalConfig(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.nodes?.self).toMatchObject({ roles: ["control", "worker"] });
      expect(parsed.value.nodes?.["gpu-box"]).toMatchObject({
        roles: ["worker"],
        runtime: "gpu-box",
        engine_url: "http://127.0.0.1:7317",
      });
    }
    // With a control node already, only the worker's section.
    const declared = '[nodes.self]\nroles = ["control", "worker"]\n';
    const more = nodeAddition(declared, true, section, "board nodes add");
    expect(more).toStartWith("\n# Added by board nodes add (spec §4.7).\n[nodes.gpu-box]");
    expect(parseGlobalConfig(declared + more).ok).toBe(true);
  });

  test("nodeAddition may declare the control node as running the engine only", () => {
    const section = { name: "gpu-box", runtime: "gpu-box" };
    const config = setDefaultNode('bind = "127.0.0.1:7317"\n', "gpu-box");
    const text = config + nodeAddition(config, false, section, "board nodes add", ["control"]);
    expect(text).toContain(
      '# Added by board nodes add (spec §4.7): the control node, it runs the engine only.\n[nodes.self]\nroles = ["control"]\n',
    );
    const parsed = parseGlobalConfig(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.default_node).toBe("gpu-box");
      expect(parsed.value.nodes?.self).toMatchObject({ roles: ["control"] });
    }
  });

  test("setDefaultNode replaces the top-level line, or adds one where top-level keys end", () => {
    expect(setDefaultNode('bind = "x"\ndefault_node = "self"\n', "gpu-box")).toBe(
      'bind = "x"\ndefault_node = "gpu-box"\n',
    );
    expect(setDefaultNode('bind = "x"', "gpu-box")).toBe('bind = "x"\ndefault_node = "gpu-box"\n');
    expect(setDefaultNode("", "gpu-box")).toBe('default_node = "gpu-box"\n');
    // Before the first table and the comments that lead into it; a key in a table isn't it.
    expect(
      setDefaultNode('bind = "x"\n\n# Review.\n[review]\ndefault_node = "no"\n', "gpu-box"),
    ).toBe('bind = "x"\ndefault_node = "gpu-box"\n\n# Review.\n[review]\ndefault_node = "no"\n');
    expect(setDefaultNode("[review]\nmax = 1\n", "gpu-box")).toBe(
      'default_node = "gpu-box"\n\n[review]\nmax = 1\n',
    );
  });

  test("updateNodeSection changes only what this run writes, and keeps every other line", () => {
    const config =
      'bind = "127.0.0.1:7317"\n\n[nodes."gpu-box"]  # the GPU\nroles = [\n  "client",\n]\nruntime = "old"\nengine_url = "http://10.0.0.1:7317"\ncapabilities = ["cuda"]\n\n# Next.\n[nodes.self]\nroles = ["control", "worker"]\n';
    const update = updateNodeSection(config, { name: "gpu-box", runtime: "gpu-box" });
    expect(update?.before).toBe(
      '[nodes."gpu-box"]  # the GPU\nroles = [\n  "client",\n]\nruntime = "old"\nengine_url = "http://10.0.0.1:7317"\ncapabilities = ["cuda"]',
    );
    expect(update?.after).toBe(
      '[nodes."gpu-box"]  # the GPU\nroles = ["client", "worker"]\nruntime = "gpu-box"\ncapabilities = ["cuda"]',
    );
    expect(update?.config).toBe(config.replace(update?.before as string, update?.after as string));
    const parsed = parseGlobalConfig(update?.config as string);
    expect(parsed.ok && parsed.value.nodes?.["gpu-box"]).toEqual({
      roles: ["client", "worker"],
      runtime: "gpu-box",
      capabilities: ["cuda"],
    });
    // What it writes already: unchanged.
    const same = updateNodeSection(update?.config as string, {
      name: "gpu-box",
      runtime: "gpu-box",
    });
    expect(same?.config).toBe(update?.config);
    expect(updateNodeSection(config, { name: "build-vm", runtime: "build-vm" })).toBeUndefined();
  });

  test("sameSshTarget fills in the user and port 22, and compares the rest", () => {
    expect(sameSshTarget("gpu-box", "dev@gpu-box", "dev")).toBe(true);
    expect(sameSshTarget("dev@gpu-box:22", "gpu-box", "dev")).toBe(true);
    expect(sameSshTarget("gpu-box", "dev@127.0.0.1:20001", "dev")).toBe(false);
    expect(sameSshTarget("dev@127.0.0.1:20001", "dev@127.0.0.1:20002", "dev")).toBe(false);
    expect(sameSshTarget("gpu-box", "other@gpu-box", "dev")).toBe(false);
    // herdr-core's own spelling of a target with a port.
    expect(sameSshTarget("ssh://dev@127.0.0.1:20001", "dev@127.0.0.1:20001", "dev")).toBe(true);
    expect(sameSshTarget("ssh://dev@127.0.0.1:20001/", "dev@127.0.0.1:20001", "dev")).toBe(true);
    expect(sameSshTarget("ssh://dev@127.0.0.1:20001", "dev@127.0.0.1:20002", "dev")).toBe(false);
  });

  test("hasNodeSection finds [nodes.<name>] and its quoted form only", () => {
    expect(hasNodeSection('x = 1\n[nodes.gpu-box]\nroles = ["worker"]\n', "gpu-box")).toBe(true);
    expect(hasNodeSection('[nodes."gpu-box"] # here\n', "gpu-box")).toBe(true);
    expect(hasNodeSection("[nodes.gpu-box2]\n", "gpu-box")).toBe(false);
    expect(hasNodeSection("# [nodes.gpu-box]\n", "gpu-box")).toBe(false);
  });
});

describe("the PATH line", () => {
  test("goes at the top of ~/.bashrc, above its early return, once", () => {
    const bashrc = "case $- in *i*) ;; *) return;; esac\nalias ll='ls -l'\n";
    const fixed = withPathLine(bashrc);
    expect(fixed).toBe(`${PATH_LINE}\n${bashrc}`);
    expect(withPathLine(fixed)).toBe(fixed);
    expect(withPathLine("")).toBe(`${PATH_LINE}\n`);
  });
});

describe("tunnelPort", () => {
  test("the same for a name every time, 20000 to 29999, and differs between names", () => {
    const names = ["gpu-box", "build-vm", "server", "laptop"];
    const ports = names.map((name) => tunnelPort(name));
    expect(names.map((name) => tunnelPort(name))).toEqual(ports);
    for (const port of ports) {
      expect(port).toBeGreaterThanOrEqual(20000);
      expect(port).toBeLessThan(30000);
    }
    expect(new Set(ports).size).toBe(ports.length);
  });
});

describe("tunnel ports in use", () => {
  test("other tunnel keys' and machines' loopback ports are used; the worker's own is kept", () => {
    const keys = [
      'restrict,port-forwarding,permitopen="127.0.0.1:7317",permitlisten="127.0.0.1:21000",command="/bin/false" ssh-ed25519 AAAA board-tunnel gpu-box',
      'restrict,port-forwarding,permitopen="127.0.0.1:7317",permitlisten="127.0.0.1:22000",command="/bin/false" ssh-ed25519 BBBB board-tunnel laptop',
      'restrict,port-forwarding,permitopen="127.0.0.1:7317",permitlisten="127.0.0.1:1",command="/bin/false" ssh-ed25519 CCCC board-tunnel client',
      "ssh-ed25519 DDDD someone@somewhere",
    ].join("\n");
    const machines = [
      { name: "build-vm", target: "dev@127.0.0.1:23000" },
      { name: "server", target: "dev@server" },
    ];
    const { used, own } = tunnelPorts("gpu-box", keys, machines);
    expect([...used].sort()).toEqual([22000, 23000]);
    expect(own).toBe(21000);
    expect(
      tunnelPorts("new-one", "", [{ name: "new-one", target: "me@127.0.0.1:24000" }]).own,
    ).toBe(24000);
    // A replacement left half-way (board nodes add) is the worker's own too.
    const halfway = tunnelPorts("gpu-box", "", [
      { name: replacementMachine("gpu-box"), target: "me@127.0.0.1:25000" },
    ]);
    expect(halfway).toEqual({ used: new Set(), own: 25000 });
  });

  test("a derived port another worker uses is skipped, wrapping at 29999", () => {
    const first = tunnelPort("gpu-box");
    expect(freeTunnelPort("gpu-box", new Set())).toBe(first);
    expect(freeTunnelPort("gpu-box", new Set([first]))).toBe(first === 29999 ? 20000 : first + 1);
  });
});

describe("engineForwardTarget", () => {
  test("the engine's listening address; 127.0.0.1 for every address; IPv6 refused", () => {
    expect(engineForwardTarget("127.0.0.1:7317")).toBe("127.0.0.1:7317");
    expect(engineForwardTarget("100.64.0.5:7400")).toBe("100.64.0.5:7400");
    expect(engineForwardTarget("0.0.0.0:7317")).toBe("127.0.0.1:7317");
    expect(engineForwardTarget("localhost:7317")).toBe("127.0.0.1:7317");
    expect(() => engineForwardTarget("[::1]:7317")).toThrow();
  });
});

/**
 * The restricted key against a real sshd, run as this user on a loopback
 * port: the tunnel's forwards work, a shell doesn't, nor does listening on
 * another port.
 */
const sshd = ["/usr/sbin/sshd", "/usr/local/sbin/sshd"].find((p) => Bun.file(p).size > 0);
const keygen = Bun.which("ssh-keygen");
const ssh = Bun.which("ssh");
describe.skipIf(!sshd || !keygen || !ssh)("restrictedKey with a real sshd", () => {
  let dir: string;
  let server: Bun.Subprocess | undefined;
  const port = 20000 + Math.floor(Math.random() * 9000);
  const free = port + 500;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "board-sshd-"));
    for (const name of ["host", "client"]) {
      Bun.spawnSync([keygen as string, "-q", "-t", "ed25519", "-N", "", "-f", join(dir, name)]);
    }
    const pub = await Bun.file(join(dir, "client.pub")).text();
    await writeFile(
      join(dir, "authorized_keys"),
      `${restrictedKey(pub, { open: [`127.0.0.1:${port}`], listen: [`127.0.0.1:${free}`], comment: "board-tunnel test" })}\n`,
    );
    await writeFile(
      join(dir, "sshd_config"),
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${join(dir, "host")}`,
        `AuthorizedKeysFile ${join(dir, "authorized_keys")}`,
        `PidFile ${join(dir, "pid")}`,
        "UsePAM no",
        "StrictModes no",
        "",
      ].join("\n"),
    );
    server = Bun.spawn([sshd as string, "-D", "-f", join(dir, "sshd_config")], {
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 50; i++) {
      const probe = Bun.spawnSync(["bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${port}`]);
      if (probe.exitCode === 0) break;
      await Bun.sleep(100);
    }
  });

  afterAll(async () => {
    server?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  const options = () => [
    "-i",
    join(dir, "client"),
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    `UserKnownHostsFile=${join(dir, "known_hosts")}`,
    "-o",
    "LogLevel=ERROR",
    "-o",
    "ExitOnForwardFailure=yes",
    "-p",
    String(port),
  ];

  test("no shell and no command", () => {
    const proc = Bun.spawnSync([ssh as string, ...options(), "127.0.0.1", "echo", "pwned"], {
      timeout: 15_000,
    });
    expect(proc.stdout.toString()).not.toContain("pwned");
    expect(proc.exitCode).not.toBe(0);
  });

  test("listening on another port than permitlisten's is refused", () => {
    const proc = Bun.spawnSync(
      [
        ssh as string,
        ...options(),
        "-N",
        "-R",
        `127.0.0.1:${free + 1}:127.0.0.1:${port}`,
        "127.0.0.1",
      ],
      { timeout: 15_000 },
    );
    expect(proc.exitCode).toBe(255);
    expect(proc.stderr.toString()).toContain("remote port forwarding failed");
  });

  test("the tunnel's own forwards work", async () => {
    const tunnel = Bun.spawn(
      [ssh as string, ...options(), "-N", "-R", `127.0.0.1:${free}:127.0.0.1:${port}`, "127.0.0.1"],
      { stdout: "ignore", stderr: "pipe" },
    );
    try {
      // Through the remote forward, the sshd answers again with its banner.
      let banner = "";
      for (let i = 0; i < 50 && !banner.startsWith("SSH-"); i++) {
        await Bun.sleep(100);
        const probe = Bun.spawnSync(
          ["bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${free}; head -c 4 <&3`],
          { timeout: 2_000 },
        );
        banner = probe.stdout.toString();
      }
      expect(banner).toBe("SSH-");
    } finally {
      tunnel.kill();
    }
  });
});

describe("safeComment", () => {
  test("drops the characters a restricted key's comment may not have", () => {
    expect(safeComment("board-tunnel gpu-box", "x")).toBe("board-tunnel gpu-box");
    expect(safeComment('laptop (büro) "#1"', "x")).toBe("laptop b ro 1");
    expect(safeComment("()", "board-tunnel client")).toBe("board-tunnel client");
    expect(() =>
      restrictedKey(`ssh-ed25519 ${"A".repeat(68)}`, {
        open: [],
        listen: [],
        comment: safeComment("ä", "ok"),
      }),
    ).not.toThrow();
  });
});
