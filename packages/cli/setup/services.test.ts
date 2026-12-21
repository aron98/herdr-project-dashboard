/**
 * Tunnel services as the service manager sees them (§4.7): the scan in the
 * real `sh` with fake `launchctl` and `systemctl`, hand-made tunnels and
 * their ports, health, and a board tunnel that comes back by itself after
 * an outage, run with a fake `ssh` under the restart policy its own service
 * file gives.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceArgv, type Tunnel, tunnelArgv, tunnelServiceFile } from "./files.ts";
import {
  describeState,
  elapsedSeconds,
  handMadeTunnels,
  healthOf,
  logCommand,
  loginWorked,
  parseServiceScan,
  removeCommand,
  replaceHandMade,
  replaceServiceScript,
  restartCommand,
  scanServicesScript,
  sshTunnelOf,
} from "./services.ts";

let root: string;
let home: string;
let bin: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "board-services-"));
  home = join(root, "home");
  bin = join(root, "bin");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function script(path: string, text: string) {
  await writeFile(path, text);
  await chmod(path, 0o755);
}

function sh(input: string): string {
  const proc = Bun.spawnSync(["sh", "-s"], {
    cwd: home,
    stdin: new TextEncoder().encode(input),
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(proc.exitCode).toBe(0);
  return proc.stdout.toString();
}

const TUNNEL: Tunnel = {
  id: "engine",
  host: "homelab",
  key: "/home/dev/.ssh/board-tunnel-engine",
  local: [{ listen: "127.0.0.1:7317", to: "127.0.0.1:7317" }],
  remote: [{ listen: "127.0.0.1:22001", to: "127.0.0.1:22" }],
};

/** A hand-made launchd agent, as the deployment had one. */
const HAND_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.example.tunnel</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/autossh</string>
    <string>-M</string><string>0</string>
    <string>-N</string>
    <string>-o</string><string>ServerAliveInterval=30</string>
    <string>-L</string><string>127.0.0.1:7317:127.0.0.1:7317</string>
    <string>-R</string><string>127.0.0.1:2222:127.0.0.1:22</string>
    <string>homelab</string>
  </array>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`;

describe("loginWorked", () => {
  test("the key's /bin/false (1) or a looser line (0) worked; ssh's 255 or a kill for taking too long didn't", () => {
    expect(loginWorked({ code: 1 })).toBe(true);
    expect(loginWorked({ code: 0 })).toBe(true);
    expect(loginWorked({ code: 255 })).toBe(false);
    expect(loginWorked({ code: 143 })).toBe(false);
  });
});

describe("sshTunnelOf", () => {
  test("reads ssh or autossh and the ports its forwards listen on, however they're spelled", () => {
    expect(sshTunnelOf(HAND_PLIST)).toEqual({ program: "autossh", local: [7317], remote: [2222] });
    expect(
      sshTunnelOf(
        "[Service]\nExecStart=-/usr/bin/ssh -N -L7317:localhost:7317 -R 2222:localhost:22 -i /k homelab\n",
      ),
    ).toEqual({ program: "ssh", local: [7317], remote: [2222] });
    expect(
      sshTunnelOf(
        `[Service]\nExecStart=/bin/sh -c "exec autossh -M 0 -N -L [::1]:7317:127.0.0.1:7317 homelab"\n`,
      ),
    ).toEqual({ program: "autossh", local: [7317], remote: [] });
    // Flags run together, and forwards given as options.
    expect(
      sshTunnelOf("[Service]\nExecStart=/usr/bin/autossh -M 0 -fNL 7317:127.0.0.1:7317 homelab\n"),
    ).toEqual({ program: "autossh", local: [7317], remote: [] });
    expect(
      sshTunnelOf(
        "[Service]\nExecStart=/usr/bin/ssh -N -o LocalForward=7317 127.0.0.1:7317 -oRemoteForward=127.0.0.1:2222 localhost:22 -o ServerAliveInterval=30 homelab\n",
      ),
    ).toEqual({ program: "ssh", local: [7317], remote: [2222] });
    expect(
      sshTunnelOf(
        `[Service]\nExecStart=/usr/bin/ssh -N -o "LocalForward 7317 127.0.0.1:7317" -p 2200 -l me homelab\n`,
      ),
    ).toEqual({ program: "ssh", local: [7317], remote: [] });
    // A flag's value that looks like a forward isn't one.
    expect(
      sshTunnelOf("[Service]\nExecStart=/usr/bin/ssh -N -i -L -L 7317:127.0.0.1:7317 homelab\n"),
    ).toEqual({ program: "ssh", local: [7317], remote: [] });
    // ssh's -M (master mode) takes no value; autossh's -M takes a port.
    expect(
      sshTunnelOf("[Service]\nExecStart=/usr/bin/ssh -N -M -L 7317:127.0.0.1:7317 homelab\n"),
    ).toEqual({ program: "ssh", local: [7317], remote: [] });
    expect(
      sshTunnelOf(
        "[Service]\nExecStart=/usr/bin/autossh -M 20000 -N -L 7317:127.0.0.1:7317 homelab\n",
      ),
    ).toEqual({ program: "autossh", local: [7317], remote: [] });
    // Forwards only in ~/.ssh/config, under the Host the unit names, aren't seen (§4.7).
    expect(
      sshTunnelOf("[Service]\nExecStart=/usr/bin/autossh -M 0 -N homelab-tunnel\n"),
    ).toBeUndefined();
    // Without forwards, or not ssh at all: not a tunnel.
    expect(sshTunnelOf("[Service]\nExecStart=/usr/bin/ssh homelab rsync\n")).toBeUndefined();
    expect(sshTunnelOf("[Service]\nExecStart=/usr/bin/rsync -L a b\n")).toBeUndefined();
  });

  test("a systemd unit whose ExecStart= goes on over several lines (a typical autossh unit)", () => {
    const unit = `[Unit]
