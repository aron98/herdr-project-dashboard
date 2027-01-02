import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { ENGINE_VERSION } from "../api/health.ts";
import { FakeTransport, readyTransport } from "../runtime/fixtures.test-helpers.ts";
import { HcRuntime } from "../runtime/hc-runtime.ts";
import { RuntimeError } from "../runtime/types.ts";
import { canTakeRuns, checkReadiness, NodesService, READINESS_CHECK } from "./service.ts";
import { Topology } from "./topology.ts";

/** Machines as recorded in fixtures/calls.json: server connected, gpu-box unreachable, build-vm needs a login. */
const topology = Topology.fromConfig({
  nodes: {
    self: { roles: ["control", "worker"] },
    server: { roles: ["worker"], max_agents: 4 },
    "gpu-box": { roles: ["worker"] },
    "build-vm": { roles: ["worker"] },
    spare: { roles: ["worker"], runtime: "spare-box" },
    laptop: { roles: ["client"] },
  },
});
const NOW = new Date("2026-12-01T08:00:00.000Z");

function setup(transport = readyTransport()) {
  const runtime = new HcRuntime(topology, { transport });
  return { transport, service: new NodesService(topology, runtime, { now: () => NOW }) };
}

describe("check", () => {
  test("reports roles, reachability, running agents and SSH entries per node", async () => {
    const { service } = setup();
    const result = await service.check();
    expect(result.checked_at).toBe("2026-12-01T08:00:00.000Z");
    expect(result.running_agents_error).toBeNull();
    const byName = Object.fromEntries(result.nodes.map((n) => [n.node, n]));
    expect(byName.self).toEqual({
      node: "self",
      roles: ["control", "worker"],
      runtime: null,
      max_agents: null,
      reachable: true,
      state: "connected",
      message: null,
      // t1m has no run label, t8d has finished.
      running_agents: 0,
      ssh: null,
      ready: true,
      problems: [],
      warnings: [],
      board_version: ENGINE_VERSION,
      readiness_at: NOW.toISOString(),
      check_pending: false,
    });
    expect(byName.server).toEqual({
      node: "server",
      roles: ["worker"],
      runtime: "server",
      max_agents: 4,
      reachable: true,
      state: "connected",
      message: null,
      running_agents: 1,
      ssh: { host: "server", target: "dev@server", via: false },
      ready: true,
      problems: [],
      warnings: [],
      board_version: ENGINE_VERSION,
      readiness_at: NOW.toISOString(),
      check_pending: false,
    });
    expect(byName["gpu-box"]).toMatchObject({
      reachable: false,
      state: "unreachable",
      message:
        "machine gpu-box is unreachable: ssh: connect to host gpu-box port 22: No route to host",
      ssh: { host: "gpu-box", target: "ssh -J dev@homelab dev@gpu-box", via: true },
      // Not checked: it can't be reached.
      ready: null,
      problems: [],
    });
    expect(byName["build-vm"]).toMatchObject({ reachable: false, state: "needs_login" });
    expect(byName["build-vm"]?.message).toContain("hc machine login build-vm");
    expect(byName.spare).toMatchObject({ reachable: false, state: "unknown", ssh: null });
    expect(byName.spare?.message).toContain("hc machine add spare-box");
    // A client node has no machine on the control node, but is listed with its roles.
    expect(byName.laptop?.roles).toEqual(["client"]);
    expect(byName.laptop?.ready).toBeNull();
  });

  test("unreachable lists what the last check found; before it, nothing", async () => {
    const { service } = setup();
    expect(service.unreachable()).toEqual([]);
    expect(service.latest()).toBeUndefined();
    await service.check();
    expect(service.unreachable().map((n) => n.node)).toEqual([
      "gpu-box",
      "build-vm",
      "spare",
      "laptop",
    ]);
  });

  test("when the control node's herdr-core doesn't answer, no node is reachable", async () => {
    const transport = new FakeTransport().reply(
      "machine.list",
      new RuntimeError("hc_missing", "can't run hc: not found"),
    );
    const { service } = setup(transport);
    const result = await service.check();
    expect(result.nodes.every((n) => !n.reachable && n.running_agents === null)).toBe(true);
    expect(result.running_agents_error).toContain("isn't answering");
    expect(result.nodes[0]?.message).toBe(
      "herdr-core on the control node isn't answering: can't run hc: not found",
    );
  });

  // Regression (PR #100 review): a failed listing is "unknown", not "no agents".
  test("a failed listing leaves reachability intact; running agents are null, with why", async () => {
    const errors: unknown[] = [];
    const transport = new FakeTransport().reply("terminal.list", new Error("boom"));
    const runtime = new HcRuntime(topology, { transport });
    const service = new NodesService(topology, runtime, { onError: (e) => errors.push(e) });
    const result = await service.check();
    expect(result.nodes.find((n) => n.node === "server")).toMatchObject({
      reachable: true,
      running_agents: null,
    });
    expect(result.nodes.every((n) => n.running_agents === null)).toBe(true);
    expect(result.running_agents_error).toBe("couldn't list the terminals: boom");
    expect(errors).toHaveLength(1);
  });

  // Regression (PR #100 review): concurrent checks share one run of hc, and
  // an older result never replaces a newer one.
  test("concurrent checks are coalesced into one", async () => {
    const { transport, service } = setup();
    const results = await Promise.all([service.check(), service.check(), service.check()]);
    expect(transport.calls.filter((c) => c.method === "machine.list")).toHaveLength(1);
    expect(transport.calls.filter((c) => c.method === "terminal.list")).toHaveLength(1);
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
    // Once it has landed, the next check runs afresh.
    await service.check();
    expect(transport.calls.filter((c) => c.method === "machine.list")).toHaveLength(2);
  });

  test("a later check replaces the earlier result", async () => {
    let clock = 0;
    const gates: (() => void)[] = [];
    const transport = new FakeTransport();
    const call = transport.call.bind(transport);
    transport.call = async (method, params, options) => {
      if (method === "machine.list") await new Promise<void>((r) => gates.push(r));
      return call(method, params, options);
    };
    const runtime = new HcRuntime(topology, { transport });
    const service = new NodesService(topology, runtime, { now: () => new Date(++clock * 1000) });
    const first = service.check();
    await Bun.sleep(0);
    gates.shift()?.();
    const firstResult = await first;
    const second = service.check();
    await Bun.sleep(0);
    gates.shift()?.();
    const secondResult = await second;
    expect(secondResult.checked_at > firstResult.checked_at).toBe(true);
    expect(service.latest()).toBe(secondResult);
  });

  test("start checks at once and then periodically, until stop", async () => {
    const { transport, service } = setup();
    service.start(20);
    await Bun.sleep(70);
    service.stop();
    const checks = transport.calls.filter((c) => c.method === "machine.list").length;
    expect(checks).toBeGreaterThanOrEqual(2);
    await Bun.sleep(50);
    expect(transport.calls.filter((c) => c.method === "machine.list").length).toBe(checks);
  });
});

