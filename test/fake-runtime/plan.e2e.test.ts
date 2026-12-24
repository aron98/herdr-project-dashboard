/**
 * End to end (M8.1): the engine as `board-engine` starts it, with the fake
 * runtime in place of herdr-core. The person runs `board plan`; the engine
 * starts a planner in a worktree of its own (§9.1); the planner writes
 * `draft.json` and runs `board draft submit` with its run token; the draft
 * shows in the inbox, and `board draft accept` turns it into an epic with
 * stories and tasks and their dependencies.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main as board } from "../../packages/cli/main.ts";
import { defaultConfigDir, startEngine } from "../../packages/engine/main.ts";
import type { Topology } from "../../packages/engine/nodes/topology.ts";
import { removeDir, tempDir } from "../../packages/engine/store/test-support.test-helpers.ts";
import { FakeRuntime, type FakeTerminal } from "./runtime.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const DRAFT = {
  tickets: [
    {
      ref: "pulse",
      type: "epic",
      title: "Pulse drawer",
      body: "The drawer.",
      children: [
        {
          ref: "rows",
          type: "story",
          title: "One row per project",
          body: "## Acceptance criteria\n\n- [ ] One row per project\n",
          children: [
            { ref: "api", type: "task", title: "Pulse endpoint", body: "" },
            { ref: "view", type: "task", title: "Row view", body: "", depends_on: ["api"] },
          ],
        },
        {
          ref: "badge",
          type: "story",
          title: "Dock badge",
          body: "",
          depends_on: ["rows"],
          children: [{ ref: "count", type: "task", title: "Count", body: "" }],
        },
      ],
    },
  ],
};

test("a prompt becomes an accepted epic with stories, tasks and dependencies", async () => {
  const home = await tempDir();
  cleanups.push(() => removeDir(home));
  const configDir = defaultConfigDir(home);
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.toml"),
    [
      'data_dir = "~/data"',
      "[agents.planner]",
      'argv = ["fake-planner"]',
      "[nodes.self]",
      'roles = ["control", "worker"]',
      "",
    ].join("\n"),
  );
  const project = join(home, "data/projects/dash");
  await mkdir(join(project, "tickets"), { recursive: true });
  await writeFile(
    join(project, "project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n',
  );

  // The planner's folder: where it writes draft.json and runs `board`.
  const workdir = await tempDir();
  cleanups.push(() => removeDir(workdir));
  const output: string[] = [];
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  const engine = await startEngine({
    update: false,
    home,
    configDir,
    bind: "127.0.0.1:0",
    runtime: (topology: Topology) => {
      const runtime = new FakeRuntime({ topology }).onExec((_node, argv) => {
        if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
        return {};
      });
      runtime.program("fake-planner", {
        async start(agent: FakeTerminal) {
          agent.status("working", { app: "fake-planner" });
          await writeFile(join(workdir, "draft.json"), JSON.stringify(DRAFT));
          const code = await board(["draft", "submit", "--file", "draft.json"], {
            env: agent.env,
            cwd: workdir,
            home: "/nonexistent",
            configDir: "/nonexistent/.config/herdr-board",
            out: (text) => output.push(text),
            err: (text) => output.push(text),
          });
          agent.status("idle", { app: "fake-planner" });
          exit(code);
        },
      });
      return runtime;
    },
  });
  cleanups.push(() => engine.stop());

  // The person, with the human token from the config folder.
  const said: string[] = [];
  const person = (argv: string[]) =>
    board(argv, {
      env: { BOARD_URL: engine.server.url.origin },
      home,
      configDir,
      out: (text) => said.push(text),
      err: (text) => said.push(text),
    });
  expect(await person(["plan", "dash", "Build the pulse drawer\n\nWith a Dock badge."])).toBe(0);
  expect(await exited).toBe(0);
  let run = engine.store.runs()[0];
  expect(run).toMatchObject({ kind: "plan", ticket: null, profile: "planner" });
  // The planner rests after submitting: the tracker marks the run submitted (§7.8).
  const deadline = Date.now() + 5000;
  while (engine.store.runs()[0]?.state !== "submitted" && Date.now() < deadline) {
    await Bun.sleep(10);
  }
  run = engine.store.runs()[0];
  expect(run?.state).toBe("submitted");
  const day = (run?.started_at ?? "").slice(0, 10);
  expect(output).toEqual([`Submitted draft ${day}-build-the-pulse-drawer with 6 tickets`]);

  // The draft is in the inbox, titled with the prompt's first line.
  said.length = 0;
  expect(await person(["--json", "inbox"])).toBe(0);
  const { items } = JSON.parse(said[0] as string) as {
    items: { kind: string; draft: string; title: string }[];
  };
  const item = items.find((i) => i.kind === "draft");
  expect(item?.title).toBe("Build the pulse drawer");
  const id = item?.draft as string;
  const file = JSON.parse(await readFile(join(project, `drafts/${id}.json`), "utf8"));
  expect(file).toMatchObject({ id, run: run?.id, tickets: DRAFT.tickets });

  // Accept: an epic with two stories, their tasks, and the dependencies.
  said.length = 0;
  expect(await person(["draft", "accept", id])).toBe(0);
  expect(said).toEqual([
    `Accepted draft ${id}: created 6 tickets`,
    "  DASH-1  epic  Pulse drawer",
    "  DASH-2  story  One row per project",
    "  DASH-3  task  Pulse endpoint",
    "  DASH-4  task  Row view",
    "  DASH-5  story  Dock badge",
    "  DASH-6  task  Count",
  ]);
  const tickets = engine.store
    .tickets("dash")
    .sort((a, b) => Number(a.key.slice(5)) - Number(b.key.slice(5)));
  expect(tickets.map((t) => [t.key, t.status, t.parent ?? null, t.depends_on ?? []])).toEqual([
    ["DASH-1", "todo", null, []],
    ["DASH-2", "todo", "DASH-1", []],
    ["DASH-3", "todo", "DASH-2", []],
    ["DASH-4", "todo", "DASH-2", ["DASH-3"]],
    ["DASH-5", "todo", "DASH-1", ["DASH-2"]],
    ["DASH-6", "todo", "DASH-5", []],
  ]);
  expect(engine.store.drafts("dash")).toEqual([]);

  // The tickets are committed as the person's.
  await engine.store.commit();
  const log = Bun.spawnSync([
    "git",
    "-C",
    engine.store.dataDir,
    "log",
    "--format=%B",
  ]).stdout.toString();
  expect(log).toContain("DASH-1: human");
});