Description=AutoSSH tunnel to homelab
After=network-online.target

[Service]
Environment="AUTOSSH_GATETIME=0"
ExecStart=/usr/bin/autossh -M 0 -N \\
    -o "ServerAliveInterval 30" \\
    -o "ServerAliveCountMax 3" \\
    -o ExitOnForwardFailure=yes \\
    -i %h/.ssh/id_homelab \\
    -L 7317:127.0.0.1:7317 \\
    -R 2222:127.0.0.1:22 \\
    homelab
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
    expect(sshTunnelOf(unit)).toEqual({ program: "autossh", local: [7317], remote: [2222] });
    // The same with CRLF line ends, a comment between continued lines,
    // the first line ending right after ExecStart=, and spaces round "=".
    expect(
      sshTunnelOf(
        "[Service]\r\nExecStart = \\\r\n  /usr/bin/ssh -N \\\r\n# the engine\r\n  -L 7317:127.0.0.1:7317 homelab\r\n",
      ),
    ).toEqual({ program: "ssh", local: [7317], remote: [] });
    // A doubled backslash at the end doesn't continue the line.
    expect(
      sshTunnelOf("[Service]\nExecStart=/usr/bin/ssh -N homelab x\\\\\n-L 7317:127.0.0.1:7317\n"),
    ).toBeUndefined();
  });

  test("systemd's variables, quoting and specifiers, as people write them", () => {
    // `${PORT}` inside a word, `$FORWARDS` as words of their own.
    expect(
      sshTunnelOf(`[Service]
Environment=PORT=7317 "FORWARDS=-R 2222:127.0.0.1:22 -D 1080"
ExecStart=/usr/bin/autossh -M 20000 -N -L \${PORT}:127.0.0.1:\${PORT} $FORWARDS -i %h/.ssh/k homelab
`),
    ).toEqual({ program: "autossh", local: [7317, 1080], remote: [2222] });
    // Single quotes round sh -c, with quotes inside it.
    expect(
      sshTunnelOf(
        `[Service]\nExecStart=/bin/bash -c 'exec autossh -M 0 -N -o "LocalForward 7317 127.0.0.1:7317" homelab'\n`,
      ),
    ).toEqual({ program: "autossh", local: [7317], remote: [] });
    // An empty ExecStart= resets it; ExecStartPre= isn't the command.
    expect(
      sshTunnelOf(
        "[Service]\nExecStartPre=/usr/bin/ssh -L 1:a:1 x\nExecStart=/usr/bin/true\nExecStart=\nExecStart=/usr/bin/ssh -N -L 7317:127.0.0.1:7317 homelab\n",
      ),
    ).toEqual({ program: "ssh", local: [7317], remote: [] });
    // Forwards to a Unix socket listen on a port; ones from a socket don't.
    expect(
      sshTunnelOf(
        "[Service]\nExecStart=/usr/bin/ssh -N -L 7317:/run/board.sock -L /tmp/s:127.0.0.1:22 homelab\n",
      ),
    ).toEqual({ program: "ssh", local: [7317], remote: [] });
  });

  test("a launchd agent's ProgramArguments in its ordinary layouts", () => {
    const plist = (body: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;
    // One string per line, as plutil writes it, with a comment.
    expect(
      sshTunnelOf(
        plist(`\t<key>Label</key>
\t<string>dev.example.tunnel</string>
\t<key>ProgramArguments</key>
\t<!-- the engine -->
\t<array>
\t\t<string>/usr/local/bin/autossh</string>
\t\t<string>-M</string>
\t\t<string>0</string>
\t\t<string>-o</string>
\t\t<string/>
\t\t<string>-NL</string>
\t\t<string>127.0.0.1:7317:127.0.0.1:7317</string>
\t\t<string>homelab</string>
\t</array>`),
      ),
    ).toEqual({ program: "autossh", local: [7317], remote: [] });
    // `Program` names what runs; ProgramArguments' first is only its name.
    expect(
      sshTunnelOf(
        plist(
          "<key>Program</key><string>/opt/homebrew/bin/autossh</string><key>ProgramArguments</key><array><string>tunnel</string><string>-M</string><string>0</string><string>-R</string><string>2222:127.0.0.1:22</string><string>homelab</string></array>",
        ),
      ),
    ).toEqual({ program: "autossh", local: [], remote: [2222] });
    // Through a shell, with entities.
    expect(
      sshTunnelOf(
        plist(
          "<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>sleep 5 &amp;&amp; exec ssh -N -L 7317:127.0.0.1:7317 homelab</string></array>",
        ),
      ),
    ).toEqual({ program: "ssh", local: [7317], remote: [] });
    // Program alone has no forwards.
    expect(sshTunnelOf(plist("<key>Program</key><string>/usr/bin/ssh</string>"))).toBeUndefined();
  });

  test("a board tunnel's own file reads back too", () => {
    for (const os of ["Linux", "Darwin"]) {
      expect(sshTunnelOf(tunnelServiceFile(TUNNEL, os, "/usr/bin/ssh", "/home/dev", "t"))).toEqual({
        program: "ssh",
        local: [7317],
        remote: [22001],
      });
    }
  });
});

