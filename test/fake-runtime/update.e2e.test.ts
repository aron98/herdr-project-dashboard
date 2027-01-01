/**
 * End to end (M13.4): the engine switches to a newer binary while an agent
 * runs (spec §4.6). Two engines of different versions run in this process,
 * one after the other, on one data folder and one fake runtime. The start
 * script is a fake too: a program of that runtime which does what the real
 * one does (packages/cli/engine-start-script.test.ts runs that one).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Health, Run } from "../../packages/core/index.ts";
import { Dispatcher } from "../../packages/engine/dispatch/dispatcher.ts";
import { plainGit } from "../../packages/engine/dispatch/git.ts";
import { RunTracker } from "../../packages/engine/dispatch/tracker.ts";
import { PullRequestFollower } from "../../packages/engine/forge/pull-requests.ts";
import {
  defaultConfigDir,
  type Engine,
  type EngineOptions,
  startEngine,
} from "../../packages/engine/main.ts";
import { RuntimeError } from "../../packages/engine/runtime/types.ts";
import { Scheduler } from "../../packages/engine/schedule/scheduler.ts";
import { GlobalSettings } from "../../packages/engine/settings/global.ts";
import { git } from "../../packages/engine/store/git.ts";
import type { Migration } from "../../packages/engine/store/migrate.ts";
import { Store } from "../../packages/engine/store/store.ts";
import { removeDir, tempDir } from "../../packages/engine/store/test-support.test-helpers.ts";
import { SyncService } from "../../packages/engine/sync/service.ts";
import { UpdateService } from "../../packages/engine/update/service.ts";
import { switchBack } from "../../packages/engine/update/switch-back.ts";
import { FakeReleaseServer, fakeEngineBinary } from "../fake-release/release-server.ts";
import { FakeRuntime, type FakeTerminal } from "./runtime.ts";

const OLD = "0.13.0";
const NEW = "0.14.0";
const ASSET = "board-engine-linux-x64";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** How the new version turns out. */
interface World {
  /** The new engine never gets healthy in time. */
  unhealthy?: boolean;
  /** The new engine doesn't start at all. */
  broken?: boolean;
  /** The new engine migrates the data folder first. */
  migrates?: boolean;
  /** The start script does nothing. */
  scriptHangs?: boolean;
  /** The start script ends once it started the new engine, and never looks at it. */
  scriptDies?: boolean;
  /** Milliseconds the new engine has to get healthy. */
  withinMs?: number;
  channel?: "stable" | "off";
}

class Node {
  readonly releases = new FakeReleaseServer();
  runtime!: FakeRuntime;
  engine: Engine | undefined;
  /** The versions started, in order. */
  readonly started: string[] = [];
  /** What the script did, awaited by the tests. */
  scripts = 0;
  scriptDone: Promise<void> = Promise.resolve();

  private constructor(
    readonly home: string,
    readonly port: number,
    readonly world: World,
  ) {}

  static async make(world: World = {}): Promise<Node> {
    const home = await tempDir();
    cleanups.push(() => removeDir(home));
    const node = new Node(home, freePort(), world);
    await mkdir(defaultConfigDir(home), { recursive: true });
    await writeFile(
      join(defaultConfigDir(home), "config.toml"),
      [
        'data_dir = "~/data"',
        'default_node = "gpu-box"',
        "[agents.implementer]",
        'argv = ["fake-agent"]',
        "[nodes.self]",
        'roles = ["control"]',
        '[nodes."gpu-box"]',
        'roles = ["worker"]',
        `engine_url = "http://127.0.0.1:${node.port}"`,
        "[update]",
        `channel = "${world.channel ?? "off"}"`,
        `source = "${node.releases.source}"`,
        "",
      ].join("\n"),
    );
    const project = join(home, "data/projects/dash");
    await mkdir(join(project, "tickets"), { recursive: true });
    await writeFile(
      join(project, "project.toml"),
      'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
    );
    await writeFile(
      join(project, "tickets/DASH-1.md"),
      "---\nkey: DASH-1\ntype: task\ntitle: Add a health check\nstatus: refined\ncreated: 2026-11-30T10:00:00Z\nupdated: 2026-11-30T10:00:00Z\n---\nAdd it.\n",
    );
    await mkdir(node.path(""), { recursive: true });
    await writeFile(node.path("board-engine"), fakeEngineBinary(OLD));
    await chmod(node.path("board-engine"), 0o755);
    await writeFile(node.path("board-engine-start"), "#!/bin/sh\n# the fake runtime plays it\n");
    node.releases.release(NEW, { [ASSET]: fakeEngineBinary(NEW) });
    cleanups.push(async () => {
      await node.scriptDone.catch(() => {});
      await node.stop();
    });
    return node;
  }

