import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BOARD_CONTRACT,
  BOARD_MIN_CONTRACT,
  CONTRACT_HEADER,
  type Health,
  type InboxFile,
} from "@herdr-board/core";
import { FakeReleaseServer } from "../../test/fake-release/release-server.ts";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { ENGINE_VERSION } from "./api/health.ts";
import { CONTENT_SECURITY_POLICY } from "./api/web.ts";
import {
  ConfigError,
  defaultConfigDir,
  type Engine,
  expandHome,
  loadGlobalConfig,
  main,
  startEngine,
} from "./main.ts";
import type { Topology } from "./nodes/topology.ts";
import { RuntimeError } from "./runtime/types.ts";
import { git } from "./store/git.ts";
import { DATA_FORMAT } from "./store/migrate.ts";
import { Store } from "./store/store.ts";
import { removeDir, tempDir } from "./store/test-support.test-helpers.ts";
import { defaultUpdateStateFile, switchId, writeUpdateState } from "./update/state.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function home(): Promise<{ home: string; configDir: string }> {
  const home = await tempDir();
  cleanups.push(() => removeDir(home));
  const configDir = defaultConfigDir(home);
  await mkdir(configDir, { recursive: true });
  return { home, configDir };
}

/** Reads the engine's stdout until it says where it listens. */
async function listeningUrl(stdout: ReadableStream<Uint8Array>): Promise<URL> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stdout) {
    text += decoder.decode(chunk, { stream: true });
    const match = / listening on (\S+)/.exec(text);
    if (match?.[1]) return new URL(match[1]);
  }
  throw new Error(`the engine ended without listening: ${text}`);
}

const FIXTURE = join(import.meta.dir, "../../test/fixtures/read-api");

/** Tests never run the real `hc` (AGENTS.md): every engine gets a fake runtime. */
function withFake(options: Parameters<typeof startEngine>[0] = {}) {
  let runtime: FakeRuntime | undefined;
  return {
    options: {
      ...options,
      runtime: (topology: Topology) => {
        runtime = new FakeRuntime({ topology });
        return runtime;
      },
    } satisfies Parameters<typeof startEngine>[0],
    runtime: () => runtime,
  };
}

async function start(options: Parameters<typeof startEngine>[0]): Promise<Engine> {
  const engine = await startEngine(withFake(options).options);
  cleanups.push(() => engine.stop());
  return engine;
}

describe("expandHome", () => {
  test("expands a leading ~ only", () => {
    expect(expandHome("~", "/h")).toBe("/h");
    expect(expandHome("~/a/b", "/h")).toBe("/h/a/b");
    expect(expandHome("/abs/~/x", "/h")).toBe("/abs/~/x");
    expect(expandHome("~other/x", "/h")).toBe("~other/x");
  });
});

