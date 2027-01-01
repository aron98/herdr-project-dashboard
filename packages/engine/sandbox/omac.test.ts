/**
 * The `omac` sandbox (§7.9): the run's command, the node check, and omac
 * runs end to end with a temporary data folder and the fake runtime: started
 * through omac-herdr with the profile's model and effort, given a one-time
 * bridge code instead of the run token, and refused with a clear message
 * when the node lacks omac-herdr 0.5.0 or board-bridge.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type GlobalConfig, parseGlobalConfig } from "@herdr-board/core";
import { type ExecHandler, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { BRIDGE_BODY_LIMIT, bridgeExchange } from "../api/bridge.ts";
import { json } from "../api/errors.ts";
import { WriteGate } from "../api/gate.ts";
import { Router } from "../api/router.ts";
import { createHandler } from "../api/server.ts";
import { Dispatcher } from "../dispatch/dispatcher.ts";
import { plainGit } from "../dispatch/git.ts";
import { BRIDGE_CODE_TTL_MS } from "../dispatch/start.ts";
import { checkReadiness, NodesService, READINESS_CHECK } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { BRIDGE_CODE_REFUSED, BridgeCodeRefusedError, Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import {
  compareVersions,
  OMAC_CHECK,
  OMAC_SCRIPT,
  omacFacts,
  parseFacts,
  requireOmac,
  runCommand,
} from "./omac.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const URL = "http://127.0.0.1:7317";

describe("runCommand (§7.9, §12.1)", () => {
  test("without a sandbox: argv, Claude Code's flags, then the task", () => {
    expect(
      runCommand(
        { argv: ["claude"], task: "argv", sandbox: "none", model: "opus", effort: "high" },
        "Do it",
        "/w",
      ),
    ).toEqual(["claude", "--model", "opus", "--effort", "high", "Do it"]);
    expect(
      runCommand({ argv: ["claude", "-c"], task: "send", sandbox: "none" }, "Do it", "/w"),
    ).toEqual(["claude", "-c"]);
  });

  test("an omac run starts omac-herdr with the harness, the worktree, model and effort", () => {
    expect(
      runCommand(
        {
          argv: ["claude"],
          task: "send",
          sandbox: "omac",
          model: "claude-opus-5-5",
          effort: "max",
        },
        "Do it",
        "/wt/DASH-1",
        "board-r_1",
      ),
    ).toEqual([
      "omac-herdr",
      "start",
      "claude-code",
      "--workdir",
      "/wt/DASH-1",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "max",
      "--sandbox-profile",
      "board-r_1",
    ]);
    expect(
      runCommand({ argv: ["opencode"], task: "send", sandbox: "omac" }, "Do it", "/w", "board-r_1"),
    ).toEqual([
      "omac-herdr",
      "start",
      "opencode",
      "--workdir",
      "/w",
      "--sandbox-profile",
      "board-r_1",
    ]);
  });

  test("an omac run without the profile of its sets is never started", () => {
    expect(() =>
      runCommand({ argv: ["claude"], task: "send", sandbox: "omac" }, "Do it", "/w"),
    ).toThrow("needs the sandbox profile of its permission sets");
  });

  test("refuses an omac profile whose argv isn't a harness", () => {
    expect(() => runCommand({ argv: ["pi"], task: "send", sandbox: "omac" }, "", "/w")).toThrow(
      "names the harness and nothing else",
    );
  });
});

describe("the omac check (§7.9)", () => {
  const facts = (lines: string) => omacFacts("gpu-box", parseFacts(lines));

  test("a board-bridge of a contract the engine doesn't serve: not ready for omac runs (§4.6)", () => {
    const engine = { version: "9.1.0", contract: 3, min_contract: 2 };
    const check = (bridge: string) =>
      omacFacts(
        "gpu-box",
        parseFacts(
          `omac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes\nboard_bridge_version=${bridge}\n`,
        ),
        engine,
      )?.problems;
    expect(check("0.13.0 contract 2")).toEqual([]);
    expect(check("0.13.0 contract 1")).toEqual([
      expect.stringContaining(
        "board-bridge 0.13.0 on gpu-box speaks contract 1, older than the engine 9.1.0 serves (contract 2–3)",
      ),
    ]);
    // A bridge from before the contract prints no version: contract 1.
    expect(check("")?.[0]).toContain("board-bridge on gpu-box speaks contract 1, older");
    expect(check("0.20.0 contract 4")?.[0]).toContain("newer than the engine");
    expect(check("0.20.0 contract 4")?.[0]).toContain("omac/board-bridge/install/install.sh");
    // This build's engine serves the bridge of this checkout, and one from before.
    expect(
      facts(
        "omac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes\nboard_bridge_version=",
      )?.problems,
    ).toEqual([]);
  });

  test("nothing missing with omac-herdr 0.5.0 and a registered board-bridge", () => {
    expect(
      facts(
        "omac_herdr_path=/h/.local/bin/omac-herdr\nomac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes\n",
      ),
    ).toEqual({
      problems: [],
      omacHerdrVersion: "0.5.0",
    });
    expect(
      facts(
        "omac_herdr_version=0.10.1\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes",
      )?.problems,
    ).toEqual([]);
    // A wrapper without a readable version, whose start takes --model and --effort.
    expect(
      facts(
        "omac_herdr_options=yes\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes",
      )?.problems,
    ).toEqual([]);
  });

  test("names what is missing, and how to fix it", () => {
    expect(facts("omac_herdr=missing\nboard_bridge=no")?.problems).toEqual([
      expect.stringContaining(
        "omac-herdr isn't on the PATH herdr-core runs agents with on gpu-box",
      ),
      expect.stringContaining("omac register board-bridge"),
    ]);
    expect(
      facts(
        "omac_herdr_version=0.4.1\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes",
      )?.problems,
    ).toEqual([
      expect.stringContaining(
        "omac-herdr on gpu-box is version 0.4.1; omac runs need 0.5.0 or newer",
      ),
    ]);
    expect(
      facts(
        "omac_herdr_options=no\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes",
      )?.problems,
    ).toEqual([expect.stringContaining("omac-herdr on gpu-box is too old")]);
    expect(facts("board_version=1.0.0")).toBeUndefined();
  });

  test("versions compare by number", () => {
    expect(compareVersions("0.10.0", "0.5.0")).toBeGreaterThan(0);
    expect(compareVersions("v0.5.0", "0.5.0")).toBe(0);
    expect(compareVersions("0.4.9", "0.5.0")).toBeLessThan(0);
  });

  test("a pre-release sorts before its release, so it fails the minimum", () => {
    expect(compareVersions("0.5.0-rc1", "0.5.0")).toBeLessThan(0);
    expect(compareVersions("0.5.0", "0.5.0-rc1")).toBeGreaterThan(0);
    expect(compareVersions("0.5.0-rc.2", "0.5.0-rc.10")).toBeLessThan(0);
    expect(compareVersions("0.5.0-alpha", "0.5.0-alpha.1")).toBeLessThan(0);
    expect(compareVersions("0.5.0-1", "0.5.0-alpha")).toBeLessThan(0);
    expect(compareVersions("0.5.1-rc1", "0.5.0")).toBeGreaterThan(0);
    expect(compareVersions("0.5.0+build.7", "0.5.0")).toBe(0);
    expect(
      facts(
        "omac_herdr_version=0.5.0-rc1\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes",
      )?.problems,
    ).toEqual([expect.stringContaining("is version 0.5.0-rc1; omac runs need 0.5.0 or newer")]);
  });

  test("requireOmac runs the check on the node and throws what is missing", async () => {
    const runtime = new FakeRuntime({ topology: Topology.fromConfig(gpuBox) }).onExec(
      omacAnswers(
        "omac_herdr_version=0.4.1\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=no\n",
      ),
    );
    await expect(requireOmac(runtime, "gpu-box")).rejects.toThrow(
      /the omac sandbox isn't ready on gpu-box: omac-herdr on gpu-box is version 0.4\.1.*board-bridge omac skill isn't installed/,
    );
    const call = runtime.callsOf("exec")[0];
    expect(call?.node).toBe("gpu-box");
    expect(call?.argv[3]).toBe(OMAC_CHECK);
  });

  test("a check that fails or prints nothing is a problem too", async () => {
    const topology = Topology.fromConfig(gpuBox);
    const failing = new FakeRuntime({ topology }).onExec(() => ({ code: 2, stderr: "sh: boom" }));
    await expect(requireOmac(failing, "gpu-box")).rejects.toThrow(
      "couldn't check node gpu-box for the omac sandbox: sh: boom",
    );
    const silent = new FakeRuntime({ topology }).onExec(() => ({ stdout: "" }));
    await expect(requireOmac(silent, "gpu-box")).rejects.toThrow("the check printed nothing");
  });

  test("the node check lists what omac runs lack as warnings; the node stays ready", async () => {
    const topology = Topology.fromConfig(gpuBox);
    const runtime = new FakeRuntime({ topology }).onExec((_node, argv) =>
      argv[3] === READINESS_CHECK && argv[2]?.includes("omac-herdr")
        ? { stdout: "board_version=1.0.0\nomac_herdr=missing\nboard_bridge=no\n" }
        : { stdout: "board_version=1.0.0\n" },
    );
    const spec = topology.node("gpu-box");
    const withOmac = await checkReadiness(runtime, spec, { omac: true });
    expect(withOmac.ready).toBe(true);
    expect(withOmac.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("omac runs can't start: omac-herdr isn't on the PATH"),
        expect.stringContaining(
          "omac runs can't start: the board-bridge omac skill isn't installed",
        ),
      ]),
    );
    const without = await checkReadiness(runtime, spec);
    expect(without.warnings.some((w) => w.includes("omac"))).toBe(false);
  });

  test("NodesService checks omac only on the nodes an omac profile can run on", async () => {
    const topology = Topology.fromConfig(gpuBox);
    const scripts: Record<string, string> = {};
    const runtime = new FakeRuntime({ topology }).onExec((node, argv) => {
      scripts[node] = argv[2] ?? "";
      return { stdout: "board_version=1.0.0\nomac_herdr=missing\nboard_bridge=yes\n" };
    });
    const nodes = new NodesService(topology, runtime, {
      now: () => NOW,
      omac: (spec) => spec.name === "gpu-box",
    });
    const result = await nodes.check();
    expect(scripts["gpu-box"]).toContain("omac-herdr");
    expect(scripts.self).not.toContain("omac-herdr");
    const box = result.nodes.find((n) => n.node === "gpu-box");
    expect(box?.ready).toBe(true);
    expect(box?.warnings.join("\n")).toContain("omac-herdr isn't on the PATH");
  });
});

describe("the omac check script (§7.9)", () => {
  let home: string;
  beforeEach(async () => {
    home = await tempDir();
    await mkdir(join(home, "bin"));
  });
  afterEach(async () => {
    await removeDir(home);
  });

  /** Puts a fake `omac-herdr` on the PATH and runs the check with `sh`. */
  async function check(omacHerdr: string, omac?: string): Promise<Map<string, string>> {
    const bin = join(home, "bin/omac-herdr");
    if (omac !== undefined) {
      await mkdir(join(home, ".local/bin"), { recursive: true });
      await writeFile(join(home, ".local/bin/omac"), `#!/bin/sh\n${omac}`, { mode: 0o755 });
    }
    await writeFile(bin, `#!/bin/sh\n${omacHerdr}`, { mode: 0o755 });
    const proc = Bun.spawn(["sh", "-c", OMAC_SCRIPT, OMAC_CHECK], {
      env: { PATH: `${join(home, "bin")}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: home },
      stdin: "pipe",
      stdout: "pipe",
    });
    // Input a harness would read: start must get none of it.
    proc.stdin.write("y\n");
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return parseFacts(out);
  }

  // Records how it was called and fails for anything but help.
  const recording = (help: string, code = 0) => `
printf '%s|' "$@" > "${"$"}{HOME}/called"
if IFS= read -r _; then printf 'read input' >> "${"$"}{HOME}/called"; fi
case "$*" in *--help*) printf '%s\\n' "${help}"; exit ${code} ;; esac
echo started > "${"$"}{HOME}/started"; exit 1
`;

  test("without a readable version, asks start for help, with --dry-run and no input", async () => {
    const facts = await check(
      recording("usage: omac-herdr start [--workdir W] [--model ID] [--effort LEVEL]"),
    );
    expect(facts.get("omac_herdr_options")).toBe("yes");
    expect(await Bun.file(join(home, "called")).text()).toBe("start|--dry-run|--help|");
    expect(await Bun.file(join(home, "started")).exists()).toBe(false);
  });

  test("an old start whose help lacks --model or --effort is too old", async () => {
    // omac-herdr 0.4.1: argparse help without the options.
    const facts = await check(
      recording("usage: omac-herdr launch start [--workdir W] [--profile P]"),
    );
    expect(facts.get("omac_herdr_options")).toBe("no");
    expect(omacFacts("gpu-box", facts)?.problems[0]).toContain("is too old");
  });

  test("a start --help that fails counts as too old, whatever it prints", async () => {
    const facts = await check(recording("--model --effort", 2));
    expect(facts.get("omac_herdr_options")).toBe("no");
  });

  test("the version comes from the top-level table, not a later one's", async () => {
    const root = join(home, "checkout");
    await mkdir(root);
    await writeFile(
      join(root, "herdr-plugin.toml"),
      'name = "omac-herdr"\n\n[dependencies.omac]\nversion = "9.9.9"\n',
    );
    const facts = await check(
      `ROOT="${root}"\n${recording("usage: start [--model ID] [--effort L]")}`,
    );
    expect(facts.get("omac_herdr_version")).toBeUndefined();
    expect(facts.get("omac_herdr_options")).toBe("yes");

    await writeFile(
      join(root, "herdr-plugin.toml"),
      'name = "omac-herdr"\nversion = "0.5.2"\n\n[tool]\nversion = "9.9.9"\n',
    );
    expect((await check(`ROOT="${root}"\n${recording("")}`)).get("omac_herdr_version")).toBe(
      "0.5.2",
    );
  });

  test("a readable version wins over the options; the help still says whether start takes a sandbox profile", async () => {
    const root = join(home, "checkout");
    await mkdir(root);
    await writeFile(join(root, "herdr-plugin.toml"), 'name = "omac-herdr"\nversion = "0.5.2"\n');
    const old = await check(`ROOT="${root}"\n${recording("[--model M]")}`);
    expect(old.get("omac_herdr_version")).toBe("0.5.2");
    expect(old.get("omac_herdr_sandbox_profile")).toBe("no");
    expect(
      omacFacts("gpu-box", new Map([...old, ["board_bridge", "yes"]]))?.problems,
    ).toContainEqual(expect.stringContaining("has no start --sandbox-profile"));
    expect(await Bun.file(join(home, "started")).exists()).toBe(false);
    const facts = await check(`ROOT="${root}"\n${recording("[--sandbox-profile NAME]")}`);
    expect(facts.get("omac_herdr_sandbox_profile")).toBe("yes");
  });

  test("omac needs start --profile too: an omac-herdr with the option passes it on", async () => {
    // As Go prints the options, on stderr; `--sandbox` names a launcher, not a sandbox profile.
    const omac = (options: string) =>
      `printf '%s ' "$@" > "$HOME/asked"\nprintf 'Usage: omac start [--profile <name>]\\n${options}' >&2\n`;
    const old = "  -sandbox string\\n    \\tName of a sandbox profile.\\n  -profiles string\\n";
    const herdr = recording("[--model M] [--effort E] [--sandbox-profile NAME]");
    const without = await check(herdr, omac(old));
    expect(without.get("omac_profile")).toBe("no");
    expect(await Bun.file(join(home, "asked")).text()).toBe("start --help ");
    expect(omacFacts("gpu-box", new Map([...without, ["board_bridge", "yes"]]))?.problems).toEqual([
      expect.stringContaining("omac on gpu-box has no start --profile"),
    ]);
    const facts = await check(herdr, omac(`${old}  -profile string\\n    \\tName.\\n`));
    expect(facts.get("omac_profile")).toBe("yes");
    expect(omacFacts("gpu-box", new Map([...facts, ["board_bridge", "yes"]]))?.problems).toEqual(
      [],
    );
    expect(
      omacFacts("gpu-box", parseFacts("omac=missing\nboard_bridge=yes"))?.problems,
    ).toContainEqual(expect.stringContaining("omac isn't on the PATH"));
  });
});

// ── Omac runs end to end ──────────────────────────────────────────────────────

const gpuBox: GlobalConfig = {
  nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
};

/** Answers the omac check with `facts`, and everything else as `rest`. */
function omacAnswers(facts: string, rest: ExecHandler = () => ({})): ExecHandler {
  return (node, argv, options) =>
    argv[3] === OMAC_CHECK ? { stdout: facts } : rest(node, argv, options);
}

/** What checkout asks of git on the node. */
const gitAnswers: ExecHandler = (_node, argv) => {
  const line = plainGit(argv).join(" ");
  if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
  if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
  if (line.includes("rev-parse --verify")) return { code: 1 };
  if (line.includes("rev-list --count")) return { stdout: "1\n" };
  return {};
};

const READY =
  "omac_herdr_path=/home/dev/.local/bin/omac-herdr\nomac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes\n";

describe("omac runs (§7.6, §7.9)", () => {
  let dir: string;
  let configDir: string;
  let store: Store;

  beforeEach(async () => {
    dir = await tempDir();
    configDir = await tempDir();
  });
  afterEach(async () => {
    await store?.close();
    await removeDir(dir);
    await removeDir(configDir);
  });

  async function open(global: GlobalConfig, status = "refined"): Promise<void> {
    await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
    await writeFile(
      join(dir, "projects/dash/project.toml"),
      'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n',
    );
    await writeFile(
      join(dir, "projects/dash/tickets/DASH-1.md"),
      `---\nkey: DASH-1\ntype: task\ntitle: Ticket DASH-1\nstatus: ${status}\ncreated: 2026-11-30T10:00:00Z\nupdated: 2026-11-30T10:00:00Z\n---\nDo it.\n`,
    );
    store = await Store.open({ dataDir: dir, global, watch: false });
  }

  function dispatcher(runtime: FakeRuntime, topology: Topology): Dispatcher {
    return new Dispatcher({
      store,
      runtime,
      nodes: new NodesService(topology, runtime, { now: () => NOW }),
      configDir,
      engineUrl: URL,
      now: () => NOW,
      onError: () => {},
      delivery: { timeoutMs: 500 },
    });
  }

  const omacImplementer: GlobalConfig = {
    agents: {
      implementer: { argv: ["claude"], sandbox: "omac", model: "claude-opus-5-5", effort: "high" },
    },
  };

  test("starts through omac-herdr with a bridge code instead of the run token, and types the task in", async () => {
    await open(omacImplementer);
    const topology = Topology.fromConfig({});
    const typed: string[] = [];
    const runtime = new FakeRuntime({ topology })
      .onExec(omacAnswers(READY, gitAnswers))
      .program("omac-herdr", {
        start: (agent) => void agent.status("idle"),
        send: (_agent, text) => void typed.push(text),
      });
    const d = dispatcher(runtime, topology);
    const [result] = await d.pass();
    expect(result?.started).toBe(true);
    const start = runtime.callsOf("start")[0];
    const worktree = store.runs()[0]?.worktree as string;
    expect(start?.argv).toEqual([
      "omac-herdr",
      "start",
      "claude-code",
      "--workdir",
      worktree,
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--sandbox-profile",
      `board-${result?.run.id}`,
    ]);
    expect(start?.options.cwd).toBe(worktree);
    expect(start?.options.labels).toMatchObject({
      "board.run": result?.run.id,
      "board.ticket": "DASH-1",
    });
    const env = start?.options.env ?? {};
    expect(env.BOARD_TOKEN).toBeUndefined();
    expect(env.BOARD_BRIDGE_CODE).toMatch(/^.{20,}$/);
    expect(env).toMatchObject({
      BOARD_URL: URL,
      BOARD_RUN: result?.run.id,
      BOARD_TICKET: "DASH-1",
    });
    // The omac check ran on the run's node before the terminal started.
    const ops = runtime.calls.map((c) =>
      c.op === "exec" && c.argv[3] === OMAC_CHECK ? "omac" : c.op,
    );
    expect(ops.indexOf("omac")).toBeLessThan(ops.indexOf("start"));
    await d.delivered();
    expect(typed).toHaveLength(1);
    expect(typed[0]).toContain("board submit DASH-1");

    // The code isn't a run token; spent once, it gives the run's token.
    const code = env.BOARD_BRIDGE_CODE as string;
    const id = result?.run.id as string;
    expect(store.runOfToken(code)).toBeUndefined();
    const exchange = bridgeExchange(store, () => NOW);
    const token = await exchange(id, code);
    expect(store.runOfToken(token)?.id).toBe(id);
    await expect(exchange(id, code)).rejects.toBeInstanceOf(BridgeCodeRefusedError);
    // The token outlives a restart of the engine; the spent code doesn't come back.
    await store.close();
    store = await Store.open({ dataDir: dir, global: omacImplementer, watch: false });
    expect(store.runOfToken(token)?.id).toBe(id);
    await expect(bridgeExchange(store, () => NOW)(id, code)).rejects.toThrow(BRIDGE_CODE_REFUSED);
  });

  test("the bridge code survives a restart, expires, and dies with its run", async () => {
    await open(omacImplementer);
    const topology = Topology.fromConfig({});
    const runtime = new FakeRuntime({ topology })
      .onExec(omacAnswers(READY, gitAnswers))
      .program("omac-herdr", { start: (agent) => void agent.status("idle") });
    const d = dispatcher(runtime, topology);
    const [result] = await d.pass();
    await d.delivered();
    const id = result?.run.id as string;
    const code = runtime.callsOf("start")[0]?.options.env?.BOARD_BRIDGE_CODE as string;

    await expect(bridgeExchange(store, () => NOW)(id, "wrong")).rejects.toThrow(
      BRIDGE_CODE_REFUSED,
    );
    await store.close();
    store = await Store.open({ dataDir: dir, global: omacImplementer, watch: false });
    const late = new Date(NOW.getTime() + BRIDGE_CODE_TTL_MS + 1000);
    await expect(bridgeExchange(store, () => late)(id, code)).rejects.toThrow(BRIDGE_CODE_REFUSED);
    // Expired is spent: not even in time afterwards.
    await expect(bridgeExchange(store, () => NOW)(id, code)).rejects.toThrow(BRIDGE_CODE_REFUSED);
  });

  /** What a review checkout asks of git besides an implementation checkout's. */
  const reviewGitAnswers: ExecHandler = (node, argv, options) => {
    const line = plainGit(argv).join(" ");
    const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
    if (commit !== undefined) {
      return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
    }
    if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
    return gitAnswers(node, argv, options);
  };

  const omacProfile = { argv: ["claude"], sandbox: "omac" as const };

  test.each([
    ["an implementation run", "implement"],
    ["a review run", "review"],
    ["a planning run", "plan"],
    ["a chat run", "chat"],
  ] as const)(
    "the code's 5 minutes start as the terminal of %s starts, not when the run is written",
    async (_, kind) => {
      const profile = {
        implement: "implementer",
        review: "reviewer",
        plan: "planner",
        chat: "chat",
      }[kind];
      const global: GlobalConfig = { agents: { [profile]: omacProfile } };
      await open(global, kind === "review" ? "agent_review" : "refined");
      if (kind === "review") {
        // The implementation run that submitted the ticket.
        await store.writeRun({
          id: "r_impl_DASH-1",
          kind: "implement",
          project: "dash",
          ticket: "DASH-1",
          profile: "implementer",
          node: "self",
          terminal: "self/t1",
          worktree: "/home/dev/wt/DASH-1",
          branch: "board/DASH-1",
          state: "submitted",
          submitted_at: "2026-12-01T11:00:00Z",
          started_at: "2026-12-01T10:00:00Z",
          ended_at: "2026-12-01T11:01:00Z",
        });
      }
      const topology = Topology.fromConfig({});
      let clock = NOW.getTime();
      // A slow first clone: 10 minutes pass during the checkout.
      const slowCheckout: ExecHandler = (node, argv, options) => {
        if (plainGit(argv).join(" ").includes("worktree add")) clock += 2 * BRIDGE_CODE_TTL_MS;
        return reviewGitAnswers(node, argv, options);
      };
      let startedAt = 0;
      const runtime = new FakeRuntime({ topology })
        .onExec(omacAnswers(READY, slowCheckout))
        .program("omac-herdr", {
          start: (agent) => {
            startedAt = clock;
            agent.status("idle");
          },
        });
      const d = new Dispatcher({
        store,
        runtime,
        nodes: new NodesService(topology, runtime, { now: () => new Date(clock) }),
        configDir,
        engineUrl: URL,
        now: () => new Date(clock),
        onError: () => {},
        delivery: { timeoutMs: 500 },
      });
      const project = store.project("dash");
      if (project === undefined) throw new Error("no project dash");
      const at = NOW.toISOString();
      const chat = {
        id: "c_0123456789ab",
        project: "dash",
        title: "Chat",
        created: at,
        updated: at,
      };
      const result =
        kind === "plan"
          ? await d.plan(project, "Plan it.")
          : kind === "chat"
            ? await d.chat(project, { create: chat, messages: [] })
            : (await d.pass())[0];
      await d.delivered();
      expect(result).toMatchObject({ started: true, run: { kind } });
      const id = result?.run.id as string;
      expect(Date.parse(store.run(id)?.started_at as string)).toBe(NOW.getTime());
      expect(startedAt).toBe(NOW.getTime() + 2 * BRIDGE_CODE_TTL_MS);
      const code = runtime.callsOf("start")[0]?.options.env?.BOARD_BRIDGE_CODE as string;
      expect(code).toMatch(/^.{20,}$/);
      // Almost 5 minutes after the terminal started, 14 after the run was written.
      const token = await bridgeExchange(
        store,
        () => new Date(startedAt + BRIDGE_CODE_TTL_MS - 1000),
      )(id, code);
      expect(store.runOfToken(token)?.id).toBe(id);
    },
  );

  test("a code is spendable for 5 minutes after its terminal starts, and no longer", async () => {
    await open(omacImplementer);
    const topology = Topology.fromConfig({});
    let clock = NOW.getTime();
    const slowCheckout: ExecHandler = (node, argv, options) => {
      if (plainGit(argv).join(" ").includes("worktree add")) clock += 2 * BRIDGE_CODE_TTL_MS;
      return gitAnswers(node, argv, options);
    };
    const runtime = new FakeRuntime({ topology })
      .onExec(omacAnswers(READY, slowCheckout))
      .program("omac-herdr", { start: (agent) => void agent.status("idle") });
    const d = new Dispatcher({
      store,
      runtime,
      nodes: new NodesService(topology, runtime, { now: () => new Date(clock) }),
      configDir,
      engineUrl: URL,
      now: () => new Date(clock),
      onError: () => {},
      delivery: { timeoutMs: 500 },
    });
    const [result] = await d.pass();
    await d.delivered();
    const id = result?.run.id as string;
    const code = runtime.callsOf("start")[0]?.options.env?.BOARD_BRIDGE_CODE as string;
    const late = new Date(clock + BRIDGE_CODE_TTL_MS + 1000);
    await expect(bridgeExchange(store, () => late)(id, code)).rejects.toThrow(BRIDGE_CODE_REFUSED);
  });

  test("a finished run's code is refused", async () => {
    await open(omacImplementer);
    const topology = Topology.fromConfig({});
    const runtime = new FakeRuntime({ topology })
      .onExec(omacAnswers(READY, gitAnswers))
      .program("omac-herdr", { start: (agent) => void agent.status("idle") });
    const d = dispatcher(runtime, topology);
    const [result] = await d.pass();
    await d.delivered();
    const id = result?.run.id as string;
    const code = runtime.callsOf("start")[0]?.options.env?.BOARD_BRIDGE_CODE as string;
    await store.updateRun(id, (r) => ({ ...r, state: "cancelled", ended_at: NOW.toISOString() }));
    await expect(bridgeExchange(store, () => NOW)(id, code)).rejects.toThrow(BRIDGE_CODE_REFUSED);
  });

  test("every refusal looks the same to the unauthenticated caller (§13.2)", async () => {
    await open(omacImplementer);
    const topology = Topology.fromConfig({});
    const runtime = new FakeRuntime({ topology })
      .onExec(omacAnswers(READY, gitAnswers))
      .program("omac-herdr", { start: (agent) => void agent.status("idle") });
    const d = dispatcher(runtime, topology);
    const [result] = await d.pass();
    await d.delivered();
    const id = result?.run.id as string;
    const code = runtime.callsOf("start")[0]?.options.env?.BOARD_BRIDGE_CODE as string;
    const gate = new WriteGate();
    const handle = createHandler(
      new Router(),
      "human-token-0123456789",
      () => {},
      () => undefined,
      undefined,
      bridgeExchange(store, () => NOW),
      undefined,
      gate,
    );
    const refusal = async (run: string, body: string) => {
      const response = await handle(
        new Request(`http://127.0.0.1/v1/runs/${run}/bridge`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: body }),
        }),
      );
      return { status: response.status, body: await response.text() };
    };
    const unknown = await refusal("r_000000000000", code);
    const wrong = await refusal(id, "not-the-code");
    expect(unknown.status).toBe(403);
    expect(wrong).toEqual(unknown);
    expect(unknown.body).not.toContain("r_000000000000");
    // Refused while the engine updates, and the code isn't spent (§4.6).
    expect(store.awaitsBridge(NOW)).toBe(true);
    gate.close();
    expect((await refusal(id, code)).status).toBe(503);
    gate.open();
    expect((await refusal(id, code)).status).toBe(200);
    expect(store.awaitsBridge(NOW)).toBe(false);
    // The sidecar's contract stays with the run: one that sends none speaks 1.
    expect(store.run(id)?.bridge_contract).toBe(1);
    expect(await refusal(id, code)).toEqual(unknown);
  });

  test.each([
    [
      "omac-herdr is missing",
      "omac_herdr=missing\nboard_bridge=yes\n",
      "omac-herdr isn't on the PATH",
    ],
    [
      "omac-herdr is older than 0.5.0",
      "omac_herdr_version=0.4.1\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes\n",
      "is version 0.4.1; omac runs need 0.5.0 or newer",
    ],
    [
      "board-bridge isn't installed",
      "omac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=no\n",
      "the board-bridge omac skill isn't installed on gpu-box",
    ],
  ])("a run is refused with a clear message when %s", async (_, facts, message) => {
    await open({ ...gpuBox, default_node: "gpu-box", ...omacImplementer });
    const topology = Topology.fromConfig(gpuBox);
    const runtime = new FakeRuntime({ topology }).onExec(omacAnswers(facts, gitAnswers));
    const [result] = await dispatcher(runtime, topology).pass();
    expect(result).toMatchObject({ started: false, run: { state: "failed", node: "gpu-box" } });
    expect(result?.run.error).toContain("the omac sandbox isn't ready on gpu-box");
    expect(result?.run.error).toContain(message);
    expect(runtime.callsOf("start")).toEqual([]);
    // Nothing was checked out for a run that can't start.
    expect(
      runtime.callsOf("exec").some((c) => plainGit(c.argv).join(" ").includes("worktree add")),
    ).toBe(false);
  });

  test("a sandbox = none run keeps its run token and passes Claude Code's flags", async () => {
    await open({
      agents: { implementer: { argv: ["claude"], model: "claude-sonnet-5-5", effort: "low" } },
    });
    const topology = Topology.fromConfig({});
    const runtime = new FakeRuntime({ topology }).onExec(gitAnswers);
    const [result] = await dispatcher(runtime, topology).pass();
    expect(result?.started).toBe(true);
    const start = runtime.callsOf("start")[0];
    expect(start?.argv.slice(0, 5)).toEqual([
      "claude",
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "low",
    ]);
    expect(start?.argv).toHaveLength(6);
    expect(start?.options.env?.BOARD_BRIDGE_CODE).toBeUndefined();
    expect(store.runOfToken(start?.options.env?.BOARD_TOKEN as string)?.id).toBe(result?.run.id);
    // No omac check for an unsandboxed run.
    expect(runtime.callsOf("exec").some((c) => c.argv[3] === OMAC_CHECK)).toBe(false);
  });
});

