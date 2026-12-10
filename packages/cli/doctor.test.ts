/**
 * `board doctor` (§4.6) against a pretend engine and this machine's pretend
 * tunnel services: one line per finding, exit 1 when something holds runs back.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENGINE_VERSION, type NodeView } from "@herdr-board/engine";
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
    ssh: null,
    reachable: true,
    state: "connected",
    message: null,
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
}

async function doctor(engine: Engine, tunnels = "", args: string[] = []) {
  const out: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (engine.down) throw new Error("Unable to connect. Is the computer able to access the url?");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    const date = new Date(Date.now() + (engine.skew ?? 0) * 1000).toUTCString();
    if (url.endsWith("/v1/health")) {
      return new Response(engine.status ? "{}" : JSON.stringify(health(engine.version)), {
        status: engine.status ?? 200,
        headers: { date },
      });
    }
    if (url.endsWith("/v1/nodes")) {
      return Response.json({
        checked_at: "2026-12-10T08:00:00.000Z",
        running_agents_error: null,
        nodes: engine.nodes ?? [],
      });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const exec = async (
    argv: readonly string[],
    opts: { input?: string } = {},
  ): Promise<ExecResult> => {
    expect(argv).toEqual(["sh", "-s"]);
    expect(opts.input).toContain("board-tunnel-");
    return { code: 0, stdout: tunnels, stderr: "" };
  };
  const code = await main(["doctor", ...args], {
    home,
    configDir,
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(`err: ${t}`),
    fetch: fetcher,
    exec,
    platform: "linux",
  });
  return { code, out };
}

describe("board doctor", () => {
  test("everything ready: one ✓ line each, exit 0", async () => {
    const t = await doctor(
      { nodes: [node("self", { roles: ["control", "worker"], runtime: null }), node("gpu-box")] },
      "board-tunnel-engine=active\n",
    );
    expect(t.out).toEqual([
      "✓ tunnel board-tunnel-engine is up",
      `✓ the engine ${ENGINE_VERSION} answers at http://127.0.0.1:7317`,
      "✓ self (control, worker): ready for runs",
      "✓ gpu-box (worker): ready for runs",
    ]);
    expect(t.code).toBe(0);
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
      "board-tunnel-engine=failed\n",
    );
    expect(t.out).toEqual([
      "✗ tunnel board-tunnel-engine isn't running (failed); see why: journalctl --user -u board-tunnel-engine -n 20",
      "✓ the engine 0.0.1-old answers at http://127.0.0.1:7317",
      `! this board is version ${ENGINE_VERSION}, the engine 0.0.1-old; install the same version on both`,
      expect.stringMatching(
        /^! this machine's clock is (299|3\d\d) s behind the engine's; turn on time sync/,
      ),
      "✓ self (control): reachable",
      "✗ gpu-box (worker): herdr-core on the control node can't reach gpu-box: hc: command not found",
      expect.stringContaining("✗ laptop: board isn't on the PATH"),
      "✗ laptop: git on laptop has no identity (user.name and user.email)",
      "! laptop: the clock on laptop is 400 s behind the control node's",
      "! build-vm: on build-vm: claude doesn't trust /home/dev/.herdr-board/worktrees yet",
      "✓ build-vm (worker): ready for runs",
      "! server (worker): reachable, not checked for runs yet; run board doctor again in a minute",
    ]);
    expect(t.code).toBe(1);
  });

  test("an engine that doesn't answer: where it runs and what to look at", async () => {
    await writeFile(
      join(configDir, "client.toml"),
      '# Written by board engine install --on homelab (spec §4.5, §12.4).\nurl = "http://127.0.0.1:7317"\n',
    );
    const t = await doctor({ down: true }, "board-tunnel-engine=active\n");
    expect(t.out.at(-1)).toContain("✗ the engine doesn't answer at http://127.0.0.1:7317");
    expect(t.out.at(-1)).toContain("the engine runs on homelab: is this machine's tunnel to it up");
    expect(t.out.at(-1)).toContain("ssh homelab .local/bin/board-engine-start");
    expect(t.code).toBe(1);

    await rm(join(configDir, "client.toml"));
    const local = await doctor({ down: true });
    expect(local.out.at(-1)).toContain("start it with: board engine start");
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

  test("--json gives the checks", async () => {
    const t = await doctor(
      { nodes: [node("gpu-box", { ready: false, problems: ["no board"] })] },
      "",
      ["--json"],
    );
    expect(JSON.parse(t.out.at(-1) as string)).toEqual({
      checks: [
        { level: "ok", message: `the engine ${ENGINE_VERSION} answers at http://127.0.0.1:7317` },
        { level: "problem", message: "gpu-box: no board" },
      ],
    });
    expect(t.code).toBe(1);
  });
});