  path(name: string): string {
    return join(this.home, ".local/bin", name);
  }

  get dataDir(): string {
    return join(this.home, "data");
  }

  /** The installed binary's version: what the start script would start. */
  async installed(name = "board-engine"): Promise<string> {
    return /echo "(\S+)/.exec(await readFile(this.path(name), "utf8"))?.[1] ?? "";
  }

  // biome-ignore lint/suspicious/noExplicitAny: the test reads its own file.
  async state(): Promise<any> {
    return JSON.parse(
      await readFile(join(this.home, ".local/state/herdr-board/update.json"), "utf8"),
    );
  }

  /** Runs the installed binary: an engine of its version in this process. */
  async start(): Promise<Engine> {
    const version = await this.installed();
    this.started.push(version);
    const isNew = version === NEW;
    if (isNew && this.world.broken) throw new Error("board-engine: it breaks at its start");
    const step: Migration = {
      from: 1,
      name: "test step",
      run: async ({ folder }) => writeFile(join(folder.root, "migrated.txt"), "yes\n"),
    };
    const options: EngineOptions = {
      version,
      home: this.home,
      configDir: defaultConfigDir(this.home),
      bind: `127.0.0.1:${this.port}`,
      onWarning: () => {},
      runtime: (topology) => {
        this.runtime ??= this.makeRuntime(new FakeRuntime({ topology }));
        return this.runtime;
      },
      tracker: { reconnectMs: 10 },
      ...(this.world.migrates
        ? {
            store: {
              dataFormat: { newest: isNew ? 2 : 1, migrations: isNew ? [step] : [] },
            },
          }
        : {}),
      update: {
        canSwitch: { ok: true },
        platform: "linux-x64",
        keys: [this.releases.key.publicKey],
        fetch: this.releases.fetch,
        firstCheckMs: 3_600_000,
        partRetryMs: 100,
        switching: { quietPollMs: 5, handoverMs: this.world.scriptHangs ? 50 : 10_000 },
        probation: {
          withinMs: isNew && this.world.unhealthy ? -1 : (this.world.withinMs ?? 5_000),
          forMs: 50,
          pollMs: 5,
          recordMs: 0,
          goBackMs: this.world.scriptDies ? 100 : 60_000,
        },
      },
    };
    this.engine = await startEngine(options);
    return this.engine;
  }

  async stop(): Promise<void> {
    const { engine } = this;
    this.engine = undefined;
    await engine?.stop();
  }

  private makeRuntime(runtime: FakeRuntime): FakeRuntime {
    return runtime
      .onExec((_node, argv) => {
        const line = plainGit(argv).join(" ");
        if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
        if (argv[0] === "test") return { code: 0 };
        if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
        if (line.includes("rev-parse --verify")) return { code: 1 };
        if (line.includes("rev-list --count")) return { stdout: "1\n" };
        return {};
      })
      .program("fake-agent", {
        start: (agent: FakeTerminal) => void agent.status("working", { app: "fake-agent" }),
      })
      .program((argv) => argv[2] === "--update", {
        start: () => {
          this.scripts++;
          if (!this.world.scriptHangs) this.scriptDone = this.script();
        },
      })
      .program((argv) => argv.length === 2 && argv[1] === this.path("board-engine-start"), {
        start: () => {
          this.scripts++;
          this.scriptDone = this.plainScript();
        },
      });
  }

  /** The fake start script, `--update`: ends the engine, runs the new one, waits, goes back. */
  private async script(): Promise<void> {
    const id: string = (await this.state()).switching;
    await Bun.sleep(20);
    await this.stop();
    let reason = "";
    try {
      const engine = await this.start();
      if (this.world.scriptDies) return;
      await engine.probation;
      if ((await this.state()).switched === id) return;
      reason = "it wasn't healthy in time";
    } catch (error) {
      reason = `it ended: ${(error as Error).message}`;
    }
    await this.goBack(id, reason, true);
  }

  /** The fake start script without arguments: it finds the switch nobody finished. */
  private async plainScript(): Promise<void> {
    await this.goBack((await this.state()).switching, "the update was cut short");
  }

