/**
 * `board doctor` (§4.3, §4.7, §7.9, §13.4) against a pretend engine and this
 * machine's pretend tunnel services: one line per finding, exit 1 when
 * something holds runs back; and against the engine's API with the fake
 * runtime, which checks every node now, the omac checks included.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BOARD_CONTRACT, BOARD_MIN_CONTRACT } from "@herdr-board/core";
import {
  acquireEngineLock,
  DataFolder,
  ENGINE_VERSION,
  type EngineServer,
  NodesService,
  type NodeView,
  READINESS_CHECK,
  Store,
  startServer,
  Topology,
} from "@herdr-board/engine";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";

let home: string;
let configDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "board-doctor-"));
  configDir = join(home, ".config", "herdr-board");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "token"), "secret\n");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const health = (version = ENGINE_VERSION) => ({
  status: "ok",
  version,
  contract: BOARD_CONTRACT,
  min_contract: BOARD_MIN_CONTRACT,
  started_at: "2026-12-10T08:00:00.000Z",
  node_reachability: "known",
  nodes_checked_at: "2026-12-10T08:00:00.000Z",
  problems: { invalid_files: [], unreachable_nodes: [] },
});

function node(name: string, extra: Partial<NodeView> = {}): NodeView {
  return {
    node: name,
    roles: ["worker"],
    runtime: name,
    max_agents: null,
    running_agents: 0,
    chat_agents: 0,
    finished_agents: 0,
    ssh: null,
    reachable: true,
    state: "connected",
    message: null,
    check_pending: false,
    ready: true,
    problems: [],
    warnings: [],
    board_version: ENGINE_VERSION,
    ...extra,
  };
}

interface Engine {
  down?: boolean;
  status?: number;
  version?: string;
  /** Seconds the engine's clock is ahead of this machine's. */
  skew?: number;
  nodes?: NodeView[];
  /** Parts of the engine that didn't start. */
  stopped?: { part: string; message: string }[];
  /** The engine's check of the board's GitHub App; no such route when left out. */
  forges?: { level: string; message: string }[];
}

/** A service in the output of the tunnel scan, as systemd (or launchd) describes it. */
function service(
  name: string,
  status: string,
  text = `[Service]\nExecStart=/usr/bin/ssh -N -L 127.0.0.1:7317:127.0.0.1:7317 -- homelab\n`,
  path = `.config/systemd/user/${name}.service`,
): string {
  return `==> ${path}\t${name}\n${text}\n--> ${status}\n`;
}

const ACTIVE = "LoadState=loaded;ActiveState=active;SubState=running;NRestarts=0;ExecMainStatus=0;";

