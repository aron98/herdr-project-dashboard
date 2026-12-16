/**
 * `board doctor` (§4.3, §4.7, §7.9, §13.4) against a pretend engine and this
 * machine's pretend tunnel services: one line per finding, exit 1 when
 * something holds runs back; and against the engine's API with the fake
 * runtime, which checks every node now, the omac checks included.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
  /** The engine's check of the board's GitHub App; no such route when left out. */
  forges?: { level: string; message: string }[];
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
      "0 node(s) with problems, 0 warning(s).",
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
      "✗ gpu-box (worker): unreachable: herdr-core on the control node can't reach gpu-box: hc: command not found",
      expect.stringContaining("✗ laptop: board isn't on the PATH"),
      "✗ laptop: git on laptop has no identity (user.name and user.email)",
      "! laptop: the clock on laptop is 400 s behind the control node's",
      "! build-vm: claude doesn't trust /home/dev/.herdr-board/worktrees yet",
      "✓ build-vm (worker): ready for runs",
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
      "✓ gpu-box (worker): ready for runs",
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
