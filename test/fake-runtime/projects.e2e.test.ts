/**
 * End to end (M14.10): pausing and deleting a project (§7.1), through the
 * API of the engine as `board-engine` starts it. The fake runtime plays
 * herdr-core; what it is asked to `exec` on the worker runs for real, in a
 * home folder of its own, on real clones of a local repository.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  Board,
  ChatDetail,
  PauseResult,
  Pulse,
  RemovalPreview,
  RemovalResult,
  Run,
} from "../../packages/core/index.ts";
import { defaultConfigDir, type Engine, startEngine } from "../../packages/engine/main.ts";
import type { Topology } from "../../packages/engine/nodes/topology.ts";
import { removeDir, tempDir } from "../../packages/engine/store/test-support.test-helpers.ts";
import { FakeRuntime } from "./runtime.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One home: the engine's folders, the worker's home and the repositories' origins. */
class Setup {
  engine!: Engine;
  runtime!: FakeRuntime;
  token = "";

  private constructor(readonly home: string) {}

  static async create(projects: Record<string, string[]>): Promise<Setup> {
    const home = await realpath(await tempDir());
    cleanups.push(() => removeDir(home));
    const setup = new Setup(home);
    const configDir = defaultConfigDir(home);
    await mkdir(configDir, { recursive: true });
    await mkdir(setup.worker, { recursive: true });
    await writeFile(
      join(configDir, "config.toml"),
      [
        'data_dir = "~/data"',
        'default_node = "gpu-box"',
        "[agents.implementer]",
        'argv = ["fake-agent"]',
        "[agents.reviewer]",
        'argv = ["fake-agent"]',
        "[agents.planner]",
        'argv = ["fake-agent"]',
        "[nodes.self]",
        'roles = ["control"]',
        '[nodes."gpu-box"]',
        'roles = ["worker"]',
        'engine_url = "http://127.0.0.1:1"',
        "",
      ].join("\n"),
    );
    for (const [slug, tickets] of Object.entries(projects)) {
      await setup.origin(slug);
      const folder = join(home, "data/projects", slug);
      await mkdir(join(folder, "tickets"), { recursive: true });
      await writeFile(
        join(folder, "project.toml"),
        `name = "The ${slug}"\nkey_prefix = "${slug.toUpperCase()}"\nrepo = "${join(home, "origins", slug)}"\nbase_branch = "main"\nmax_agents = 2\n`,
      );
      for (const key of tickets) await setup.ticketFile(slug, key);
    }
    await setup.start();
    return setup;
  }

  get worker(): string {
    return join(this.home, "worker");
  }

  get data(): string {
    return join(this.home, "data");
  }

  worktree(slug: string, key: string): string {
    return join(this.worker, ".herdr-board/worktrees", slug, key);
  }

  async ticketFile(slug: string, key: string): Promise<void> {
    await writeFile(
      join(this.data, "projects", slug, "tickets", `${key}.md`),
      [
        "---",
        `key: ${key}`,
        "type: task",
        `title: Ticket ${key}`,
        "status: refined",
        "created: 2026-11-30T10:00:00Z",
        "updated: 2026-11-30T10:00:00Z",
        "---",
        "",
      ].join("\n"),
    );
  }

  async origin(name: string): Promise<string> {
    const path = join(this.home, "origins", name);
    await mkdir(path, { recursive: true });
    await this.git(path, "init", "--quiet", "--initial-branch=main");
    await writeFile(join(path, "README"), `${name}\n`);
    await this.git(path, "add", ".");
    await this.git(path, "commit", "--quiet", "-m", "First");
    return path;
  }

  /** Starts the engine, as after a restart when it ran before; the worker's terminals stay. */
  async start(): Promise<void> {
    const engine = await startEngine({
      update: false,
      home: this.home,
      configDir: defaultConfigDir(this.home),
      bind: "127.0.0.1:0",
      dispatchInterval: 50,
      tracker: { stopGraceMs: () => 20 },
      runtime: (topology: Topology) => {
        this.runtime ??= new FakeRuntime({ topology })
          .program("fake-agent", { start: (agent) => void agent.status("working") })
          .onExec(async (_node, argv, options) => {
            if (argv.includes("board-node-check")) return {};
            return this.sh(argv, options.cwd);
          });
        return this.runtime;
      },
    });
    this.engine = engine;
    cleanups.push(() => engine.stop());
    this.token = (await readFile(join(defaultConfigDir(this.home), "token"), "utf8")).trim();
  }