/**
 * Readiness (§4.3): the check runs in the real `sh`, as on a node, with a
 * home folder and PATH of the test's own: a pretend `board` and the real
 * `git`, reading the pretend home's git config.
 */
describe("readiness", () => {
  let root: string;
  let homes: Record<string, string>;

  /** A node's home, with `board` (printing `board`, or failing for `false`) and a git identity. */
  async function nodeHome(name: string, setup: { board?: string | false; git?: boolean }) {
    const home = join(root, name);
    await mkdir(join(home, "bin"), { recursive: true });
    if (setup.board !== undefined) {
      const body =
        setup.board === false ? "echo 'exec format error' >&2; exit 126" : `echo ${setup.board}`;
      await writeFile(join(home, "bin", "board"), `#!/bin/sh\n${body}\n`);
      await chmod(join(home, "bin", "board"), 0o755);
    }
    if (setup.git) {
      await writeFile(
        join(home, ".gitconfig"),
        "[user]\n\tname = Dev\n\temail = dev@example.com\n",
      );
    }
    return home;
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "board-readiness-"));
    homes = {
      self: await nodeHome("self", { board: ENGINE_VERSION, git: true }),
      server: await nodeHome("server", { git: true }),
      "gpu-box": await nodeHome("gpu-box", { board: ENGINE_VERSION }),
      "build-vm": await nodeHome("build-vm", { board: false, git: true }),
      spare: await nodeHome("spare", { board: "0.0.1-old", git: true }),
    };
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const workers = Topology.fromConfig({
    nodes: {
      self: { roles: ["control", "worker"] },
      server: { roles: ["worker"] },
      "gpu-box": { roles: ["worker"] },
      "build-vm": { roles: ["worker"] },
      spare: { roles: ["worker"] },
      named: {
        roles: ["worker"],
        runtime: "gpu-box",
        git_author: "Board Agent <agent@example.com>",
      },
    },
  });

  /** A fake runtime whose `exec` runs the command in `sh` on the node's pretend home. */
  function runtimeOnHomes(): FakeRuntime {
    const runtime = new FakeRuntime({ topology: workers });
    for (const name of ["server", "gpu-box", "build-vm", "spare"])
      runtime.machine(name, "connected");
    return runtime.onExec((node, argv) => {
      const home = homes[node === "named" ? "gpu-box" : node] as string;
      const proc = Bun.spawnSync(argv, {
        cwd: home,
        env: { HOME: home, PATH: `${home}/bin:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: "1" },
      });
      return {
        code: proc.exitCode,
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
      };
    });
  }

  test("a worker with board and a git identity is ready", async () => {
    const result = await checkReadiness(runtimeOnHomes(), workers.node("self"));
    expect(result).toEqual({
      ready: true,
      problems: [],
      warnings: [],
      board_version: ENGINE_VERSION,
      // The node's time zone, for usage-limit resets (§7.11).
      utc_offset: expect.stringMatching(/^[+-]\d{4}$/),
    });
  });

  test("a worker without board is not ready, and says how to fix it", async () => {
    const result = await checkReadiness(runtimeOnHomes(), workers.node("server"));
    expect(result.ready).toBe(false);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("board isn't on the PATH");
    expect(result.problems[0]).toContain("board nodes setup");
  });

  test("a board that doesn't run is not ready", async () => {
    const result = await checkReadiness(runtimeOnHomes(), workers.node("build-vm"));
    expect(result.ready).toBe(false);
    expect(result.problems[0]).toContain("doesn't run: exec format error");
  });

  test("a worker without a git identity is not ready, unless the config gives it one", async () => {
    const runtime = runtimeOnHomes();
    const bare = await checkReadiness(runtime, workers.node("gpu-box"));
    expect(bare.ready).toBe(false);
    expect(bare.problems[0]).toContain("git on gpu-box has no identity");
    expect(bare.problems[0]).toContain('git_author = "Name <email>"');
    // The same machine, as a node with git_author: the identity isn't looked for.
    const named = await checkReadiness(runtime, workers.node("named"));
    expect(named).toMatchObject({ ready: true, problems: [] });
    const calls = runtime.callsOf("exec");
    expect(calls.at(-1)?.argv.slice(3)).toEqual([READINESS_CHECK, "skip-git"]);
  });

  test("a board of another version is a warning, not a problem", async () => {
    const result = await checkReadiness(runtimeOnHomes(), workers.node("spare"));
    expect(result.ready).toBe(true);
    expect(result.board_version).toBe("0.0.1-old");
    expect(result.warnings[0]).toContain(`version 0.0.1-old, the engine ${ENGINE_VERSION}`);
  });

  test("a board of a contract the engine doesn't serve is a problem (§4.6)", async () => {
    const engine = { version: "9.1.0", contract: 3, min_contract: 2 };
    const answering = (line: string) =>
      runtimeOnHomes().onExec(() => ({ code: 0, stdout: `board_version=${line}\nclock=0\n` }));
    const old = await checkReadiness(answering("9.0.0 contract 1"), workers.node("server"), {
      contract: engine,
    });
    expect(old.ready).toBe(false);
    expect(old.board_version).toBe("9.0.0");
    expect(old.problems[0]).toContain("board on server is version 9.0.0 (contract 1), older");
    expect(old.problems[0]).toContain("board nodes setup --on <its ssh host>");
    // A board from before the contract prints only its version: contract 1.
    const bare = await checkReadiness(answering("0.12.0"), workers.node("server"), {
      contract: engine,
    });
    expect(bare.ready).toBe(false);
    const newer = await checkReadiness(answering("9.2.0 contract 4"), workers.node("self"), {
      contract: engine,
    });
    expect(newer.problems[0]).toContain("newer than the engine 9.1.0 serves (contract 2–3)");
    expect(newer.problems[0]).toContain("on the control machine");
    // Another version within the range stays a warning.
    const within = await checkReadiness(answering("9.0.5 contract 2"), workers.node("server"), {
      contract: engine,
    });
    expect(within).toMatchObject({ ready: true, board_version: "9.0.5" });
    expect(within.warnings[0]).toContain("version 9.0.5, the engine 9.1.0");
  });

  test("a check that fails is a problem: nobody could look", async () => {
    const runtime = runtimeOnHomes().onExec(() => ({ code: 127, stderr: "sh: not found" }));
    const result = await checkReadiness(runtime, workers.node("server"));
    expect(result).toMatchObject({ ready: false });
    expect(result.problems[0]).toBe("couldn't check node server: sh: not found");
  });

  test("a check whose output has neither board_version= nor problem= is not ready", async () => {
    for (const stdout of ["", "user.name=Dev\n", "board_versi"]) {
      const runtime = runtimeOnHomes().onExec(() => ({ code: 0, stdout }));
      const result = await checkReadiness(runtime, workers.node("server"));
      expect(result).toMatchObject({ ready: false, board_version: null });
      expect(result.problems[0]).toStartWith("couldn't check node server: the check printed");
    }
    // A problem line alone is an answer: the node lacks board.
    const missing = runtimeOnHomes().onExec(() => ({ code: 0, stdout: "problem=board_missing\n" }));
    const result = await checkReadiness(missing, workers.node("server"));
    expect(result.problems[0]).toContain("board isn't on the PATH");
  });

  test("the control node's fix is to install board there, not over ssh", async () => {
    const runtime = runtimeOnHomes().onExec(() => ({ code: 0, stdout: "problem=board_missing\n" }));
    const self = await checkReadiness(runtime, workers.node("self"));
    expect(self.problems[0]).toContain("install board on the control machine itself");
    expect(self.problems[0]).not.toContain("--on");
    const server = await checkReadiness(runtime, workers.node("server"));
    expect(server.problems[0]).toContain("board nodes setup --on <its ssh host>");
  });

  test("a clock more than a minute off the control node's is a warning (§4.7)", async () => {
    const at = (offsetS: number) =>
      runtimeOnHomes().onExec(() => ({
        code: 0,
        stdout: `board_version=${ENGINE_VERSION}\nclock=${NOW.getTime() / 1000 + offsetS}\n`,
      }));
    const behind = await checkReadiness(at(-300), workers.node("server"), { now: () => NOW });
    expect(behind.ready).toBe(true);
    expect(behind.warnings).toEqual([
      expect.stringContaining("the clock on server is 300 s behind the control node's"),
    ]);
    const ahead = await checkReadiness(at(90), workers.node("server"), { now: () => NOW });
    expect(ahead.warnings[0]).toContain("90 s ahead of");
    const close = await checkReadiness(at(20), workers.node("server"), { now: () => NOW });
    expect(close.warnings).toEqual([]);
  });

  test("it reads the node's time zone, and warns of an account env folder missing there (§7.11)", async () => {
    const runtime = runtimeOnHomes().onExec((_node, argv) => {
      const script = argv[2] ?? "";
      expect(script).toContain(`[ -e "$HOME"'/.claude-company' ] || echo missing_env=0`);
      expect(script).toContain(`[ -e '/srv/claude personal' ] || echo missing_env=1`);
      return {
        code: 0,
        stdout: `board_version=${ENGINE_VERSION}\nutc_offset=+0100\nmissing_env=1\n`,
      };
    });
    const result = await checkReadiness(runtime, workers.node("server"), {
      accountPaths: [
        { account: "company", name: "CLAUDE_CONFIG_DIR", value: "~/.claude-company" },
        { account: "personal", name: "CLAUDE_CONFIG_DIR", value: "/srv/claude personal" },
      ],
    });
    // A warning, not a problem: runs on other accounts still work there.
    expect(result).toMatchObject({ ready: true, utc_offset: "+0100" });
    expect(result.warnings).toEqual([
      expect.stringContaining(
        "the account personal's CLAUDE_CONFIG_DIR names /srv/claude personal, which doesn't exist on server",
      ),
    ]);
  });

  test("with an agent check, board nodes check runs there and its problems are warnings", async () => {
    const runtime = runtimeOnHomes();
    const agentCheck = {
      worktreeRoot: "~/.herdr-board/worktrees",
      agents: ["claude", "codex", "claude"],
    };
    await checkReadiness(runtime, workers.node("server"), { agentCheck });
    expect(runtime.callsOf("exec").at(-1)?.argv.slice(3)).toEqual([
      READINESS_CHECK,
      "git",
      "~/.herdr-board/worktrees",
      "claude,codex",
    ]);
    await checkReadiness(runtime, workers.node("named"), { agentCheck });
    expect(runtime.callsOf("exec").at(-1)?.argv.slice(3)).toEqual([
      READINESS_CHECK,
      "skip-git",
      "~/.herdr-board/worktrees",
      "claude,codex",
    ]);

    // The real script, with a board that answers the check.
    const home = join(root, "checked");
    await mkdir(join(home, "bin"), { recursive: true });
    await writeFile(
      join(home, "bin", "board"),
      `#!/bin/sh
if [ "$2" = nodes ] && [ "$3" = check ]; then
  echo "$5 $7" > "$HOME/asked"
  echo '{"findings":[{"check":"agent claude","ok":true,"message":"fine"},{"check":"trust claude","ok":false,"message":"claude does not trust it"}]}'
  exit 1
fi
echo ${ENGINE_VERSION}
`,
    );
    await chmod(join(home, "bin", "board"), 0o755);
    await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Dev\n\temail = dev@example.com\n");
    const real = runtimeOnHomes().onExec((_node, argv) => {
      const proc = Bun.spawnSync(argv, {
        cwd: home,
        env: { HOME: home, PATH: `${home}/bin:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: "1" },
      });
      return {
        code: proc.exitCode,
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
      };
    });
    const result = await checkReadiness(real, workers.node("server"), { agentCheck });
    expect(result).toMatchObject({ ready: true, problems: [] });
    expect(result.warnings).toEqual(["on server: claude does not trust it"]);
    expect((await Bun.file(join(home, "asked")).text()).trim()).toBe(
      "~/.herdr-board/worktrees claude,codex",
    );
  });

  test("an expired login is a warning with its fix, and is looked at again at every check", async () => {
    let state = "expired";
    const message = "claude's login has expired here; run claude once and log in (/login)";
    const runtime = runtimeOnHomes().onExec(() => ({
      stdout: `board_version=${ENGINE_VERSION}\nagent_check=${JSON.stringify({
        findings: [
          { check: "login /opt/bin/claude", ok: state === "valid", message, login: { state } },
          { check: "login other", ok: true, message: "m", login: { state: "invented" } },
        ],
      })}\n`,
    }));
    const service = new NodesService(workers, runtime, { now: () => NOW });
    const server = async () => (await service.check()).nodes.find((n) => n.node === "server");
    expect(await server()).toMatchObject({
      ready: true,
      problems: [],
      warnings: [`on server: ${message}`],
      logins: [{ agent: "claude", state: "expired" }],
      readiness_at: NOW.toISOString(),
    });
    state = "valid";
    expect(await server()).toMatchObject({ warnings: [], logins: [{ state: "valid" }] });
    // Ready with its agents signed in: not checked again for a while.
    state = "expired";
    expect(await server()).toMatchObject({ logins: [{ state: "valid" }] });
  });

  test("current serves the last check's readiness without checking again", async () => {
    const runtime = runtimeOnHomes();
    const service = new NodesService(workers, runtime, { now: () => NOW });
    const execs = () => runtime.callsOf("exec").length;
    // Before any check: reachability, but no readiness yet.
    const early = await service.current();
    expect(early.nodes.find((n) => n.node === "server")).toMatchObject({
      reachable: true,
      ready: null,
    });
    expect(execs()).toBe(0);
    expect(service.latest()).toBeUndefined();
    const checked = await service.check();
    const after = execs();
    // A worker whose check would hang doesn't hold it up.
    runtime.onExec(() => new Promise(() => {}));
    const served = await service.current();
    expect(execs()).toBe(after);
    expect(served.nodes.map((n) => [n.node, n.ready, n.message])).toEqual(
      checked.nodes.map((n) => [n.node, n.ready, n.message]),
    );
    expect(service.latest()).toBe(checked);
    // Reachability is asked afresh.
    runtime.machine("server", "unreachable");
    const away = await service.current();
    expect(away.nodes.find((n) => n.node === "server")).toMatchObject({ reachable: false });
  });

  test("the node check reports readiness; not-ready nodes count as problems in health", async () => {
    const service = new NodesService(workers, runtimeOnHomes(), { now: () => NOW });
    const result = await service.check();
    const byName = Object.fromEntries(result.nodes.map((n) => [n.node, n]));
    expect(byName.self).toMatchObject({ reachable: true, ready: true, message: null });
    expect(byName.server).toMatchObject({ reachable: true, ready: false });
    expect(byName.server?.message).toStartWith("not ready: board isn't on the PATH");
    expect(canTakeRuns(byName.self as never)).toBe(true);
    expect(canTakeRuns(byName.server as never)).toBe(false);
    expect(service.unreachable().map((n) => n.node)).toEqual(["server", "gpu-box", "build-vm"]);
  });

  test("a ready node is trusted for a while; one not ready is checked every time", async () => {
    let clock = NOW.getTime();
    const runtime = runtimeOnHomes();
    const service = new NodesService(workers, runtime, {
      now: () => new Date(clock),
      readyTtlMs: 60_000,
    });
    const checksOf = (node: string) =>
      runtime.callsOf("exec").filter((c) => c.node === node && c.argv[3] === READINESS_CHECK)
        .length;
    await service.check();
    await service.check();
    expect(checksOf("self")).toBe(1);
    expect(checksOf("server")).toBe(2);
    clock += 60_000;
    await service.check();
    expect(checksOf("self")).toBe(2);
  });

  test("a fresh check doesn't join one in flight that used cached readiness", async () => {
    const runtime = runtimeOnHomes();
    const service = new NodesService(workers, runtime, { now: () => NOW });
    const checksOf = (node: string) =>
      runtime.callsOf("exec").filter((c) => c.node === node && c.argv[3] === READINESS_CHECK)
        .length;
    await service.check();
    expect(checksOf("self")).toBe(1);
    // A periodic check trusts self's readiness; a fresh one asked meanwhile runs after it.
    const periodic = service.check();
    const fresh = [service.check({ fresh: true }), service.check({ fresh: true })];
    expect(fresh[1]).toBe(fresh[0] as ReturnType<typeof service.check>);
    expect(fresh[0]).not.toBe(periodic);
    await periodic;
    await Promise.all(fresh);
    expect(checksOf("self")).toBe(2);
    // A check asked while a fresh one runs shares it.
    const again = service.check({ fresh: true });
    expect(service.check()).toBe(again);
    expect(service.check({ fresh: true })).toBe(again);
    await again;
    expect(checksOf("self")).toBe(3);
  });

  test("an unreachable node isn't checked, and is checked afresh once it is back", async () => {
    const runtime = runtimeOnHomes();
    const service = new NodesService(workers, runtime, { now: () => NOW });
    const checksOf = (node: string) =>
      runtime.callsOf("exec").filter((c) => c.node === node && c.argv[3] === READINESS_CHECK)
        .length;
    await service.check();
    expect(checksOf("spare")).toBe(1);
    runtime.machine("spare", "unreachable");
    const away = await service.check();
    expect(away.nodes.find((n) => n.node === "spare")).toMatchObject({
      reachable: false,
      ready: null,
    });
    expect(checksOf("spare")).toBe(1);
    runtime.machine("spare", "connected");
    await service.check();
    expect(checksOf("spare")).toBe(2);
  });
});