  private async goBack(id: string, reason: string, ran = false): Promise<void> {
    await this.stop();
    await writeFile(this.path("board-engine"), await readFile(this.path("board-engine.previous")));
    await switchBack({
      stateFile: join(this.home, ".local/state/herdr-board/update.json"),
      version: OLD,
      id,
      reason,
      ran,
      log: () => {},
      ...(this.world.migrates ? { dataFormat: 1 } : {}),
    });
    await this.start();
  }

  async api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const token = (await readFile(join(defaultConfigDir(this.home), "token"), "utf8")).trim();
    const response = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "board-contract": "2",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: (await response.json()) as T };
  }

  async update(): Promise<NonNullable<Health["update"]>> {
    const { body } = await this.api<Health>("GET", "/v1/health");
    return body.update as NonNullable<Health["update"]>;
  }

  async inbox(): Promise<{ id: string; kind: string; reason: string }[]> {
    const { body } = await this.api<{ items: { id: string; kind: string; reason: string }[] }>(
      "GET",
      "/v1/inbox",
    );
    return body.items;
  }

  /** The dispatcher's run, once its agent works. */
  async workingRun(): Promise<{ run: Run; agent: FakeTerminal }> {
    await waitFor(() => this.engine?.store.runs()[0]?.state === "working", "a working run");
    await this.runtime.settle();
    const run = this.engine?.store.runs()[0] as Run;
    return { run, agent: this.runtime.terminal(run.terminal as string) };
  }

  /** Waits for the fake start script to be done. */
  async switched(): Promise<void> {
    await waitFor(() => this.scripts > 0, "the start script");
    await this.scriptDone;
  }
}

/**
 * A port for both engines, one after the other. Not one the system picks
 * (port 0): those are above 32767, where it may give it to another program
 * in the moments when no engine listens.
 */
function freePort(): number {
  for (;;) {
    const port = 10_000 + Math.floor(Math.random() * 20_000);
    try {
      Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("") }).stop(true);
      return port;
    } catch {
      // Taken; another one.
    }
  }
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** The run goes on in the running engine: the same terminal, followed again. */
async function expectReconciled(node: Node, run: Run, agent: FakeTerminal): Promise<void> {
  expect(agent.live).toBe(true);
  const { store } = node.engine as Engine;
  await waitFor(() => store.run(run.id)?.state === "working", "the run, working");
  expect(store.runs()).toHaveLength(1);
  expect(store.run(run.id)?.terminal).toBe(run.terminal);
  agent.status("blocked", { kind: "question" });
  await waitFor(() => store.run(run.id)?.state === "blocked", "the run, blocked");
}

test("a swap during a running agent run leaves it running, and the new engine reconciles it", async () => {
  const node = await Node.make();
  await node.start();
  const { run, agent } = await node.workingRun();

  const answer = await node.api("POST", "/v1/engine/update");
  expect(answer).toEqual({ status: 202, body: { from: OLD, to: NEW } });
  // The script runs in a terminal of its own, so it outlives the engine's.
  const script = node.runtime.callsOf("start").at(-1);
  expect(script?.node).toBe("self");
  expect(script?.argv).toEqual(["sh", node.path("board-engine-start"), "--update"]);
  expect(script?.options).toMatchObject({ name: "board-update", labels: { "board.update": "1" } });
  // Until it ends this engine, nothing is changed any more.
  expect(await node.api("PATCH", "/v1/tickets/DASH-1", { title: "Too late" })).toMatchObject({
    status: 503,
    body: { error: { code: "updating" } },
  });

  await node.switched();
  expect(node.started).toEqual([OLD, NEW]);
  expect(await node.installed()).toBe(NEW);
  expect(await node.installed("board-engine.previous")).toBe(OLD);
  expect((await stat(node.path("board-engine"))).mode & 0o111).not.toBe(0);
  await expectReconciled(node, run, agent);

  expect(await node.update()).toMatchObject({
    state: "idle",
    available: null,
    previous: OLD,
    failed: [],
    last: { result: "updated", from: OLD, to: NEW, reason: null },
  });
  expect((await node.inbox()).map((i) => i.kind)).toContain("update_done");
  // It takes changes, and only the agent's terminal and the script's were ever started.
  expect((await node.api("PATCH", "/v1/tickets/DASH-1", { title: "Changed" })).status).toBe(200);
  expect(node.runtime.callsOf("kill")).toEqual([]);
});