  async restart(): Promise<void> {
    await this.engine.stop();
    cleanups.pop();
    await this.start();
  }

  async sh(argv: string[], cwd = this.home) {
    const proc = Bun.spawn(argv, {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: this.worker,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  async git(cwd: string, ...argv: string[]): Promise<string> {
    const { code, stdout, stderr } = await this.sh(["git", ...argv], cwd);
    if (code !== 0) throw new Error(`git ${argv.join(" ")}: ${stderr}`);
    return stdout.trim();
  }

  async call(method: string, path: string, body?: unknown) {
    const response = await fetch(new URL(`/v1${path}`, this.engine.server.url), {
      method,
      headers: { authorization: `Bearer ${this.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }

  async ok<T>(method: string, path: string, body?: unknown): Promise<T> {
    const answer = await this.call(method, path, body);
    if (answer.status >= 300) throw new Error(`${method} ${path}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  }

  runs(slug: string): Run[] {
    return this.engine.store.runs().filter((r) => r.project === slug);
  }

  /** The project's live terminals on the worker. */
  live(slug: string): string[] {
    return this.runtime
      .allTerminals()
      .filter((t) => t.live && t.info.labels["board.project"] === slug)
      .map((t) => t.info.labels["board.ticket"] ?? "");
  }

  async working(slug: string, key: string): Promise<Run> {
    await waitFor(
      () => this.runs(slug).some((r) => r.ticket === key && r.state === "working"),
      `${key} to work`,
    );
    return this.runs(slug).find((r) => r.ticket === key && r.state === "working") as Run;
  }

  /** Long enough for several passes. */
  async passes(): Promise<void> {
    await Bun.sleep(300);
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

describe("pausing (§7.1)", () => {
  test("nothing starts in a paused project, also after a restart, until it is resumed", async () => {
    const s = await Setup.create({ dash: ["DASH-1"], docs: [] });
    await s.working("dash", "DASH-1");

    const answer = await s.ok<PauseResult>("POST", "/projects/dash/pause", { agents: "finish" });
    expect(answer.paused).toMatchObject({ all: false });
    expect(answer.running).toMatchObject([{ ticket: "DASH-1", node: "gpu-box" }]);
    await s.ticketFile("dash", "DASH-2");
    await s.ticketFile("docs", "DOCS-1");
    await s.working("docs", "DOCS-1");
    await s.passes();
    // The agent that ran goes on; the ticket that came waits.
    expect(s.live("dash")).toEqual(["DASH-1"]);
    expect(s.runs("dash")).toHaveLength(1);

    await s.restart();
    await s.passes();
    expect(s.runs("dash")).toHaveLength(1);
    expect(s.live("dash")).toEqual(["DASH-1"]);
    const pulse = await s.ok<Pulse>("GET", "/pulse");
    expect(pulse.rows.find((r) => r.project === "dash")?.paused).toEqual(answer.paused as never);
    expect(pulse.rows.find((r) => r.project === "docs")?.paused).toBeUndefined();
    expect((await s.ok<Board>("GET", "/projects/dash/board")).paused?.all).toBe(false);

    // Neither a plan nor a restart gets past it, and a planning run isn't recorded.
    const plan = await s.call("POST", "/projects/dash/plan", { prompt: "Plan it" });
    expect(plan).toMatchObject({ status: 409, body: { error: { code: "project_paused" } } });

    expect(await s.ok<PauseResult>("POST", "/projects/dash/resume")).toEqual({
      paused: null,
      running: [],
    });
    await s.working("dash", "DASH-2");
  }, 40_000);

  test('"end them now" ends the agents of every project, and their terminals are gone', async () => {
    const s = await Setup.create({ dash: ["DASH-1"], docs: ["DOCS-1"] });
    const run = await s.working("dash", "DASH-1");
    await s.working("docs", "DOCS-1");

    const answer = await s.ok<PauseResult>("POST", "/pause", { agents: "end" });
    expect(answer).toMatchObject({ paused: { all: true }, running: [] });
    expect([...s.live("dash"), ...s.live("docs")]).toEqual([]);
    expect(s.runtime.allTerminals().filter((t) => t.info.labels["board.run"])).toEqual([]);
    expect(s.engine.store.run(run.id)).toMatchObject({
      state: "stopped",
      error: "ended by the person, who paused the project",
    });
    expect((await s.ok<Pulse>("GET", "/pulse")).paused).toBeDefined();

    // One project can't go on alone, and its run can't be restarted.
    const alone = await s.call("POST", "/projects/dash/resume");
    expect(alone).toMatchObject({ status: 409, body: { error: { code: "all_paused" } } });
    const again = await s.call("POST", `/runs/${run.id}/restart`);
    expect(again).toMatchObject({ status: 409, body: { error: { code: "project_paused" } } });

    await s.ok("POST", "/resume");
    await s.ok("POST", `/runs/${run.id}/restart`);
    await s.working("dash", "DASH-1");
  }, 40_000);

  test("an agent on a worker that can't be reached is ended once it is back, also after a restart", async () => {
    const s = await Setup.create({ dash: ["DASH-1"] });
    await s.working("dash", "DASH-1");
    s.runtime.machine("gpu-box", "unreachable");

    const answer = await s.ok<PauseResult>("POST", "/projects/dash/pause", { agents: "end" });
    expect(answer.running).toMatchObject([{ ticket: "DASH-1", node: "gpu-box" }]);
    expect(s.live("dash")).toEqual(["DASH-1"]);
    await s.restart();
    s.runtime.machine("gpu-box", "connected");
    await waitFor(() => s.live("dash").length === 0, "the agent to end");
    await waitFor(() => s.runs("dash")[0]?.state === "stopped", "the run to end");
  }, 40_000);

  test("the person may open a chat while it is paused, which a pause that ends agents ends", async () => {
    const s = await Setup.create({ dash: [] });
    await s.ok("POST", "/projects/dash/pause", {});
    const { chat } = await s.ok<{ chat: { id: string } }>("POST", "/projects/dash/chats", {});
    await waitFor(() => s.runs("dash")[0]?.state === "working", "the chat");
    await s.ok("POST", "/projects/dash/pause", { agents: "end" });
    expect(s.runs("dash")[0]?.ended_at).not.toBeNull();
    expect(s.runtime.allTerminals().filter((t) => t.live)).toEqual([]);
    const read = await s.ok<ChatDetail>("GET", `/chats/${chat.id}`);
    expect(read.chat.open).toBe(false);
  }, 40_000);

  test("while runtime/paused.json can't be read everything counts as paused, and says so", async () => {
    const s = await Setup.create({ dash: ["DASH-1"] });
    await s.working("dash", "DASH-1");
    await s.ok("POST", "/projects/dash/pause", { agents: "finish" });
    await s.engine.stop();
    cleanups.pop();
    const path = join(s.data, "runtime/paused.json");
    await writeFile(path, "{ not json");
    await s.ticketFile("dash", "DASH-2");
    await s.start();
    await s.passes();
    expect(s.runs("dash").map((r) => r.ticket)).toEqual(["DASH-1"]);
    expect(s.engine.store.problems().map((p) => p.path)).toContain("runtime/paused.json");
    expect(await s.call("POST", "/resume", {})).toMatchObject({
      status: 409,
      body: { error: { code: "invalid_file" } },
    });
    expect(await readFile(path, "utf8")).toBe("{ not json");
  }, 60_000);
});

describe("deleting a project (§7.1)", () => {
  /** A project whose DASH-1 has a commit and a change in its worktree, and whose DASH-2 just works. */
  async function withWork(): Promise<Setup> {
    const s = await Setup.create({ dash: ["DASH-1", "DASH-2"], docs: ["DOCS-1"] });
    await s.working("dash", "DASH-1");
    await s.working("dash", "DASH-2");
    await s.working("docs", "DOCS-1");
    const worktree = s.worktree("dash", "DASH-1");
    await writeFile(join(worktree, "feature"), "new\n");
    await s.git(worktree, "add", ".");
    await s.git(worktree, "commit", "--quiet", "-m", "Add the feature");
    await writeFile(join(worktree, "draft"), "not committed\n");
    return s;
  }

  test("names what it holds first, needs the name and what was shown, and leaves nothing behind but the branches", async () => {
    const s = await withWork();
    await s.ok("POST", "/projects/dash/schedules", {
      id: "nightly",
      cron: "0 3 * * *",
      spawn_into: "refined",
      template: { type: "task", title: "Look after it" },
      body: "",
    });
    const shown = await s.ok<RemovalPreview>("GET", "/projects/dash/removal");
    expect(shown).toMatchObject({
      name: "The dash",
      tickets: 2,
      open_tickets: 2,
      schedules: 1,
      unmerged: [
        {
          node: "gpu-box",
          ticket: "DASH-1",
          branch: "board/DASH-1",
          commits: 1,
          uncommitted: 1,
          worktree: s.worktree("dash", "DASH-1"),
        },
      ],
      unknown_nodes: [],
    });
    expect(shown.runs.map((r) => r.ticket).sort()).toEqual(["DASH-1", "DASH-2"]);
    expect(shown.worktrees).toHaveLength(2);

    const wrong = await s.call("DELETE", "/projects/dash", { name: "docs", seen: shown.seen });
    expect(wrong).toMatchObject({ status: 400, body: { error: { code: "wrong_name" } } });
    const unseen = await s.call("DELETE", "/projects/dash", { name: "The dash" });
    expect(unseen).toMatchObject({
      status: 409,
      body: {
        error: { code: "confirmation_required", details: { preview: { seen: shown.seen } } },
      },
    });
    expect(s.engine.store.project("dash")).toBeDefined();
    expect(s.live("dash").sort()).toEqual(["DASH-1", "DASH-2"]);

    const gone = await s.ok<RemovalResult>("DELETE", "/projects/dash", {
      name: "The dash",
      seen: shown.seen,
    });
    expect(gone).toMatchObject({ project: "dash", waiting_nodes: [], closed_pull_requests: [] });

    const { store } = s.engine;
    expect(store.project("dash")).toBeUndefined();
    expect(s.runs("dash")).toEqual([]);
    expect(s.live("dash")).toEqual([]);
    expect(s.live("docs")).toEqual(["DOCS-1"]);
    expect(existsSync(join(s.data, "projects/dash"))).toBe(false);
    expect(existsSync(join(s.worker, ".herdr-board/worktrees/dash"))).toBe(false);
    expect(existsSync(s.worktree("docs", "DOCS-1"))).toBe(true);
    // Nothing in runtime/ names it any more.
    for (const name of await readdir(join(s.data, "runtime"))) {
      const text = await readFile(join(s.data, "runtime", name), "utf8").catch(() => "");
      if (name !== "attach.jsonl")
        expect({ name, found: text.includes('"dash"') }).toEqual({ name, found: false });
    }
    // The clone and the branch with its commit stay.
    const clone = join(s.worker, ".herdr-board/repos/dash");
    const branches = await s.git(clone, "branch", "--list", "board/*", "--format=%(refname:short)");
    expect(branches.split("\n")).toContain("board/DASH-1");
    expect(await s.git(clone, "log", "-1", "--format=%s", "board/DASH-1")).toBe("Add the feature");

    // One commit, which takes the folder away.
    const log = await s.git(s.data, "log", "--format=%s", `${gone.commit}..HEAD`);
    expect(log.split("\n").filter((l) => l.includes("dash"))).toEqual(["Delete project dash"]);

    // The command of the answer puts the folder back, and it is a project again.
    await s.git(s.home, ...gone.restore.split(" ").slice(1));
    await waitFor(() => store.project("dash") !== undefined, "the project to be back");
    expect(
      store
        .tickets("dash")
        .map((t) => t.key)
        .sort(),
    ).toEqual(["DASH-1", "DASH-2"]);
  }, 60_000);

  test("a worker that can't be reached is cleaned up when it is back, also after a restart", async () => {
    const s = await withWork();
    s.runtime.machine("gpu-box", "unreachable");
    const shown = await s.ok<RemovalPreview>("GET", "/projects/dash/removal");
    expect(shown.unknown_nodes).toEqual(["gpu-box"]);
    const gone = await s.ok<RemovalResult>("DELETE", "/projects/dash", {
      name: "dash",
      seen: shown.seen,
    });
    expect(gone.waiting_nodes).toEqual(["gpu-box"]);
    expect(s.engine.store.project("dash")).toBeUndefined();
    expect(s.live("dash")).toHaveLength(2);

    await s.restart();
    s.runtime.machine("gpu-box", "connected");
    await waitFor(() => s.live("dash").length === 0, "its terminals to go");
    await waitFor(() => !existsSync(s.worktree("dash", "DASH-1")), "its worktrees to go");
    await waitFor(() => s.engine.store.removals.all().length === 0, "the clean-up to end");
    expect(s.live("docs")).toEqual(["DOCS-1"]);
  }, 60_000);

  test("a project added later with its slug and key prefix doesn't meet what is left of it", async () => {
    const s = await withWork();
    await s.ok("POST", "/projects/dash/pause", {});
    const shown = await s.ok<RemovalPreview>("GET", "/projects/dash/removal");
    await s.ok("DELETE", "/projects/dash", { name: "dash", seen: shown.seen });
    const other = await s.origin("other");
    await s.ok("POST", "/projects", {
      slug: "dash",
      name: "Another",
      key_prefix: "DASH",
      repo: other,
      base_branch: "main",
    });
    const { store } = s.engine;
    expect(store.pauseOf("dash")).toBeUndefined();
    const created = await s.ok<{ ticket: { key: string } }>("POST", "/projects/dash/tickets", {
      type: "task",
      title: "Start again",
      status: "refined",
    });
    // Its numbers go on, so it has neither the old branch nor an old pull request.
    expect(created.ticket.key).toBe("DASH-3");
    if (store.ticket("dash", "DASH-3")?.status !== "refined") {
      await store.updateTicket("dash", "DASH-3", (t) => ({ ...t, status: "refined" }), "human");
    }
    const run = await s.working("dash", "DASH-3");
    const worktree = s.worktree("dash", "DASH-3");
    expect(run.worktree).toBe(worktree);
    expect(await readFile(join(worktree, "README"), "utf8")).toBe("other\n");
    // The old clone, with the work that isn't merged, was only renamed.
    const old = join(s.worker, ".herdr-board/repos/dash.old-1");
    expect(await s.git(old, "log", "-1", "--format=%s", "board/DASH-1")).toBe("Add the feature");
  }, 60_000);

  test("a deletion the engine's stop cut short is finished at the next start", async () => {
    const s = await withWork();
    const runs = s.runs("dash").map(({ id, node, worktree }) => ({ id, node, worktree }));
    await s.engine.stop();
    cleanups.pop();
    const before = await s.git(s.data, "rev-parse", "HEAD");
    await writeFile(
      join(s.data, "runtime/removals.json"),
      JSON.stringify([
        {
          project: "dash",
          key_prefix: "DASH",
          at: "2026-12-01T08:00:00Z",
          stage: "removing",
          before,
          runs,
        },
      ]),
    );
    await s.start();
    await waitFor(() => s.engine.store.removals.all().length === 0, "the deletion to end");
    expect(s.engine.store.project("dash")).toBeUndefined();
    expect(s.runs("dash")).toEqual([]);
    expect(s.live("dash")).toEqual([]);
    expect(existsSync(join(s.data, "projects/dash"))).toBe(false);
    expect(existsSync(s.worktree("dash", "DASH-1"))).toBe(false);
    expect(await s.git(s.data, "log", "-1", "--format=%s", "--", "projects/dash")).toBe(
      "Delete project dash",
    );
    expect(s.live("docs")).toEqual(["DOCS-1"]);
  }, 60_000);
});