async function doctor(
  engine: Engine,
  tunnels = "",
  args: string[] = [],
  platform = "linux",
  scan: Partial<ExecResult> = {},
) {
  const out: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (engine.down) throw new Error("Unable to connect. Is the computer able to access the url?");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    const date = new Date(Date.now() + (engine.skew ?? 0) * 1000).toUTCString();
    if (url.endsWith("/v1/health")) {
      const body = health(engine.version);
      if (engine.stopped) Object.assign(body.problems, { stopped_parts: engine.stopped });
      return new Response(engine.status ? "{}" : JSON.stringify(body), {
        status: engine.status ?? 200,
        headers: { date },
      });
    }
    if (url.endsWith("/v1/nodes/check")) {
      expect(init?.method).toBe("POST");
      return Response.json({
        checked_at: "2026-12-10T08:00:00.000Z",
        running_agents_error: null,
        nodes: engine.nodes ?? [],
      });
    }
    if (url.endsWith("/v1/forges/check") && engine.forges) {
      expect(init?.method).toBe("POST");
      return Response.json({ checks: engine.forges });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const exec = async (
    argv: readonly string[],
    opts: { input?: string } = {},
  ): Promise<ExecResult> => {
    expect(argv).toEqual(["sh", "-s"]);
    expect(opts.input).toContain("board-tunnel");
    return { code: 0, stdout: tunnels, stderr: "", ...scan };
  };
  const code = await main(["doctor", ...args], {
    home,
    configDir,
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(`err: ${t}`),
    fetch: fetcher,
    exec,
    platform,
  });
  return { code, out };
}

describe("board doctor", () => {
  test("everything ready: one ✓ line each, exit 0", async () => {
    const t = await doctor(
      {
        nodes: [
          node("self", {
            roles: ["control", "worker"],
            runtime: null,
            max_agents: 3,
            running_agents: 3,
            chat_agents: 1,
            finished_agents: 4,
          }),
          node("gpu-box"),
        ],
      },
      service("board-tunnel-engine", ACTIVE),
    );
    expect(t.out).toEqual([
      "✓ tunnel board-tunnel-engine is up",
      `✓ the engine ${ENGINE_VERSION} answers at http://127.0.0.1:7317`,
      "✓ self (control, worker): ready for runs, 3 of 3 running, 1 chat, 4 finished and still open",
      "✓ gpu-box (worker): ready for runs, 0 running",
      "0 node(s) with problems, 0 warning(s).",
    ]);
    expect(t.code).toBe(0);
  });

  test("a part of the engine that didn't start is a problem", async () => {
    const t = await doctor({ stopped: [{ part: "scheduler", message: "disk full" }] });
    expect(t.out).toContain("✗ the engine's scheduler didn't start (it keeps trying): disk full");
    expect(t.code).toBe(1);
  });

  test("each readiness problem of the real setup is one line, saying what to fix", async () => {
    const t = await doctor(
      {
        skew: 300,
        version: "0.0.1-old",
        nodes: [
          node("self", { roles: ["control"], runtime: null, ready: null }),
          node("gpu-box", {
            reachable: false,
            state: "connecting",
            message: "herdr-core on the control node can't reach gpu-box: hc: command not found",
          }),
          node("laptop", {
            ready: false,
            problems: [
              "board isn't on the PATH herdr-core runs agents with on laptop, so its agents couldn't submit; run: board nodes setup --on <its ssh host> (spec §4.3)",
              "git on laptop has no identity (user.name and user.email)",
            ],
            warnings: ["the clock on laptop is 400 s behind the control node's"],
          }),
          node("build-vm", {
            warnings: ["on build-vm: claude doesn't trust /home/dev/.herdr-board/worktrees yet"],
          }),
          node("server", { ready: null }),
        ],
      },
      service(
        "board-tunnel-engine",
        "LoadState=loaded;ActiveState=inactive;SubState=dead;NRestarts=0;ExecMainStatus=0;",
      ),
    );
    expect(t.out).toEqual([
      "✗ tunnel board-tunnel-engine isn't running (inactive/dead); see why: journalctl --user -u board-tunnel-engine -n 20; start it: systemctl --user restart board-tunnel-engine",
      "✓ the engine 0.0.1-old answers at http://127.0.0.1:7317",
      `! this board is version ${ENGINE_VERSION}, the engine 0.0.1-old; install the same version on both`,
      expect.stringMatching(
        /^! this machine's clock is (299|3\d\d) s behind the engine's; turn on time sync/,
      ),
      "✓ self (control): reachable",
      "✗ gpu-box (worker): unreachable: herdr-core on the control node can't reach gpu-box: hc: command not found",
      expect.stringContaining("✗ laptop: board isn't on the PATH"),
      "✗ laptop: git on laptop has no identity (user.name and user.email)",
      "! laptop: the clock on laptop is 400 s behind the control node's",
      "! build-vm: claude doesn't trust /home/dev/.herdr-board/worktrees yet",
      "✓ build-vm (worker): ready for runs, 0 running",
      "! server (worker): reachable, not checked for runs yet; run board doctor again",
      "2 node(s) with problems, 2 warning(s).",
    ]);
    expect(t.code).toBe(1);
  });

  test("an engine that doesn't answer: where it runs and what to look at", async () => {
    await writeFile(
      join(configDir, "client.toml"),
      '# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "http://127.0.0.1:7317"\n',
    );
    const t = await doctor({ down: true }, service("board-tunnel-engine", ACTIVE));
    expect(t.out.at(-1)).toContain("✗ the engine doesn't answer at http://127.0.0.1:7317");
    expect(t.out.at(-1)).toContain("the engine runs on homelab: is this machine's tunnel to it up");
    expect(t.out.at(-1)).toContain("ssh homelab .local/bin/board-engine-start");
    expect(t.code).toBe(1);

    await rm(join(configDir, "client.toml"));
    const local = await doctor({ down: true });
    expect(local.out.at(-1)).toContain("start it with: board engine start");
  });

  test("a tunnel service that keeps failing: what it does, where to look and the restart command", async () => {
    const t = await doctor(
      {},
      service(
        "board-tunnel-engine",
        "LoadState=loaded;ActiveState=activating;SubState=auto-restart;NRestarts=42;ExecMainStatus=255;",
      ),
    );
    expect(t.out[0]).toBe(
      "✗ tunnel board-tunnel-engine keeps failing (activating/auto-restart, restarted 42 time(s), last exit status 255); see why: journalctl --user -u board-tunnel-engine -n 20; restart it: systemctl --user restart board-tunnel-engine",
    );
    expect(t.code).toBe(1);
  });

  test("on macOS: a launchd agent that keeps failing, one that isn't loaded, one that is up", async () => {
    const plist = (name: string) =>
      `<plist><dict><key>Label</key><string>${name}</string><key>ProgramArguments</key><array><string>/usr/bin/ssh</string><string>-N</string><string>-L</string><string>127.0.0.1:7317:127.0.0.1:7317</string><string>--</string><string>homelab</string></array></dict></plist>`;
    const agent = (name: string, status: string) =>
      service(name, status, plist(name), `Library/LaunchAgents/${name}.plist`);
    const t = await doctor(
      {},
      agent(
        "dev.herdr.board-tunnel.engine",
        "state = spawn scheduled;runs = 31;last exit code = 255;",
      ) +
        agent("dev.herdr.board-tunnel.other", "") +
        agent("dev.herdr.board-tunnel.up", "state = running;runs = 3;last exit code = 255;"),
      [],
      "darwin",
    );
    expect(t.out.slice(0, 3)).toEqual([
      "✗ tunnel dev.herdr.board-tunnel.engine keeps failing (spawn scheduled, started 31 time(s), last exit code 255); see why: launchctl print gui/$(id -u)/dev.herdr.board-tunnel.engine; restart it: launchctl kickstart -k gui/$(id -u)/dev.herdr.board-tunnel.engine",
      "✗ tunnel dev.herdr.board-tunnel.other isn't running (not loaded); see why: launchctl print gui/$(id -u)/dev.herdr.board-tunnel.other; start it: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.herdr.board-tunnel.other.plist",
      "✓ tunnel dev.herdr.board-tunnel.up is up",
    ]);
    expect(t.code).toBe(1);
  });

  test("a hand-made autossh unit whose ExecStart= goes on over several lines is found too", async () => {
    const unit = `[Unit]\nDescription=AutoSSH tunnel\n\n[Service]\nEnvironment="AUTOSSH_GATETIME=0"\nExecStart=/usr/bin/autossh -M 0 -N \\\n    -o "ServerAliveInterval 30" \\\n    -L 7317:127.0.0.1:7317 \\\n    homelab\nRestart=always\n`;
    const t = await doctor({}, service("homelab-tunnel", ACTIVE, unit));
    expect(t.out[0]).toStartWith(
      "! ~/.config/systemd/user/homelab-tunnel.service is a tunnel service the board didn't write (homelab-tunnel, autossh, active/running) on the board's ports (-L 7317)",
    );
  });

  test("a scan of the tunnel services that fails is a warning, not silence", async () => {
    const t = await doctor({}, "", [], "linux", { code: 2, stderr: "sh: 1: syntax error\n" });
    expect(t.out[0]).toBe("! couldn't look at the tunnel services here (sh: 1: syntax error)");
    expect(t.code).toBe(0);
  });

  test("a hand-made autossh tunnel the board's tunnel doesn't cover: a warning while it runs, a problem when it keeps failing", async () => {
    const unit = `[Service]\nExecStart=/usr/bin/autossh -M 0 -N -o ServerAliveInterval=30 -L 7317:127.0.0.1:7317 homelab\nRestart=always\n`;
    const up = await doctor({}, service("homelab-tunnel", ACTIVE, unit));
    expect(up.out[0]).toBe(
      "! ~/.config/systemd/user/homelab-tunnel.service is a tunnel service the board didn't write (homelab-tunnel, autossh, active/running) on the board's ports (-L 7317); autossh waits longer and longer between tries after a failure, so after sleep or a network outage it can stay down for long; if it is stuck, restart it: systemctl --user restart homelab-tunnel; board setup (or board nodes add for a worker) replaces it with a tunnel service that comes back by itself 10 s after it ends",
    );
    expect(up.code).toBe(0);
    // No board tunnel holds the port: it is how this machine reaches the
    // engine, so restarting it is the advice.
    const down = await doctor(
      {},
      service(
        "homelab-tunnel",
        "LoadState=loaded;ActiveState=failed;SubState=failed;NRestarts=5;ExecMainStatus=1;",
        unit,
      ),
    );
    expect(down.out[0]).toBe(
      "✗ ~/.config/systemd/user/homelab-tunnel.service is a tunnel service the board didn't write (homelab-tunnel, autossh, failed/failed, restarted 5 time(s), last exit status 1) on the board's ports (-L 7317), keeps failing; see why: journalctl --user -u homelab-tunnel -n 20; restart it: systemctl --user restart homelab-tunnel; board setup (or board nodes add for a worker) replaces it with a tunnel service that comes back by itself 10 s after it ends",
    );
    expect(down.code).toBe(1);
    // Stopped by hand: a warning, a leftover unless the engine doesn't answer.
    const stopped = await doctor(
      {},
      service("homelab-tunnel", "LoadState=loaded;ActiveState=inactive;SubState=dead;", unit),
    );
    expect(stopped.out[0]).toStartWith(
      "! ~/.config/systemd/user/homelab-tunnel.service is a tunnel service the board didn't write (homelab-tunnel, autossh, inactive/dead) on the board's ports (-L 7317), isn't running; if the engine doesn't answer below and this is how this machine reaches it, start it: systemctl --user restart homelab-tunnel, or let board setup (or board nodes add for a worker) replace it; otherwise it is a leftover file: remove it (this stops it and moves its file to ~/.config/herdr-board/replaced/): systemctl --user disable --now 'homelab-tunnel.service'",
    );
    expect(stopped.code).toBe(0);
    // A unit that runs ssh without forwards isn't a tunnel.
    const other = await doctor(
      {},
      service("sync", ACTIVE, "[Service]\nExecStart=/usr/bin/ssh homelab rsync\n"),
    );
    expect(other.out[0]).toStartWith("✓ the engine");
  });

  test("a hand-made tunnel on other ports is neither a warning nor a problem, running or not", async () => {
    const unit = `[Service]\nExecStart=/usr/bin/autossh -M 0 -N -L 5432:127.0.0.1:5432 -R 2222:127.0.0.1:22 server\n`;
    for (const status of [
      ACTIVE,
      "LoadState=loaded;ActiveState=failed;SubState=failed;NRestarts=5;ExecMainStatus=1;",
      "LoadState=loaded;ActiveState=inactive;SubState=dead;",
    ]) {
      const t = await doctor({}, service("db-tunnel", status, unit));
      expect(t.out.join("\n")).not.toContain("db-tunnel");
      expect(t.code).toBe(0);
    }
    const plist = `<plist><dict><key>Label</key><string>db-tunnel</string><key>ProgramArguments</key><array><string>/usr/bin/ssh</string><string>-N</string><string>-L</string><string>5432:127.0.0.1:5432</string><string>server</string></array></dict></plist>`;
    const mac = await doctor(
      {},
      service("db-tunnel", "", plist, "Library/LaunchAgents/db-tunnel.plist"),
      [],
      "darwin",
    );
    expect(mac.out.join("\n")).not.toContain("db-tunnel");
    expect(mac.code).toBe(0);
  });

  test("a hand-made tunnel that doesn't run on the board's tunnel's ports is a leftover file, never one to restart", async () => {
    const ours = `[Service]\nExecStart=/usr/bin/ssh -N -L 127.0.0.1:7400:127.0.0.1:7317 -R 127.0.0.1:2201:127.0.0.1:22 -- homelab\n`;
    const theirs = `[Service]\nExecStart=/usr/bin/autossh -M 0 -N -R 2201:127.0.0.1:22 homelab\nRestart=always\n`;
    // Stopped by hand, failing because the board's tunnel holds the port,
    // or not loaded at all: the state that's wanted, so no problem.
    const states: [string, string][] = [
      ["LoadState=loaded;ActiveState=inactive;SubState=dead;", "inactive/dead"],
      [
        "LoadState=loaded;ActiveState=activating;SubState=auto-restart;NRestarts=40;ExecMainStatus=255;",
        "activating/auto-restart, restarted 40 time(s), last exit status 255",
      ],
      ["LoadState=not-found;", "not loaded"],
    ];
    for (const [status, state] of states) {
      const t = await doctor(
        {},
        service("board-tunnel-worker", ACTIVE, ours) + service("worker-tunnel", status, theirs),
      );
      expect(t.out[0]).toBe("✓ tunnel board-tunnel-worker is up");
      expect(t.out[1]).toBe(
        `! ~/.config/systemd/user/worker-tunnel.service is a tunnel service the board didn't write (worker-tunnel, autossh, ${state}) on the board's ports (-R 2201): a leftover file, not needed, as the board's tunnel board-tunnel-worker forwards these ports now; don't start it again (it would take the port from the board's), remove it (this stops it and moves its file to ~/.config/herdr-board/replaced/): systemctl --user disable --now 'worker-tunnel.service' >/dev/null 2>&1 || true; mkdir -p "$HOME"/.config/herdr-board/replaced; mv -f "$HOME"/'.config/systemd/user/worker-tunnel.service' "$HOME"/.config/herdr-board/replaced/; systemctl --user daemon-reload`,
      );
      expect(t.out.join("\n")).not.toContain("restart worker-tunnel");
      expect(t.code).toBe(0);
    }
    // macOS: an agent that isn't loaded (unloaded by hand, file left).
    const plist = (label: string, args: string[]) =>
      `<plist><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join("")}</array></dict></plist>`;
    const mac = await doctor(
      {},
      service(
        "dev.herdr.board-tunnel.worker",
        "state = running;runs = 2;last exit code = 0;",
        plist("dev.herdr.board-tunnel.worker", [
          "/usr/bin/ssh",
          "-N",
          "-R",
          "127.0.0.1:2201:127.0.0.1:22",
          "--",
          "homelab",
        ]),
        "Library/LaunchAgents/dev.herdr.board-tunnel.worker.plist",
      ) +
        service(
          "worker-tunnel",
          "",
          plist("worker-tunnel", [
            "/opt/homebrew/bin/autossh",
            "-M",
            "0",
            "-N",
            "-R",
            "2201:localhost:22",
            "homelab",
          ]),
          "Library/LaunchAgents/worker-tunnel.plist",
        ),
      [],
      "darwin",
    );
    expect(mac.out[1]).toStartWith(
      "! ~/Library/LaunchAgents/worker-tunnel.plist is a tunnel service the board didn't write (worker-tunnel, autossh, not loaded) on the board's ports (-R 2201): a leftover file, not needed",
    );
    expect(mac.out[1]).toContain(`launchctl bootout "gui/$(id -u)/"'worker-tunnel'`);
    expect(mac.out.join("\n")).not.toContain("launchctl bootstrap");
    expect(mac.code).toBe(0);
  });

  test("a hand-made tunnel that runs beside the board's on its ports: a warning to remove it, not to restart it", async () => {
    const ours = `[Service]\nExecStart=/usr/bin/ssh -N -L 127.0.0.1:7400:127.0.0.1:7317 -R 127.0.0.1:2201:127.0.0.1:22 -- homelab\n`;
    const theirs = `[Service]\nExecStart=/usr/bin/autossh -M 0 -N -R 2201:127.0.0.1:22 homelab\n`;
    const t = await doctor(
      {},
      service(
        "board-tunnel-worker",
        "LoadState=loaded;ActiveState=activating;SubState=auto-restart;NRestarts=9;ExecMainStatus=255;",
        ours,
      ) + service("worker-tunnel", ACTIVE, theirs),
    );
    expect(t.out[1]).toStartWith(
      "! ~/.config/systemd/user/worker-tunnel.service is a tunnel service the board didn't write (worker-tunnel, autossh, active/running) on the board's ports (-R 2201), which the board's tunnel board-tunnel-worker forwards too: while both run, one of them can't listen; remove it (this stops it and moves its file to ~/.config/herdr-board/replaced/): systemctl --user disable --now 'worker-tunnel.service'",
    );
    expect(t.out[1]).toEndWith("; or let board setup (board nodes add for a worker) replace it");
    expect(t.out[1]).not.toContain("restart worker-tunnel");
  });

  test("a board tunnel that runs but started less than a minute ago isn't called up", async () => {
    const young = await doctor(
      {},
      service(
        "board-tunnel-engine",
        "LoadState=loaded;ActiveState=active;SubState=running;NRestarts=31;ExecMainStatus=255;MainPID=4001;age=00:12;",
      ),
    );
    expect(young.out[0]).toBe(
      "! tunnel board-tunnel-engine started 12 s ago (active/running, restarted 31 time(s), last exit status 255): it may still be connecting, or keep failing and be started again every 10 s; run board doctor again in a minute; see why: journalctl --user -u board-tunnel-engine -n 20",
    );
    expect(young.code).toBe(0);
    const settled = await doctor(
      {},
      service(
        "board-tunnel-engine",
        "LoadState=loaded;ActiveState=active;SubState=running;NRestarts=31;ExecMainStatus=255;MainPID=4001;age=03:12:40;",
      ),
    );
    expect(settled.out[0]).toBe("✓ tunnel board-tunnel-engine is up");
    const mac = await doctor(
      {},
      service(
        "dev.herdr.board-tunnel.engine",
        "state = running;pid = 812;runs = 40;last exit code = 255;age=00:05;",
        `<plist><dict><key>Label</key><string>dev.herdr.board-tunnel.engine</string><key>ProgramArguments</key><array><string>/usr/bin/ssh</string><string>-N</string><string>-L</string><string>127.0.0.1:7317:127.0.0.1:7317</string><string>--</string><string>homelab</string></array></dict></plist>`,
        "Library/LaunchAgents/dev.herdr.board-tunnel.engine.plist",
      ),
      [],
      "darwin",
    );
    expect(mac.out[0]).toStartWith(
      "! tunnel dev.herdr.board-tunnel.engine started 5 s ago (running, started 40 time(s), last exit code 255): it may still be connecting",
    );
  });

  test("a URL with localhost, a refused token, a missing token", async () => {
    await writeFile(join(configDir, "client.toml"), 'url = "http://localhost:7317"\n');
    const t = await doctor({ status: 401 });
    expect(t.out[0]).toContain("names localhost; an SSH tunnel's key allows only 127.0.0.1");
    expect(t.out[1]).toContain("refuses this machine's token");
    expect(t.code).toBe(1);
    await rm(join(configDir, "token"));
    const none = await doctor({});
    expect(none.out.at(-1)).toContain("can't read the token file");
  });

  test("--json gives the checks and the engine's answer about the nodes", async () => {
    const gpu = node("gpu-box", { ready: false, problems: ["no board"] });
    const t = await doctor({ nodes: [gpu] }, "", ["--json"]);
    expect(JSON.parse(t.out.at(-1) as string)).toEqual({
      checks: [
        { level: "ok", message: `the engine ${ENGINE_VERSION} answers at http://127.0.0.1:7317` },
        { level: "problem", message: "gpu-box: no board" },
      ],
      checked_at: "2026-12-10T08:00:00.000Z",
      running_agents_error: null,
      nodes: [gpu],
    });
    expect(t.code).toBe(1);
  });

  test("the board's GitHub App, as the engine checks it: a missing permission is a problem", async () => {
    const t = await doctor({
      nodes: [node("gpu-box")],
      forges: [
        { level: "ok", message: "the board's GitHub App board-app (ID 1): its private key reads" },
        {
          level: "problem",
          message:
            "example/dash (dash): the board's GitHub App lacks Pull requests (read and write)",
        },
        { level: "warning", message: "example/dash (dash): the App has no Actions (read)" },
      ],
    });
    expect(t.out.slice(1, -1)).toEqual([
      "✓ gpu-box (worker): ready for runs, 0 running",
      "✓ the board's GitHub App board-app (ID 1): its private key reads",
      "✗ example/dash (dash): the board's GitHub App lacks Pull requests (read and write)",
      "! example/dash (dash): the App has no Actions (read)",
    ]);
    // The last line counts the App's problem and warning too.
    expect(t.out.at(-1)).toBe(
      "0 node(s) with problems, 1 problem(s) with the GitHub App, 1 warning(s).",
    );
    expect(t.code).toBe(1);
  });

  test("a node not ready without a problem named is still one", async () => {
    const t = await doctor({ nodes: [node("gpu-box", { ready: false })] });
    expect(t.out).toContain("✗ gpu-box (worker): not ready for runs");
    expect(t.code).toBe(1);
  });
});

describe("board doctor against the engine", () => {
  const TOKEN = "test-token-0123456789";
  const topology = Topology.fromConfig({
    nodes: {
      self: { roles: ["control", "worker"] },
      "gpu-box": { roles: ["worker"] },
      "build-vm": { roles: ["worker"] },
    },
  });

  let dir: string;
  let store: Store;
  let server: EngineServer;
  let readinessChecks: number;

  beforeEach(async () => {
    dir = await tempDir();
    readinessChecks = 0;
    await mkdir(join(dir, "config"));
    await writeFile(join(dir, "client-token"), `${TOKEN}\n`, { mode: 0o600 });
    store = await Store.open({ dataDir: join(dir, "data"), watch: false });
    const runtime = new FakeRuntime({ topology })
      .machine("build-vm", "unreachable", "no route to host")
      .onExec((node, argv) => {
        if (argv[3] !== READINESS_CHECK) return {};
        readinessChecks++;
        if (node === "gpu-box") {
          return { stdout: "board_version=0.0.0\nomac_herdr_version=0.4.1\nboard_bridge=no\n" };
        }
        return { stdout: "board_version=0.0.0\n" };
      });
    const nodes = new NodesService(topology, runtime, { omac: (spec) => spec.name === "gpu-box" });
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", nodes, runtime });
    await writeFile(
      join(dir, "config", "client.toml"),
      `url = "${server.url.origin}"\ntoken_file = "~/client-token"\n`,
    );
  });

  afterEach(async () => {
    await server.stop();
    await store.close();
    await removeDir(dir);
  });

  async function board(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, {
      env: {},
      home: dir,
      configDir: join(dir, "config"),
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      // No tunnel services on this pretend machine.
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      platform: "linux",
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  test("checks every node now and lists what each lacks, the omac checks included", async () => {
    const result = await board(["doctor"]);
    expect(result.code).toBe(1);
    expect(readinessChecks).toBe(2);
    expect(result.out).toContain("self (control, worker): ready");
    expect(result.out).toContain("gpu-box (worker): ready");
    expect(result.out).toContain(
      "! gpu-box: omac runs can't start: omac-herdr on gpu-box is version 0.4.1; omac runs need 0.5.0 or newer",
    );
    expect(result.out).toContain(
      "! gpu-box: omac runs can't start: the board-bridge omac skill isn't installed on gpu-box",
    );
    expect(result.out).toContain("build-vm (worker): unreachable: machine build-vm is unreachable");
    expect(result.out).toContain("1 node(s) with problems");
  });

  test("--json prints the engine's answer", async () => {
    const result = await board(["--json", "doctor"]);
    const answer = JSON.parse(result.out) as { nodes: { node: string; warnings: string[] }[] };
    expect(answer.nodes.map((n) => n.node)).toEqual(["self", "gpu-box", "build-vm"]);
    expect(answer.nodes[1]?.warnings).toHaveLength(2);
  });

  test("--help prints the usage", async () => {
    const result = await board(["doctor", "--help"]);
    expect(result).toMatchObject({ code: 0 });
    expect(result.out).toContain("Usage: board doctor");
  });
});

describe("board doctor, the web board's outside address (web_url)", () => {
  const URL_HERE = "http://127.0.0.1:7317";
  const WEB = "https://homelab.tailnet.example";
  const answer = (status: number, engine?: string) => () =>
    new Response("{}", { status, headers: engine ? { "Board-Engine-Id": engine } : {} });

  /** Doctor's lines about `web_url`, and its exit code; `web` is what the address does. */
  async function check(
    web: () => Response,
    options: {
      webUrl?: string | null;
      pending?: boolean;
      remote?: boolean;
      bind?: string;
      bindNow?: string;
    } = {},
  ) {
    if (options.remote) {
      await writeFile(
        join(configDir, "client.toml"),
        `# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "${URL_HERE}"\n`,
      );
    }
    const webUrl = options.webUrl === undefined ? WEB : options.webUrl;
    const out: string[] = [];
    const outside: string[] = [];
    const code = await main(["doctor"], {
      home,
      configDir,
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(`err: ${t}`),
      platform: "linux",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!url.startsWith(URL_HERE)) {
          // Whatever answers there is never sent the token.
          expect(JSON.stringify([...new Headers(init?.headers)]) + init?.body).not.toContain(
            "secret",
          );
          expect(new Headers(init?.headers).get("origin")).toBe(WEB);
          outside.push(`${init?.method} ${url}`);
          return web();
        }
        if (url.endsWith("/v1/health")) return Response.json(health());
        if (url.endsWith("/v1/settings")) {
          return Response.json({
            settings: {
              ...(webUrl === null ? {} : { web_url: webUrl }),
              ...(options.bind === undefined ? {} : { bind: options.bind }),
            },
            restart_pending: [
              ...(options.pending ? [{ setting: "web_url", running: null, file: WEB }] : []),
              ...(options.bindNow
                ? [{ setting: "bind", running: options.bindNow, file: options.bind }]
                : []),
            ],
          });
        }
        if (url.endsWith("/v1/session")) return answer(400, "id-1")();
        if (url.endsWith("/v1/nodes/check")) {
          return Response.json({ checked_at: "", running_agents_error: null, nodes: [] });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });
    return { code, lines: out.filter((l) => l.includes("web")), outside };
  }

  test("answers and leads to this engine: ✓", async () => {
    const t = await check(answer(400, "id-1"));
    expect(t.lines).toEqual([`✓ the web board answers at ${WEB}`]);
    expect(t.outside).toEqual([`POST ${WEB}/v1/session`]);
    expect(t.code).toBe(0);
  });

  test("without web_url nothing is asked or said", async () => {
    expect(await check(answer(400), { webUrl: null })).toEqual({ code: 0, lines: [], outside: [] });
  });

  /** Holds the data folder's lock, as an engine on this machine does. */
  async function engineRunsHere<T>(run: () => Promise<T>): Promise<T> {
    const path = new DataFolder(join(home, "data")).lock;
    await writeFile(join(configDir, "config.toml"), `data_dir = "${join(home, "data")}"\n`);
    await mkdir(dirname(path), { recursive: true });
    const lock = acquireEngineLock(path);
    try {
      return await run();
    } finally {
      lock.release();
    }
  }

  test("doesn't answer: a problem on the engine's machine, a warning on one that may be off the tailnet", async () => {
    const down = () => {
      throw new Error("Unable to connect");
    };
    const here = await engineRunsHere(() => check(down));
    expect(here.lines).toEqual([
      `✗ the web board's address ${WEB} (web_url) doesn't answer (Unable to connect); see tailscale serve status on this machine, and set it up again: board setup --engine here --tailscale-serve`,
    ]);
    expect(here.code).toBe(1);
    const there = await check(down, { remote: true });
    expect(there.lines[0]).toStartWith("! ");
    expect(there.lines[0]).toContain("is this machine on the tailnet?");
    expect(there.lines[0]).toContain("board setup --engine homelab --tailscale-serve");
    expect(there.code).toBe(0);
    // Reached through a tunnel, with a client.toml that doesn't say where it runs.
    await rm(join(configDir, "client.toml"));
    const unnamed = await check(down);
    expect(unnamed.lines[0]).toStartWith("! ");
    expect(unnamed.lines[0]).toContain("board setup --engine <its SSH host> --tailscale-serve");
  });

  test("reaches no engine because of its bind: says which bind to have, as setup does", async () => {
    const localhost = await check(answer(502), { bind: "localhost:7400", remote: true });
    expect(localhost.lines).toEqual([
      `✗ the web board's address ${WEB} (web_url) answers, but reaches no engine (502); the engine's bind is localhost:7400, and tailscale serve reaches it on 127.0.0.1 only: set bind = "127.0.0.1:7400" in config.toml on homelab, restart the engine, then: board setup --engine homelab --tailscale-serve`,
    ]);
    const changed = await check(answer(502), {
      bind: "127.0.0.1:7400",
      bindNow: "localhost:7400",
      remote: true,
    });
    expect(changed.lines[0]).toContain(
      'the engine still runs without bind = "127.0.0.1:7400": restart it',
    );
    // Where localhost is 127.0.0.1, it works.
    expect((await check(answer(400, "id-1"), { bind: "localhost:7400" })).code).toBe(0);
  });

  test.each([
    [answer(502), {}, "answers, but reaches no engine (502)"],
    [answer(200), {}, "leads to something that isn't this engine (it answered 200)"],
    [answer(400, "id-2"), {}, "leads to another engine"],
    [answer(403, "id-1"), { pending: true }, "the engine doesn't use web_url"],
    [answer(403, "id-1"), {}, "signing in there is refused: the proxy"],
  ])("leads elsewhere, or isn't in use: a problem (%#)", async (web, options, message) => {
    const t = await check(web, options);
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toStartWith("✗ ");
    expect(t.lines[0]).toContain(message);
    expect(t.code).toBe(1);
  });
});