for (const [name, world, reason] of [
  ["fails its health check", { unhealthy: true }, "it wasn't healthy in time"],
  ["ends at its start", { broken: true }, "it breaks at its start"],
] as const) {
  test(`a new binary that ${name} is rolled back by itself and not tried again`, async () => {
    const node = await Node.make({ ...world, channel: "stable" });
    await node.start();
    const { run, agent } = await node.workingRun();
    // By itself: the check finds it, and the channel installs it.
    expect(await node.engine?.updater?.check()).toMatchObject({ latest: NEW, would_install: true });
    await node.switched();

    expect(node.started).toEqual([OLD, NEW, OLD]);
    expect(await node.installed()).toBe(OLD);
    await expectReconciled(node, run, agent);
    expect(await node.update()).toMatchObject({
      state: "idle",
      failed: [NEW],
      previous: null,
      last: { result: "rolled_back", from: OLD, to: NEW },
    });
    const failed = (await node.inbox()).find((i) => i.kind === "update_failed");
    expect(failed?.reason).toContain(reason);

    // The next check knows it failed: nothing switches again.
    expect(await node.engine?.updater?.check()).toMatchObject({
      latest: NEW,
      would_install: false,
      reason: "marked_failed",
    });
    await Bun.sleep(50);
    expect(node.scripts).toBe(1);
    expect(await node.installed()).toBe(OLD);

    // A newer release is.
    Object.assign(node.world, { unhealthy: false, broken: false });
    node.releases.release("0.15.0", { [ASSET]: fakeEngineBinary("0.15.0") });
    expect(await node.engine?.updater?.check()).toMatchObject({ would_install: true });
    await waitFor(() => node.scripts === 2, "the second switch");
    await node.scriptDone;
    expect(node.started.at(-1)).toBe("0.15.0");
    expect(await node.update()).toMatchObject({ failed: [], last: { result: "updated" } });
  });
}

test("during a probation after a migration nothing is changed; then everything goes on", async () => {
  const node = await Node.make({ migrates: true });
  await node.start();
  const { run, agent } = await node.workingRun();
  expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
  await waitFor(() => node.started.length === 2 && node.engine !== undefined, "the new engine");
  expect((await node.api("GET", "/v1/projects")).status).toBe(200);
  expect(await node.api("PATCH", "/v1/tickets/DASH-1", { title: "Too early" })).toMatchObject({
    status: 503,
    body: { error: { code: "updating" } },
  });
  await node.switched();
  await expectReconciled(node, run, agent);
  expect((await node.api("PATCH", "/v1/tickets/DASH-1", { title: "Changed" })).status).toBe(200);
  expect(await readFile(join(node.dataDir, "migrated.txt"), "utf8")).toBe("yes\n");
});

test("a rollback across a migration restores the data folder and names the branch", async () => {
  const node = await Node.make({ migrates: true, unhealthy: true });
  await node.start();
  const { run, agent } = await node.workingRun();
  expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
  await node.switched();
  expect(node.started).toEqual([OLD, NEW, OLD]);
  expect(await Bun.file(join(node.dataDir, "migrated.txt")).exists()).toBe(false);
  await expectReconciled(node, run, agent);
  const branch = `update-rollback/v${NEW}`;
  expect(await git(node.dataDir, ["show", `${branch}:migrated.txt`])).toBe("yes\n");
  const failed = (await node.inbox()).find((i) => i.kind === "update_failed");
  expect(failed?.reason).toContain(branch);
});

test("a rollback across a migration keeps a ticket edited by hand meanwhile, and says so", async () => {
  const node = await Node.make({ migrates: true, withinMs: 1500 });
  await node.start();
  await node.workingRun();
  sabotage(UpdateService, "healthy", Infinity, () => node.started.at(-1) === NEW);
  expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
  await waitFor(() => node.started.length === 2 && node.engine !== undefined, "the new engine");
  // Its probation: `board engine status` says that changes are held.
  expect(await node.update()).toMatchObject({ state: "switching", changes_held: true });
  const ticket = join(node.dataDir, "projects/dash/tickets/DASH-1.md");
  const text = await readFile(ticket, "utf8");
  await writeFile(ticket, text.replace("Add it.", "Edited by hand."));
  await node.switched();
  expect(node.started).toEqual([OLD, NEW, OLD]);
  expect(await readFile(ticket, "utf8")).toContain("Edited by hand.");
  expect((await node.update()).last?.reason).toContain(
    "carried back: projects/dash/tickets/DASH-1.md",
  );
});