describe("invalid omac setups are rejected with a clear message (§7.9, §12.1)", () => {
  test.each([
    [
      "an omac profile that isn't a harness",
      '[agents.implementer]\nargv = ["pi"]\nsandbox = "omac"\n',
      'argv names the harness and nothing else: ["claude"] or ["opencode"]',
    ],
    [
      "an omac profile with task = argv",
      '[agents.reviewer]\nargv = ["claude"]\nsandbox = "omac"\ntask = "argv"\n',
      'omac profiles must use task = "send"',
    ],
    [
      "an OpenCode model without a provider",
      '[agents.reviewer]\nargv = ["opencode"]\nsandbox = "omac"\nmodel = "sonnet"\n',
      "OpenCode needs provider/model",
    ],
    [
      "an effort Claude Code doesn't take",
      '[agents.implementer]\nargv = ["claude"]\nsandbox = "omac"\neffort = "minimal"\n',
      "Claude Code takes the effort low, medium, high, xhigh, max",
    ],
  ])("%s", (_, toml, message) => {
    const parsed = parseGlobalConfig(toml);
    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed)).toContain(message.replaceAll('"', '\\"'));
  });
});

describe("POST /v1/runs/:id/bridge (§13.3)", () => {
  const HUMAN = "human-token-0123456789";
  const handler = (exchange: (id: string, code: string) => Promise<string>) =>
    createHandler(
      new Router().get("/v1/pulse", () => json({})),
      HUMAN,
      () => {},
      () => undefined,
      undefined,
      exchange,
    );
  const post = (handle: ReturnType<typeof handler>, path: string, body: unknown) =>
    handle(
      new Request(`http://127.0.0.1${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );

  test("answers the token for the code, without a bearer token", async () => {
    const handle = handler(async (id, code) => {
      if (id === "r_1" && code === "c0de") return "the-token";
      throw new BridgeCodeRefusedError();
    });
    const ok = await post(handle, "/v1/runs/r_1/bridge", { code: "c0de" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ token: "the-token" });
    const refused = await post(handle, "/v1/runs/r_1/bridge", { code: "nope" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: { code: "bridge_code_refused", message: BRIDGE_CODE_REFUSED },
    });
  });

  test("a body without a code is a 400; other methods need a token", async () => {
    const handle = handler(async () => "t");
    expect((await post(handle, "/v1/runs/r_1/bridge", { token: "x" })).status).toBe(400);
    expect((await post(handle, "/v1/runs/r_1/bridge", "not json")).status).toBe(400);
    const get = await handle(new Request("http://127.0.0.1/v1/runs/r_1/bridge"));
    expect(get.status).toBe(401);
  });

  test("a body over 1 KiB is a 413, and the exchange isn't tried", async () => {
    let tried = 0;
    const handle = handler(async () => {
      tried++;
      return "t";
    });
    expect(BRIDGE_BODY_LIMIT).toBe(1024);
    const big = { code: "c".repeat(BRIDGE_BODY_LIMIT) };
    const declared = await post(handle, "/v1/runs/r_1/bridge", big);
    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({ error: { code: "payload_too_large" } });
    // A streamed body, with no content-length, is cut off as it passes the limit.
    const chunk = new TextEncoder().encode(" ".repeat(512));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent++;
        if (sent > 100) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const streamed = await handle(
      new Request("http://127.0.0.1/v1/runs/r_1/bridge", { method: "POST", body: stream }),
    );
    expect(streamed.status).toBe(413);
    expect(sent).toBeLessThan(100);
    expect(tried).toBe(0);
    // Right at the limit still works.
    const padded = JSON.stringify({ code: "c0de" }).padEnd(BRIDGE_BODY_LIMIT, " ");
    expect((await post(handle, "/v1/runs/r_1/bridge", padded)).status).toBe(200);
  });
});