describe("loadGlobalConfig", () => {
  test("a missing config.toml is an empty config", async () => {
    const { configDir } = await home();
    expect(await loadGlobalConfig(configDir)).toEqual({});
  });

  test("an invalid config.toml names the file and the problem", async () => {
    const { configDir } = await home();
    await writeFile(join(configDir, "config.toml"), 'bind = "nope"\n');
    const error = await loadGlobalConfig(configDir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(join(configDir, "config.toml"));
    expect((error as Error).message).toContain("bind:");
  });
});

describe("startEngine", () => {
  test("web_url: the web board signs in from it; an invalid one stops the engine; an edit waits for a restart", async () => {
    const { home: h, configDir } = await home();
    const config = join(configDir, "config.toml");
    await writeFile(config, 'web_url = "http://homelab.tailnet.example"\n');
    const error = await startEngine(withFake({ home: h, configDir }).options).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("web_url: must be an HTTPS origin");

    await writeFile(config, 'web_url = "https://homelab.tailnet.example"\n');
    const engine = await start({ home: h, configDir, bind: "127.0.0.1:0" });
    const token = (await readFile(join(configDir, "token"), "utf8")).trim();
    const signIn = (host: string) =>
      fetch(new URL("/v1/session", engine.server.url), {
        method: "POST",
        headers: { Host: host, Origin: `https://${host}` },
        body: JSON.stringify({ token }),
      });
    expect((await signIn("homelab.tailnet.example")).status).toBe(200);

    await writeFile(config, 'web_url = "https://server.tailnet.example"\n');
    const view = (await (
      await fetch(new URL("/v1/settings", engine.server.url), {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { restart_pending: unknown[] };
    expect(view.restart_pending).toEqual([
      {
        setting: "web_url",
        running: "https://homelab.tailnet.example",
        file: "https://server.tailnet.example",
      },
    ]);
    expect((await signIn("homelab.tailnet.example")).status).toBe(200);
    expect((await signIn("server.tailnet.example")).status).toBe(403);
  });

  test("opens the data folder from the config, creates the token and serves the API", async () => {
    const { home: h, configDir } = await home();
    await writeFile(
      join(configDir, "config.toml"),
      'data_dir = "~/data"\nbind = "127.0.0.1:7317"\n',
    );
    const engine = await start({ home: h, configDir, bind: "127.0.0.1:0" });

    expect(engine.store.folder.root).toBe(join(h, "data"));
    expect((await stat(join(h, "data", ".git"))).isDirectory()).toBe(true);
    const token = (await readFile(join(configDir, "token"), "utf8")).trim();
    expect(token.length).toBeGreaterThan(20);

    const unauthorised = await fetch(new URL("/v1/health", engine.server.url));
    expect(unauthorised.status).toBe(401);
    const response = await fetch(new URL("/v1/health", engine.server.url), {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { version: string }).version).toBe(ENGINE_VERSION);
  });

  test("serves the embedded web board at /, under its Content-Security-Policy", async () => {
    const { home: h, configDir } = await home();
    const engine = await start({ home: h, configDir, bind: "127.0.0.1:0" });

    const page = await fetch(new URL("/", engine.server.url));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    const html = await page.text();
    expect(html).toContain("<title>Herdr Board</title>");
    const script = html.match(/<script type="module" src="([^"]+)"/)?.[1];
    expect(script).toStartWith("/assets/");
    const asset = await fetch(new URL(script ?? "", engine.server.url));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toStartWith("text/javascript");
  });

  test("refuses a bind address the bind rules reject, and releases the data folder", async () => {
    const { home: h, configDir } = await home();
    await writeFile(join(configDir, "config.toml"), 'data_dir = "~/data"\n');
    await expect(
      startEngine(withFake({ home: h, configDir, bind: "8.8.8.8:0" }).options),
    ).rejects.toThrow();
    // The engine lock was released: a second start succeeds.
    await start({ home: h, configDir, bind: "127.0.0.1:0" });
  });

  test("doesn't start on a data folder of a newer data format (§4.6)", async () => {
    const { home: h, configDir } = await home();
    await writeFile(join(configDir, "config.toml"), 'data_dir = "~/data"\n');
    await mkdir(join(h, "data"), { recursive: true });
    await writeFile(join(h, "data", "data-format"), `${DATA_FORMAT + 1}\n`);
    await expect(
      startEngine(withFake({ home: h, configDir, bind: "127.0.0.1:0" }).options),
    ).rejects.toThrow(
      `is at data format ${DATA_FORMAT + 1}, but this engine understands data formats up to ${DATA_FORMAT}`,
    );
    expect(await readFile(join(h, "data", "data-format"), "utf8")).toBe(`${DATA_FORMAT + 1}\n`);
  });

  test("refuses only one of tls_cert and tls_key, and expands ~ in them", async () => {
    const { home: h, configDir } = await home();
    await writeFile(
      join(configDir, "config.toml"),
      'data_dir = "~/data"\ntls_cert = "~/certs/engine.crt"\n',
    );
    const error = await startEngine(withFake({ home: h, configDir, bind: "127.0.0.1:0" }).options)
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect((error as Error).message).toContain("tls_cert and tls_key are set together");
    await writeFile(
      join(configDir, "config.toml"),
      'data_dir = "~/data"\ntls_cert = "~/certs/engine.crt"\ntls_key = "~/certs/engine.key"\n',
    );
    const missing = await startEngine(withFake({ home: h, configDir, bind: "127.0.0.1:0" }).options)
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect((missing as Error).message).toContain(join(h, "certs", "engine.crt"));
  });

  test("starts the node checks, so health knows the nodes", async () => {
    const { home: h, configDir } = await home();
    await writeFile(join(configDir, "config.toml"), 'data_dir = "~/data"\n');
    const fake = withFake({ home: h, configDir, bind: "127.0.0.1:0", nodeCheckInterval: 60_000 });
    const engine = await startEngine(fake.options);
    cleanups.push(() => engine.stop());
    await engine.nodes.check();
    expect(fake.runtime()?.callsOf("machines").length).toBeGreaterThan(0);
    const token = (await readFile(join(configDir, "token"), "utf8")).trim();
    const health = (await (
      await fetch(new URL("/v1/health", engine.server.url), {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as Health;
    expect(health.node_reachability).toBe("checked");
    expect(health.problems.unreachable_nodes).toEqual([]);
  });

  test("creates and starts the scheduler: its first check makes the missed run", async () => {
    const { home: h, configDir } = await home();
    const data = join(h, "data");
    // A project with a schedule and no tickets.
    await mkdir(join(data, "projects/dash/schedules"), { recursive: true });
    await cp(join(FIXTURE, "projects/dash/project.toml"), join(data, "projects/dash/project.toml"));
    // Into `todo`, where no agent picks the ticket up.
    const schedule = await readFile(
      join(FIXTURE, "projects/dash/schedules/weekly-deps.md"),
      "utf8",
    );
    await writeFile(
      join(data, "projects/dash/schedules/weekly-deps.md"),
      schedule.replace("spawn_into: refined", "spawn_into: todo"),
    );
    // Last handled before Monday 7 December, 06:00 Berlin; the engine starts after it.
    await mkdir(join(data, "runtime"), { recursive: true });
    await writeFile(
      join(data, "runtime/schedules.json"),
      JSON.stringify({
        dash: {
          "weekly-deps": {
            cron: "0 6 * * 1",
            timezone: "Europe/Berlin",
            enabled: true,
            last_run: "2026-11-30T05:00:00.000Z",
          },
        },
      }),
    );
    await writeFile(join(configDir, "config.toml"), 'data_dir = "~/data"\n');
    const at = new Date("2026-12-08T12:00:00Z");
    const engine = await start({ home: h, configDir, bind: "127.0.0.1:0", now: () => at });

    // A check asked for now waits for the one start-up began.
    await engine.scheduler.tick();
    const made = engine.store.tickets("dash").filter((t) => t.schedule === "weekly-deps");
    expect(made.map((t) => t.title)).toEqual(["Update dependencies (2026-12-07)"]);
    expect(engine.scheduler.records().dash?.["weekly-deps"]?.last_run).toBe(
      "2026-12-07T05:00:00.000Z",
    );
  });

  test("logs a usage-limit check that couldn't read the terminal or end the agent (§7.11)", async () => {
    const { home: h, configDir } = await home();
    const data = join(h, "data");
    await mkdir(join(data, "projects/dash"), { recursive: true });
    await cp(join(FIXTURE, "projects/dash/project.toml"), join(data, "projects/dash/project.toml"));
    await writeFile(
      join(configDir, "config.toml"),
      `data_dir = "~/data"
[accounts.personal]
provider = "anthropic"
kind = "subscription"
harness = "claude"
[pool]
order = ["personal"]
[tiers.light]
anthropic = { model = "claude-haiku-5-5" }
[tiers.standard]
anthropic = { model = "claude-sonnet-5-5" }
[tiers.strong]
anthropic = { model = "claude-opus-5-5" }
`,
    );
    const fake = withFake({ home: h, configDir, bind: "127.0.0.1:0" });
    const engine = await startEngine(fake.options);
    cleanups.push(() => engine.stop());
    const runtime = fake.runtime() as FakeRuntime;
    const [node] = (await engine.nodes.check()).nodes;
    const logged: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    try {
      const { address } = await runtime.start(node?.node as string, ["claude"], {
        labels: { "board.run": "r_1", "board.project": "dash" },
      });
      await engine.store.writeRun({
        id: "r_1",
        kind: "plan",
        project: "dash",
        ticket: null,
        profile: "planner",
        node: node?.node as string,
        terminal: address,
        worktree: null,
        branch: null,
        state: "working",
        account: "personal",
        prompt: "Add a health page",
        started_at: new Date().toISOString(),
        ended_at: null,
      });
      const rest = async () => {
        runtime.terminal(address).status("working").status("idle");
        await runtime.settle();
        await engine.tracker.idle();
      };
      runtime.failNext("read", new RuntimeError("unavailable", "can't read it"));
      await rest();
      expect(logged.filter((l) => l.includes("usage limit"))).toEqual([
        expect.stringMatching(/^usage limit check of run r_1: .*can't read it/),
      ]);

      runtime.terminal(address).print("❯ Plan it.\n  ⎿  5-hour limit reached ∙ resets 3pm");
      runtime.failNext("kill", new RuntimeError("unavailable", "can't end it"));
      await rest();
      expect(engine.store.run("r_1")?.limit?.account).toBe("personal");
      expect(logged.filter((l) => l.includes("usage limit"))[1]).toMatch(
        /^usage limit check of run r_1: .*can't end it/,
      );
    } finally {
      console.error = error;
    }
  });

  test("moves tickets out of removed states and prunes the inbox at start-up", async () => {
    const { home: h, configDir } = await home();
    const data = join(h, "data");
    await cp(FIXTURE, data, { recursive: true });
    // Changed while the engine was stopped: only todo, doing and done are left.
    await cp(
      join(FIXTURE, "projects/gateway/workflow.toml"),
      join(data, "projects/dash/workflow.toml"),
    );
    await writeFile(join(configDir, "config.toml"), 'data_dir = "~/data"\n');
    const at = new Date("2026-12-01T12:00:00Z");
    const engine = await start({ home: h, configDir, bind: "127.0.0.1:0", now: () => at });

    expect(engine.store.ticket("dash", "DASH-4")?.status).toBe("todo");
    expect(engine.store.ticket("dash", "DASH-7")?.status).toBe("todo");
    const inbox = JSON.parse(await readFile(join(data, "runtime/inbox.json"), "utf8")) as InboxFile;
    const notices = inbox.notices ?? [];
    expect(
      notices.filter((n) => n.kind === "state_removed" && n.since === at.toISOString()),
    ).toHaveLength(8);
    // DASH-99's ticket doesn't exist: its notice was pruned.
    expect(notices.some((n) => n.ticket === "DASH-99")).toBe(false);
  });
});

describe("main", () => {
  test("--version prints the version and the contract range (§4.6)", async () => {
    const logged: string[] = [];
    const log = console.log;
    console.log = (line: string) => logged.push(line);
    try {
      expect(await main(["--version"])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(logged).toEqual([
      `${ENGINE_VERSION} contract ${BOARD_MIN_CONTRACT}-${BOARD_CONTRACT} data-format ${DATA_FORMAT}`,
    ]);
  });

  test("a hang-up (SIGHUP, as hc kill sends) stops the engine and commits what is pending", async () => {
    const { home: h, configDir } = await home();
    // Nothing is committed on its own while the engine runs.
    await writeFile(
      join(configDir, "config.toml"),
      'data_dir = "~/data"\ncommit_interval = "1h"\n',
    );
    await cp(FIXTURE, join(h, "data"), { recursive: true });
    const child = Bun.spawn(["bun", join(import.meta.dir, "main.test-helper.ts"), h], {
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    const url = await listeningUrl(child.stdout);
    const dataDir = join(h, "data");
    const commits = async () => (await git(dataDir, ["rev-list", "--count", "--all"])).trim();
    const before = await commits();

    const token = (await readFile(join(configDir, "token"), "utf8")).trim();
    const created = await fetch(new URL("/v1/projects/dash/tickets", url), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "task", title: "Made before the hang-up" }),
    });
    expect(created.status).toBe(201);
    const { key: id } = ((await created.json()) as { ticket: { key: string } }).ticket;
    expect(await commits()).toBe(before);
    expect(await git(dataDir, ["status", "--porcelain", "--untracked-files=all"])).toContain(
      `${id}.md`,
    );

    child.kill("SIGHUP");
    expect(await child.exited).toBe(0);
    expect(Number(await commits())).toBeGreaterThan(Number(before));
    expect(await git(dataDir, ["status", "--porcelain"])).toBe("");
    expect(await git(dataDir, ["ls-files", "projects/dash/tickets"])).toContain(`${id}.md`);
  });

  test("a stalled update download doesn't keep a stop from committing what is pending", async () => {
    const { home: h, configDir } = await home();
    const releases = new FakeReleaseServer();
    await writeFile(
      join(configDir, "config.toml"),
      `data_dir = "~/data"\ncommit_interval = "1h"\n[update]\nchannel = "stable"\nsource = "${releases.source}"\n`,
    );
    await cp(FIXTURE, join(h, "data"), { recursive: true });
    releases.release("99.0.0", { "board-engine-linux-x64": "never sent" });
    let reached = () => {};
    const stalled = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const engine = await startEngine(
      withFake({
        home: h,
        configDir,
        bind: "127.0.0.1:0",
        update: {
          canSwitch: { ok: true },
          platform: "linux-x64",
          keys: [releases.key.publicKey],
          firstCheckMs: 1,
          fetch: async (url, init) => {
            if (!url.includes("/download/v99.0.0/")) return releases.fetch(url, init);
            reached();
            return new Response(new ReadableStream({}));
          },
        },
      }).options,
    );
    await stalled;
    const dataDir = join(h, "data");
    await writeFile(join(dataDir, "projects/dash/notes.md"), "pending\n");
    const stopped = engine.stop().then(() => "stopped");
    expect(await Promise.race([stopped, Bun.sleep(3000).then(() => "still waiting")])).toBe(
      "stopped",
    );
    expect(await git(dataDir, ["status", "--porcelain"])).toBe("");
  });

  test("a stalled update check holds up no dismissal, status read, settings write or stop", async () => {
    const { home: h, configDir } = await home();
    await writeFile(
      join(configDir, "config.toml"),
      'data_dir = "~/data"\n[update]\nsource = "https://releases.test/board"\ninterval = "30d"\n',
    );
    // An item from an earlier check, still open.
    const stateFile = join(h, "update.json");
    const item = {
      id: "update_available:v99.0.0",
      kind: "update_available",
      version: "99.0.0",
      reason: "v99.0.0 is available",
      since: "2026-12-01T08:00:00Z",
    };
    await writeFile(stateFile, JSON.stringify({ failed: [], items: [item] }));
    let reached = () => {};
    const stalled = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const engine = await start({
      home: h,
      configDir,
      bind: "127.0.0.1:0",
      update: {
        // As an engine an old start script started.
        canSwitch: { ok: false, reason: "an old start script" },
        stateFile,
        firstCheckMs: 1,
        fetch: async () => {
          reached();
          return new Response(new ReadableStream({}));
        },
      },
    });
    await stalled;
    const token = (await readFile(join(configDir, "token"), "utf8")).trim();
    // Each must answer long before the check's deadline or the idle timeout.
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(new URL(path, engine.server.url), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [CONTRACT_HEADER]: String(BOARD_CONTRACT),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(3000),
      });
      expect([path, response.status]).toEqual([path, 200]);
      return (await response.json()) as Record<string, unknown>;
    };
    const items = async () =>
      ((await call("GET", "/v1/inbox")).items as { id: string }[]).map((i) => i.id);

    expect(await items()).toContain(item.id);
    await call("POST", `/v1/inbox/${encodeURIComponent(item.id)}/dismiss`);
    expect(await items()).not.toContain(item.id);
    expect(JSON.parse(await readFile(stateFile, "utf8")).items[0].dismissed_at).toBeString();
    expect((await call("GET", "/v1/health")).update).toMatchObject({ state: "checking" });
    expect((await call("GET", "/v1/engine/update")).checked_at).toBeNull();
    const { version } = await call("GET", "/v1/settings");
    await call("PATCH", "/v1/settings", { version, patch: { update: { interval: "2h" } } });
    expect(engine.updater?.nextCheckInMs()).toBeLessThanOrEqual(2 * 3_600_000);
    const stopped = engine.stop().then(() => "stopped");
    expect(await Promise.race([stopped, Bun.sleep(3000).then(() => "still waiting")])).toBe(
      "stopped",
    );
  });

  test("--switch-back records a rollback in its home's update.json, for the start script", async () => {
    const { home: h } = await home();
    const dataDir = join(h, "data");
    await (await Store.open({ dataDir, watch: false })).close();
    const at = "2026-12-10T08:00:00.000Z";
    const id = switchId(ENGINE_VERSION, "99.0.0", at);
    const stateFile = defaultUpdateStateFile(h);
    await writeUpdateState(stateFile, {
      failed: [],
      items: [],
      switch: { id, from: ENGINE_VERSION, to: "99.0.0", at, data_dir: dataDir, head: null },
      switching: id,
    });
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "bin.ts"), ...args], {
        env: { PATH: process.env.PATH, HOME: h },
        stdin: new TextEncoder().encode("it ended: bind refused\n"),
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: await child.exited, out: await new Response(child.stdout).text() };
    };
    expect(await run("--switch-back", id, "ran")).toEqual({
      code: 0,
      out: `v99.0.0 was rolled back to v${ENGINE_VERSION}: it ended: bind refused\n`,
    });
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    expect(state.failed).toMatchObject([{ version: "99.0.0", rolled_back: true }]);
    expect(state.switching).toBeUndefined();
    expect((await run("--switch-back", "x")).code).toBe(1);
    expect((await run("--keep-switched")).code).toBe(0);
  });

  test("an unknown argument exits with 2", async () => {
    const error = console.error;
    console.error = () => {};
    try {
      expect(await main(["--nope"])).toBe(2);
    } finally {
      console.error = error;
    }
  });
});