test("a start script that doesn't end the engine: the switch is undone and the engine goes on", async () => {
  const node = await Node.make({ scriptHangs: true });
  await node.start();
  const { run, agent } = await node.workingRun();
  expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
  await waitFor(() => node.engine?.updater?.health().last?.result === "refused", "the undo");
  // Whoever reads that finds all of it done, on disk too: no need to wait.
  expect(await node.installed()).toBe(OLD);
  expect((await node.state()).switching).toBeUndefined();
  expect(await node.update()).toMatchObject({ state: "ready", failed: [], previous: null });
  await waitFor(() => agent.live, "the agent");
  // The hung script is gone, and changes are taken again.
  expect(node.runtime.allTerminals().filter((t) => t.live)).toEqual([agent]);
  expect((await node.api("PATCH", "/v1/tickets/DASH-1", { title: "Changed" })).status).toBe(200);
  await expectReconciled(node, run, agent);
});

test("without a start script nothing is switched, and the engine says so", async () => {
  const node = await Node.make();
  await node.start();
  await Bun.file(node.path("board-engine-start")).delete();
  expect(await node.api("POST", "/v1/engine/update")).toMatchObject({
    status: 409,
    body: { error: { code: "update_refused" } },
  });
  expect(await node.installed()).toBe(OLD);
  expect((await node.api("PATCH", "/v1/tickets/DASH-1", { title: "Changed" })).status).toBe(200);
});

/** Makes `method` throw its first `times` calls while `when` holds. */
function sabotage(
  // biome-ignore lint/suspicious/noExplicitAny: any class of the engine's.
  type: { prototype: any },
  method: string,
  times: number,
  when: () => boolean = () => true,
): { failed: number } {
  const original = type.prototype[method];
  const count = { failed: 0 };
  const spy = spyOn(type.prototype, method).mockImplementation(function (
    this: unknown,
    ...args: unknown[]
  ) {
    if (count.failed < times && when()) {
      count.failed++;
      throw new Error(`sabotaged ${method}`);
    }
    return original.apply(this, args);
  });
  cleanups.push(async () => void spy.mockRestore());
  return count;
}

const patch = (node: Node) =>
  node.api("PATCH", "/v1/tickets/DASH-1", { title: "Changed" }).then((answer) => answer.status);

describe("a step that fails in the running engine leaves it working, and says so", () => {
  const steps: [string, (node: Node) => unknown][] = [
    ["stopping its work", () => sabotage(SyncService, "stop", 1)],
    ["committing what is pending", () => sabotage(Store, "commit", 1)],
    ["recording the switch", () => sabotage(UpdateService, "recordSwitch", 1)],
    [
      "keeping its binary",
      async (node) => {
        await mkdir(node.path("board-engine.previous/in-the-way"), { recursive: true });
      },
    ],
    [
      "listing the script's terminals",
      (node) => node.runtime.failNext("list", new RuntimeError("unavailable", "sabotaged list")),
    ],
    [
      "starting the script",
      (node) => node.runtime.failNext("start", new RuntimeError("unavailable", "sabotaged start")),
    ],
  ];
  test.each(steps)("%s", async (_, breakIt) => {
    const node = await Node.make();
    await node.start();
    const { run, agent } = await node.workingRun();
    await breakIt(node);
    expect(await node.api("POST", "/v1/engine/update")).toMatchObject({
      status: 409,
      body: { error: { code: "update_refused" } },
    });
    expect(await node.installed()).toBe(OLD);
    expect((await node.state()).switching).toBeUndefined();
    expect(await node.update()).toMatchObject({
      state: "ready",
      failed: [],
      last: { result: "refused", from: OLD, to: NEW },
    });
    expect((await node.inbox()).map((i) => i.kind)).toContain("update_failed");
    expect(await patch(node)).toBe(200);

    // It works as before: the same switch goes through once nothing is in its way.
    await rm(node.path("board-engine.previous"), { recursive: true, force: true });
    expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
    await node.switched();
    expect(await node.update()).toMatchObject({ last: { result: "updated" } });
    await expectReconciled(node, run, agent);
  });

  test("ending a script that hangs", async () => {
    const node = await Node.make({ scriptHangs: true });
    await node.start();
    const { run, agent } = await node.workingRun();
    expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
    node.runtime.failNext("list", new RuntimeError("unavailable", "sabotaged list"));
    await waitFor(() => node.engine?.updater?.health().last?.result === "refused", "the undo");
    expect(await node.installed()).toBe(OLD);
    expect((await node.state()).switching).toBeUndefined();
    expect(await patch(node)).toBe(200);
    await expectReconciled(node, run, agent);
  });
});

