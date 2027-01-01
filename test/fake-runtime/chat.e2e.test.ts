/**
 * End to end (M18.2): the engine as `board-engine` starts it, with the fake
 * runtime in place of herdr-core and a scripted agent that uses `board` with
 * its run token, as a real one does (§9.3). The person talks to the project's
 * chat with `board chat dash`; it answers from the board's data, and what it
 * proposes becomes a draft the person accepts.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CliContext } from "../../packages/cli/context.ts";
import { main as board } from "../../packages/cli/main.ts";
import { defaultConfigDir, startEngine } from "../../packages/engine/main.ts";
import type { Topology } from "../../packages/engine/nodes/topology.ts";
import { removeDir, tempDir } from "../../packages/engine/store/test-support.test-helpers.ts";
import { FakeRuntime, type FakeTerminal } from "./runtime.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ticket = (key: string, title: string, more: string[]) =>
  [
    "---",
    `key: ${key}`,
    "type: task",
    `title: ${title}`,
    ...more,
    "created: 2026-11-30T10:00:00Z",
    "updated: 2026-11-30T10:00:00Z",
    "---",
    "",
  ].join("\n");

test("a chat answers from the project's data, and its proposal becomes a draft", async () => {
  const home = await tempDir();
  cleanups.push(() => removeDir(home));
  const configDir = defaultConfigDir(home);
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.toml"),
    [
      'data_dir = "~/data"',
      "[agents.chat]",
      'argv = ["fake-chat"]',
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
  await writeFile(
    join(project, "tickets/DASH-1.md"),
    ticket("DASH-1", "Parser", ["status: human_review"]),
  );
  await writeFile(
    join(project, "tickets/DASH-2.md"),
    ticket("DASH-2", "Importer", ["status: refined", "depends_on: [DASH-1]"]),
  );

  const workdir = await tempDir();
  cleanups.push(() => removeDir(workdir));

  /** The scripted agent: it looks things up and answers, with nothing but `board`. */
  const refused: string[] = [];
  const agentBoard = async (agent: FakeTerminal, argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await board(argv, {
      env: agent.env,
      cwd: workdir,
      home: "/nonexistent",
      configDir: "/nonexistent/.config/herdr-board",
      out: (text) => out.push(text),
      err: (text) => err.push(text),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const answer = async (agent: FakeTerminal, text: string) => {
    agent.status("working");
    if (text.includes("stuck")) {
      const shown = await agentBoard(agent, ["--json", "ticket", "show", "DASH-2"]);
      const [waitsFor] = JSON.parse(shown.out).ticket.depends_on as string[];
      const other = await agentBoard(agent, ["--json", "ticket", "show", waitsFor as string]);
      const { status } = JSON.parse(other.out).ticket;
      await agentBoard(agent, ["chat", "reply", `DASH-2 waits for ${waitsFor}, in ${status}.`]);
    } else {
      // It can't change the project, whatever it is asked.
      for (const argv of [
        ["ticket", "move", "DASH-2", "in_progress"],
        ["ticket", "new", "dash", "--title", "Mine"],
      ]) {
        const { code, err } = await agentBoard(agent, argv);
        if (code !== 0) refused.push(err);
      }
      await writeFile(
        join(workdir, "draft.json"),
        JSON.stringify({
          title: "Split the importer",
          tickets: [{ ref: "a", type: "task", title: "Move the reader", body: "Move it." }],
        }),
      );
      const submitted = await agentBoard(agent, ["draft", "submit", "--file", "draft.json"]);
      await agentBoard(agent, ["chat", "reply", submitted.out]);
    }
    agent.status("idle");
  };

  const engine = await startEngine({
    update: false,
    home,
    configDir,
    bind: "127.0.0.1:0",
    runtime: (topology: Topology) => {
      const runtime = new FakeRuntime({ topology }).onExec((_node, argv) =>
        argv.length === 3 && argv[2]?.includes("$HOME") ? { stdout: "/home/dev" } : {},
      );
      runtime.program("fake-chat", {
        start(agent) {
          agent.status("working");
          agent.status("idle");
        },
        send: (agent, text) => {
          // A real agent answers after `send` has returned.
          setTimeout(() => void answer(agent, text), 1);
        },
      });
      return runtime;
    },
  });
  cleanups.push(() => engine.stop());

  const said: string[] = [];
  const seen = async (text: string) => {
    const deadline = Date.now() + 10_000;
    while (!said.some((l) => l.includes(text))) {
      if (Date.now() > deadline) throw new Error(`no "${text}" in:\n${said.join("\n")}`);
      await Bun.sleep(5);
    }
  };
  const person = (argv: string[], more: Partial<CliContext> = {}) =>
    board(argv, {
      env: { BOARD_URL: engine.server.url.origin },
      home,
      configDir,
      out: (text) => said.push(text),
      err: (text) => said.push(text),
      ...more,
    });
  const code = await person(["chat", "dash"], {
    chatInput: () => ({
      async *lines() {
        yield "Why is DASH-2 stuck?";
        await seen("chat: DASH-2 waits for DASH-1, in human_review.");
        yield "Move it along, and split the importer.";
        await seen("chat: Submitted draft");
        yield "/end";
      },
      show: (write) => write(),
      close: () => {},
    }),
  });
  expect(code).toBe(0);
  expect(said.at(-1)).toStartWith("board: The chat was ended.");
  expect(refused).toHaveLength(2);
  expect(engine.store.ticket("dash", "DASH-2")?.status).toBe("refined");
  expect(engine.store.tickets("dash")).toHaveLength(2);

  // The proposal is a draft in the inbox, and accepting it makes its ticket.
  const [draft] = engine.store.drafts("dash");
  const id = draft?.id as string;
  expect(id).toEndWith("-chat-split-the-importer");
  said.length = 0;
  expect(await person(["inbox"])).toBe(0);
  expect(said.join("\n")).toContain(id);
  expect(await person(["draft", "accept", id])).toBe(0);
  expect(engine.store.ticket("dash", "DASH-3")?.title).toBe("Move the reader");

  // What was said stays out of the data folder's history.
  await engine.store.commit();
  const log = Bun.spawnSync(["git", "-C", engine.store.dataDir, "log", "-p"]).stdout.toString();
  expect(log).toContain("Move the reader");
  expect(log).not.toContain("Why is DASH-2 stuck?");
});