describe("the scan", () => {
  test("Linux: board units by name, other units that run ssh, with systemd's state", async () => {
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    await writeFile(
      join(units, "board-tunnel-engine.service"),
      tunnelServiceFile(TUNNEL, "Linux", "/usr/bin/ssh", home, "t"),
    );
    await writeFile(
      join(units, "homelab-tunnel.service"),
      "[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 7317:127.0.0.1:7317 homelab\n",
    );
    await writeFile(join(units, "unrelated.service"), "[Service]\nExecStart=/usr/bin/true\n");
    await script(
      join(bin, "systemctl"),
      `#!/bin/sh
case "$3" in
  board-tunnel-engine) printf 'LoadState=loaded\\nActiveState=activating\\nSubState=auto-restart\\nNRestarts=7\\nExecMainStatus=255\\n' ;;
  *) printf 'LoadState=loaded\\nActiveState=active\\nSubState=running\\nNRestarts=0\\nExecMainStatus=0\\n' ;;
esac
`,
    );
    const files = parseServiceScan(sh(scanServicesScript("Linux")));
    expect(files.map((f) => [f.path, f.name, healthOf(f, "Linux")])).toEqual([
      [".config/systemd/user/board-tunnel-engine.service", "board-tunnel-engine", "failing"],
      [".config/systemd/user/homelab-tunnel.service", "homelab-tunnel", "up"],
    ]);
    expect(files[1]?.text).toContain("ExecStart=/usr/bin/autossh");
    const handMade = handMadeTunnels(files, TUNNEL);
    expect(handMade.map((h) => [h.file.name, h.clashes])).toEqual([
      ["homelab-tunnel", ["-L 7317"]],
    ]);
    expect(restartCommand(files[0] as never, "Linux")).toBe(
      "systemctl --user restart board-tunnel-engine",
    );
  });

  test("Linux: a unit whose ExecStart= goes on over lines, and units in ~/.local/share; templates skipped", async () => {
    const config = join(home, ".config", "systemd", "user");
    const share = join(home, ".local", "share", "systemd", "user");
    await mkdir(config, { recursive: true });
    await mkdir(share, { recursive: true });
    await writeFile(
      join(config, "continued.service"),
      "[Service]\nExecStart=\\\n  /usr/bin/autossh -M 0 -N \\\n  -L 7317:127.0.0.1:7317 homelab\n",
    );
    await writeFile(
      join(share, "shared.service"),
      "[Service]\nExecStart=/usr/bin/ssh -N -R 22001:127.0.0.1:22 homelab\n",
    );
    // The one in ~/.config wins over one of the same name in ~/.local/share.
    await writeFile(join(share, "continued.service"), "[Service]\nExecStart=/usr/bin/ssh x\n");
    await writeFile(join(config, "tunnel@.service"), "[Service]\nExecStart=/usr/bin/ssh -L %i x\n");
    await script(
      join(bin, "systemctl"),
      "#!/bin/sh\nprintf 'LoadState=loaded\\nActiveState=active\\n'\n",
    );
    const files = parseServiceScan(sh(scanServicesScript("Linux")));
    expect(files.map((f) => f.path)).toEqual([
      ".config/systemd/user/continued.service",
      ".local/share/systemd/user/shared.service",
    ]);
    expect(handMadeTunnels(files, TUNNEL).map((h) => [h.file.name, h.clashes])).toEqual([
      ["continued", ["-L 7317"]],
      ["shared", ["-R 22001"]],
    ]);
    expect(removeCommand(files[1] as never, "Linux")).toContain(
      `mv -f "$HOME"/'.local/share/systemd/user/shared.service'`,
    );
  });

  test("macOS: launchd agents by their label, with launchctl's state; one it doesn't know isn't loaded", async () => {
    const agents = join(home, "Library", "LaunchAgents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, "tunnel.plist"), HAND_PLIST);
    await writeFile(
      join(agents, "dev.herdr.board-tunnel.engine.plist"),
      tunnelServiceFile(TUNNEL, "Darwin", "/usr/bin/ssh", home, "t"),
    );
    await script(
      join(bin, "launchctl"),
      `#!/bin/sh
case "$2" in
  */dev.example.tunnel) printf 'gui/501/dev.example.tunnel = {\\n\\tstate = running\\n\\truns = 34\\n\\tlast exit code = 255\\n\\tendpoints = {\\n\\t\\tstate = active\\n\\t}\\n}\\n' ;;
  *) exit 113 ;;
esac
`,
    );
    const files = parseServiceScan(sh(scanServicesScript("Darwin")));
    expect(files.map((f) => [f.path, f.name, healthOf(f, "Darwin")])).toEqual([
      [
        "Library/LaunchAgents/dev.herdr.board-tunnel.engine.plist",
        "dev.herdr.board-tunnel.engine",
        "not loaded",
      ],
      ["Library/LaunchAgents/tunnel.plist", "dev.example.tunnel", "up"],
    ]);
    expect(files[1]?.status.get("runs")).toBe("34");
    const [handMade] = handMadeTunnels(files, TUNNEL);
    expect(handMade?.clashes).toEqual(["-L 7317"]);
    expect(restartCommand(files[1] as never, "Darwin")).toBe(
      "launchctl kickstart -k gui/$(id -u)/dev.example.tunnel",
    );
  });

  test("a running tunnel that started less than a minute ago isn't known to be up yet (ps's elapsed time)", async () => {
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    for (const id of ["young", "old", "dead"]) {
      await writeFile(
        join(units, `board-tunnel-${id}.service`),
        tunnelServiceFile({ ...TUNNEL, id }, "Linux", "/usr/bin/ssh", home, "t"),
      );
    }
    // A Type=simple unit is active/running while its ssh still connects.
    await script(
      join(bin, "systemctl"),
      `#!/bin/sh
case "$3" in
  board-tunnel-young) printf 'LoadState=loaded\\nActiveState=active\\nSubState=running\\nNRestarts=12\\nExecMainStatus=255\\nMainPID=4001\\n' ;;
  board-tunnel-old) printf 'LoadState=loaded\\nActiveState=active\\nSubState=running\\nNRestarts=12\\nExecMainStatus=255\\nMainPID=4002\\n' ;;
  *) printf 'LoadState=loaded\\nActiveState=activating\\nSubState=auto-restart\\nNRestarts=3\\nExecMainStatus=255\\nMainPID=0\\n' ;;
esac
`,
    );
    await script(
      join(bin, "ps"),
      `#!/bin/sh
case "$4" in
  4001) echo '      00:14' ;;
  4002) echo ' 1-02:03:04' ;;
  *) echo "ps: no pid $4" >&2; exit 1 ;;
esac
`,
    );
    const files = parseServiceScan(sh(scanServicesScript("Linux")));
    expect(files.map((f) => [f.name, healthOf(f, "Linux"), f.status.get("age")])).toEqual([
      ["board-tunnel-dead", "failing", undefined],
      ["board-tunnel-old", "up", "1-02:03:04"],
      ["board-tunnel-young", "starting", "00:14"],
    ]);
  });

  test("macOS: the age comes from the agent's pid", async () => {
    const agents = join(home, "Library", "LaunchAgents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, "tunnel.plist"), HAND_PLIST);
    await script(
      join(bin, "launchctl"),
      `#!/bin/sh
printf 'gui/501/dev.example.tunnel = {\\n\\tstate = running\\n\\tpid = 812\\n\\truns = 9\\n\\tlast exit code = 255\\n}\\n'
`,
    );
    await script(join(bin, "ps"), `#!/bin/sh\n[ "$4" = 812 ] && echo '   00:31'\n`);
    const [file] = parseServiceScan(sh(scanServicesScript("Darwin")));
    expect(file?.status.get("age")).toBe("00:31");
    expect(healthOf(file as never, "Darwin")).toBe("starting");
  });

  test("macOS: an agent killed by a signal, with no exit code, is failing", async () => {
    const agents = join(home, "Library", "LaunchAgents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, "tunnel.plist"), HAND_PLIST);
    await script(
      join(bin, "launchctl"),
      `#!/bin/sh
printf 'gui/501/dev.example.tunnel = {\\n\\tstate = not running\\n\\truns = 12\\n\\tlast terminating signal = Killed: 9\\n}\\n'
`,
    );
    const [file] = parseServiceScan(sh(scanServicesScript("Darwin")));
    expect(healthOf(file as never, "Darwin")).toBe("failing");
    expect(describeState(file as never, "Darwin")).toBe(
      "not running, started 12 time(s), last terminating signal Killed: 9",
    );
  });

  test("ps's elapsed time in seconds", () => {
    expect(elapsedSeconds("00:14")).toBe(14);
    expect(elapsedSeconds("05:02")).toBe(302);
    expect(elapsedSeconds("01:00:00")).toBe(3600);
    expect(elapsedSeconds("2-00:00:01")).toBe(172801);
    expect(elapsedSeconds("soon")).toBeUndefined();
  });

  test("names and labels a shell would split are quoted in the commands", () => {
    const file = {
      path: "Library/LaunchAgents/my tunnel.plist",
      name: 'my "tunnel" $(x)',
      text: "",
      status: new Map([["state", "running"]]),
    };
    expect(restartCommand(file, "Darwin")).toBe(
      `launchctl kickstart -k gui/$(id -u)/'my "tunnel" $(x)'`,
    );
    expect(logCommand(file, "Darwin")).toBe(`launchctl print gui/$(id -u)/'my "tunnel" $(x)'`);
    expect(replaceServiceScript(file, "Darwin")).toStartWith(
      `launchctl bootout "gui/$(id -u)/"'my "tunnel" $(x)' >/dev/null`,
    );
    expect(restartCommand({ ...file, status: new Map() }, "Darwin")).toBe(
      "launchctl bootstrap gui/$(id -u) ~/'Library/LaunchAgents/my tunnel.plist'",
    );
    expect(restartCommand({ ...file, name: "my tunnel", status: new Map() }, "Linux")).toBe(
      "systemctl --user daemon-reload && systemctl --user restart 'my tunnel'",
    );
    expect(removeCommand({ ...file, name: "my tunnel" }, "Linux")).not.toContain("\n");
  });

  test("replacing a hand-made service stops it and moves its file aside", async () => {
    const units = join(home, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    await writeFile(
      join(units, "my tunnel.service"),
      "[Service]\nExecStart=/usr/bin/ssh -N -L 7317:a:1 h\n",
    );
    await script(join(bin, "systemctl"), `#!/bin/sh\necho "$*" >> "$HOME/.systemctl-log"\n`);
    const [file] = parseServiceScan(sh(scanServicesScript("Linux")));
    sh(replaceServiceScript(file as never, "Linux"));
    expect(await Bun.file(join(units, "my tunnel.service")).exists()).toBe(false);
    expect(
      await Bun.file(
        join(home, ".config", "herdr-board", "replaced", "my tunnel.service"),
      ).exists(),
    ).toBe(true);
    expect(await Bun.file(join(home, ".systemctl-log")).text()).toContain(
      "--user disable --now my tunnel.service",
    );
  });

  test("a scan that fails isn't taken as nothing in the way: it says so, nothing runs, and it is left to do", async () => {
    const said: string[] = [];
    const todo: string[] = [];
    const ran: string[] = [];
    const result = await replaceHandMade({
      host: {
        name: "gpu-box",
        local: false,
        run: async () => ({
          code: 255,
          stdout: "",
          stderr: "ssh: connect to host gpu-box: timed out\n",
        }),
        sh: async (script) => {
          ran.push(script);
          return "";
        },
      },
      os: "Linux",
      ours: TUNNEL,
      command: "board nodes add gpu-box",
      restart: "systemctl --user restart board-tunnel-node\n",
      asker: {
        say: (text) => said.push(text),
        confirm: async () => true,
        text: async () => undefined,
        attempt: async () => undefined,
        fail: (byHand) => {
          todo.push(byHand);
        },
        failed: 0,
        todo,
        yes: true,
      },
    });
    expect(result).toBe("unseen");
    expect(ran).toEqual([]);
    expect(said.join("\n")).toContain(
      "Couldn't look for tunnel services made by hand on gpu-box (ssh: connect to host gpu-box: timed out)",
    );
    expect(todo).toEqual([
      "on gpu-box: make the scan of tunnel services work (ssh: connect to host gpu-box: timed out), then run board nodes add gpu-box again",
    ]);
  });
});

/**
 * What the service manager does with a tunnel's file: start it again
 * `delay` s after it ends, every time (no limit, no back-off).
 */
function restartPolicy(text: string): { delay: number; unlimited: boolean } {
  if (text.includes("<plist")) {
    // launchd: KeepAlive true restarts it whatever its exit, ThrottleInterval apart.
    expect(text).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    const delay = Number(/<key>ThrottleInterval<\/key>\s*<integer>(\d+)/.exec(text)?.[1]);
    return { delay, unlimited: true };
  }
  expect(text).toContain("\nRestart=always\n");
  return {
    delay: Number(/\nRestartSec=(\d+)\n/.exec(text)?.[1]),
    unlimited: text.includes("\nStartLimitIntervalSec=0\n"),
  };
}

/** The option `name` of an ssh command line. */
function option(argv: string[], name: string): number {
  const at = argv.find((a) => a.startsWith(`${name}=`));
  return Number(at?.slice(name.length + 1));
}

describe("a board tunnel comes back by itself", () => {
  /**
   * The fake ssh: until `$OUTAGE_END` (simulated seconds, `$NOW` now) the
   * network or the proxy is down: it fails as AWS SSM's ProxyCommand does,
   * or (`$HANGS`) the proxy stalls: before the server's banner, which ssh's
   * ConnectTimeout ends, or after it (key exchange, login), which its
   * keep-alive timeout ends (ServerAliveInterval × ServerAliveCountMax;
   * both checked with the real ssh below). After it, it connects.
   */
  const FAKE_SSH = `#!/bin/sh
echo "$*" >> "$LOG"
if [ "$NOW" -lt "$OUTAGE_END" ]; then
  if [ -n "$HANGS" ]; then echo "hang $HANGS"; else echo "fail"; fi
  echo "Cannot perform start session: EOF" >&2
  exit 255
fi
echo up
`;

  /**
   * Runs the tunnel's command line under its restart policy after its ssh
   * ended at `ended` (simulated s), the network or proxy down until `end`;
   * when it is up, and after how many tries.
   */
  async function superviseUntilUp(
    os: string,
    outage: { ended: number; end: number; hangs?: "banner" | "login" },
  ): Promise<{ up: number; tries: number }> {
    await script(join(bin, "ssh"), FAKE_SSH);
    const file = tunnelServiceFile(
      { ...TUNNEL, proxy: "sh -c 'aws ssm start-session --target %h'" },
      os,
      join(bin, "ssh"),
      home,
      "t",
    );
    const policy = restartPolicy(file);
    expect(policy.unlimited).toBe(true);
    const argv = serviceArgv(file) as string[];
    const connectTimeout = option(argv, "ConnectTimeout");
    const aliveTimeout = option(argv, "ServerAliveInterval") * option(argv, "ServerAliveCountMax");
    let now = outage.ended + policy.delay;
    for (let tries = 1; tries < 1000; tries++) {
      const proc = Bun.spawnSync(argv, {
        env: {
          PATH: "/usr/bin:/bin",
          NOW: String(now),
          OUTAGE_END: String(outage.end),
          LOG: join(root, "ssh-log"),
          ...(outage.hangs ? { HANGS: outage.hangs } : {}),
        },
      });
      const said = proc.stdout.toString().trim();
      if (said === "up") return { up: now, tries };
      // A try that hangs ends at ssh's ConnectTimeout before the banner, at
      // its keep-alive timeout after it; then the manager waits.
      const hung =
        said === "hang banner" ? connectTimeout : said === "hang login" ? aliveTimeout : 0;
      now += hung + policy.delay;
    }
    throw new Error("never came back");
  }

  for (const os of ["Linux", "Darwin"]) {
    test(`${os}: a dead connection (sleep) ends within 45 s, and the service is up within a minute of the network`, async () => {
      const file = tunnelServiceFile(TUNNEL, os, "/usr/bin/ssh", home, "t");
      const argv = serviceArgv(file) as string[];
      const detect = option(argv, "ServerAliveInterval") * option(argv, "ServerAliveCountMax");
      expect(detect).toBeLessThanOrEqual(45);
      expect(argv).toContain("ExitOnForwardFailure=yes");
      expect(argv).toContain("BatchMode=yes");

      // Woken after a night's sleep: the old ssh ends at most `detect` s
      // later, the network is back at once.
      const woke = await superviseUntilUp(os, { ended: detect, end: detect });
      expect(woke.up).toBeLessThanOrEqual(60);
    });

    test(`${os}: a proxy that fails for 5 minutes, then works: up within a minute after, however long it was down`, async () => {
      for (const hangs of [undefined, "banner", "login"] as const) {
        const { up, tries } = await superviseUntilUp(os, {
          ended: 0,
          end: 300,
          ...(hangs ? { hangs } : {}),
        });
        expect(tries).toBeGreaterThan(1);
        // No back-off: the try after the outage comes a fixed interval later.
        expect(up - 300).toBeLessThanOrEqual(60);
        expect(up).toBeGreaterThanOrEqual(300);
      }
    });
  }
});

/**
 * The real ssh, with the tunnel's own command line (its timeouts scaled
 * down to seconds), behind a ProxyCommand that stalls: before the server's
 * banner ConnectTimeout ends the try, after it (during key exchange or the
 * login) the keep-alive timeout does, as OpenSSH times out reads from the
 * start of the connection by ServerAliveInterval × ServerAliveCountMax.
 * Without keep-alives a stall after the banner would hang for good.
 */
describe.skipIf(!Bun.which("ssh"))("ssh ends a try whose proxy stalls", () => {
  async function tryWith(stall: "banner" | "login", alive: string): Promise<number | null> {
    const proxy = join(bin, `stall-${stall}`);
    await script(
      proxy,
      `#!/bin/sh\n${stall === "login" ? "printf 'SSH-2.0-OpenSSH_9.6\\r\\n'\n" : ""}exec sleep 20 2>/dev/null\n`,
    );
    const argv = tunnelArgv({ ...TUNNEL, proxy }, Bun.which("ssh") as string).map((word) =>
      word.startsWith("ConnectTimeout=")
        ? "ConnectTimeout=2"
        : word.startsWith("ServerAliveInterval=")
          ? `ServerAliveInterval=${alive}`
          : word.startsWith("ServerAliveCountMax=")
            ? "ServerAliveCountMax=2"
            : word,
    );
    // Only the test's own files: no ~/.ssh/config, no known_hosts.
    argv.splice(1, 0, "-F", "/dev/null", "-o", "UserKnownHostsFile=/dev/null");
    const started = performance.now();
    const proc = Bun.spawnSync(argv, {
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 5_000,
    });
    const took = (performance.now() - started) / 1000;
    return proc.exitCode === 255 ? took : null;
  }

  test("before the banner: ConnectTimeout", async () => {
    // Without keep-alives, so it is ConnectTimeout alone that ends it.
    const took = await tryWith("banner", "0");
    expect(took).not.toBeNull();
    expect(took as number).toBeLessThan(4);
  });

  test("after the banner (key exchange, login): the keep-alives' timeout, and nothing without them", async () => {
    const took = await tryWith("login", "1");
    expect(took).not.toBeNull();
    expect(took as number).toBeLessThan(4);
    expect(await tryWith("login", "0")).toBeNull();
  }, 15_000);
});