describe("a step that fails in a new engine that migrated the data folder", () => {
  const before: [string, Parameters<typeof sabotage>[0], string][] = [
    ["moving tickets out of removed states", Store, "remapRemovedStates"],
    ["copying the config", GlobalSettings, "writeCopy"],
    ["recording that it is healthy", UpdateService, "healthy"],
  ];
  const after: [string, Parameters<typeof sabotage>[0], string][] = [
    ["the run tracker", RunTracker, "start"],
    ["the dispatcher", Dispatcher, "start"],
    ["the pull request follower", PullRequestFollower, "start"],
    ["the scheduler", Scheduler, "start"],
    ["the issue sync", SyncService, "start"],
  ];

  async function update(world: World, step: Parameters<typeof sabotage>[0], method: string, n = 1) {
    const node = await Node.make({ migrates: true, ...world });
    await node.start();
    const { run, agent } = await node.workingRun();
    const count = sabotage(step, method, n, () => node.started.at(-1) === NEW);
    expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
    await node.switched();
    expect(count.failed).toBeGreaterThan(0);
    return { node, run, agent };
  }

  test.each(before)("%s, for good: it is rolled back", async (_, step, method) => {
    const { node, run, agent } = await update({ withinMs: 1500 }, step, method, Infinity);
    expect(node.started).toEqual([OLD, NEW, OLD]);
    expect(await node.update()).toMatchObject({
      state: "idle",
      failed: [NEW],
      last: { result: "rolled_back" },
    });
    expect(await Bun.file(join(node.dataDir, "migrated.txt")).exists()).toBe(false);
    expect(await patch(node)).toBe(200);
    await expectReconciled(node, run, agent);
  });

  test.each(before)("%s, once: it is tried again", async (_, step, method) => {
    const { node, run, agent } = await update({}, step, method);
    expect(node.started).toEqual([OLD, NEW]);
    expect(await node.update()).toMatchObject({ state: "idle", last: { result: "updated" } });
    expect(await patch(node)).toBe(200);
    await expectReconciled(node, run, agent);
  });

  test.each(after)(
    "%s: changes are taken, health names it, and it starts later",
    async (_, step, method) => {
      const { node, run, agent } = await update({}, step, method);
      expect(node.started).toEqual([OLD, NEW]);
      const { body } = await node.api<Health>("GET", "/v1/health");
      expect(body).toMatchObject({
        status: "degraded",
        update: { last: { result: "updated" } },
        problems: { stopped_parts: [{ message: "sabotaged start" }] },
      });
      expect(await patch(node)).toBe(200);
      const problems = async () =>
        (await node.api<Health>("GET", "/v1/health")).body.problems.stopped_parts;
      for (let i = 0; i < 200 && (await problems()) !== undefined; i++) await Bun.sleep(10);
      expect(await problems()).toBeUndefined();
      await expectReconciled(node, run, agent);
    },
  );
});

test("without a migration, work that doesn't start ends the new engine: it is rolled back", async () => {
  const node = await Node.make();
  await node.start();
  const { run, agent } = await node.workingRun();
  sabotage(Scheduler, "start", Infinity, () => node.started.at(-1) === NEW);
  expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
  await node.switched();
  expect(node.started).toEqual([OLD, NEW, OLD]);
  expect(await node.update()).toMatchObject({ last: { result: "rolled_back" } });
  expect((await node.update()).last?.reason).toContain("sabotaged start");
  expect(await patch(node)).toBe(200);
  await expectReconciled(node, run, agent);
});

test("a new engine that isn't healthy, its script gone, goes back by itself", async () => {
  const node = await Node.make({ migrates: true, unhealthy: true, scriptDies: true });
  await node.start();
  const { run, agent } = await node.workingRun();
  expect((await node.api("POST", "/v1/engine/update")).status).toBe(202);
  await waitFor(() => node.scripts === 2, "the plain start script");
  await node.scriptDone;
  // Not in the terminal that such a start ends first.
  expect(node.runtime.callsOf("start").at(-1)?.options.name).toBe("board-update-back");
  expect(node.started).toEqual([OLD, NEW, OLD]);
  expect(await node.update()).toMatchObject({ failed: [NEW], last: { result: "rolled_back" } });
  expect(await patch(node)).toBe(200);
  await expectReconciled(node, run, agent);
});
