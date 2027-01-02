/** `board attach` (§7.10) against a real engine server with the fake runtime. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeRuntime, type FakeTerminal } from "../../test/fake-runtime/runtime.ts";
import { type EngineServer, startServer } from "../engine/api/server.ts";
import { Store } from "../engine/store/store.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { attachUrl } from "./commands/attach.ts";
import type { AttachTerminal } from "./context.ts";
import { main } from "./main.ts";

const TOKEN = "human-token-0123456789";
const RUN_TOKEN = "run-token-0123456789abcdef";

let dir: string;
let store: Store;
let runtime: FakeRuntime;
let agent: FakeTerminal;
let server: EngineServer;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n',
  );
  await writeFile(
    join(dir, "projects/dash/tickets/DASH-1.md"),
    "---\nkey: DASH-1\ntype: task\ntitle: One\nstatus: in_progress\ncreated: 2026-11-30T10:00:00Z\nupdated: 2026-11-30T10:00:00Z\n---\n",
  );
  store = await Store.open({ dataDir: dir, watch: false });
  runtime = new FakeRuntime();
  const info = await runtime.start("self", ["claude"]);
  agent = runtime.terminal(info.address);
  agent.print("Do you want to proceed?");
  const run = {
    kind: "implement" as const,
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "self",
    worktree: null,
    branch: null,
    started_at: "2026-12-01T11:00:00Z",
  };
  await store.writeRun({
    ...run,
    id: "r_old",
    terminal: "t99",
    state: "failed",
    ended_at: "2026-12-01T11:30:00Z",
  });
  await store.writeRun(
    {
      ...run,
      id: "r_1",
      terminal: info.address,
      state: "blocked",
      started_at: "2026-12-01T12:00:00Z",
      ended_at: null,
    },
    { token: RUN_TOKEN },
  );
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    runtime,
    attachLog: () => {},
  });
});
afterEach(async () => {
  await server.stop();
  await store.close();
  await removeDir(dir);
});

function fakeTerminal() {
  const written: string[] = [];
  let input: ((data: Uint8Array) => void) | undefined;
  let resize: (() => void) | undefined;
  let size = { cols: 100, rows: 30 };
  let stopped = false;
  const terminal: AttachTerminal = {
    size: () => size,
    start(onInput, onResize) {
      input = onInput;
      resize = onResize;
      return () => {
        stopped = true;
      };
    },
    write: (data) => void written.push(new TextDecoder().decode(data)),
  };
  return {
    terminal,
    output: () => written.join(""),
    type: (text: string | number[]) =>
      input?.(typeof text === "string" ? new TextEncoder().encode(text) : new Uint8Array(text)),
    resize: (cols: number, rows: number) => {
      size = { cols, rows };
      resize?.();
    },
    started: () => input !== undefined,
    stopped: () => stopped,
  };
}

function cli(token: string, terminal: AttachTerminal) {
  const out: string[] = [];
  const err: string[] = [];
  const options = {
    env: { BOARD_URL: server.url.origin, BOARD_TOKEN: token },
    home: "/nowhere",
    configDir: "/nowhere/.config/herdr-board",
    terminal,
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t),
  };
  return { options, out, err };
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

test("board attach shows the latest run's terminal, types, resizes and detaches on ctrl+\\", async () => {
  const tty = fakeTerminal();
  const t = cli(TOKEN, tty.terminal);
  const exit = main(["attach", "DASH-1"], t.options);
  await until(() => tty.output().includes("Do you want to proceed?"));
  expect(runtime.callsOf("attach")[0]?.options).toMatchObject({ cols: 100, rows: 30 });
  expect(t.err[0]).toContain("Attached to DASH-1 (run r_1, t1)");

  agent.print("\nthinking…");
  await until(() => tty.output().endsWith("thinking…"));
  tty.type("1\r");
  tty.resize(120, 40);
  await until(() => agent.typed.length === 1 && agent.resizes.length === 1);
  tty.type([0x79, 0x1c]); // "y", then ctrl+\
  expect(await exit).toBe(0);
  expect(agent.typed).toEqual(["1\r", "y"]);
  expect(agent.resizes).toEqual([{ cols: 120, rows: 40 }]);
  expect(tty.stopped()).toBe(true);
  expect(t.err.at(-1)).toContain("Detached");
  expect(agent.live).toBe(true);
});

test("board attach sends a long paste in messages the engine takes (§13.2)", async () => {
  const tty = fakeTerminal();
  const t = cli(TOKEN, tty.terminal);
  const exit = main(["attach", "DASH-1"], t.options);
  await until(tty.started);
  const paste = "p".repeat(10_000);
  tty.type(paste);
  await until(() => agent.typed.join("").length === paste.length);
  expect(agent.typed.join("")).toBe(paste);
  tty.type([0x1c]);
  expect(await exit).toBe(0);
});

test("board attach ends when the agent's terminal does", async () => {
  const tty = fakeTerminal();
  const t = cli(TOKEN, tty.terminal);
  const exit = main(["attach", "DASH-1"], t.options);
  await until(tty.started);
  agent.exit(0);
  expect(await exit).toBe(0);
  expect(t.err.at(-1)).toContain("the terminal ended");
});

test("board attach with a run token is refused (§7.10)", async () => {
  const tty = fakeTerminal();
  const t = cli(RUN_TOKEN, tty.terminal);
  // Listing the ticket's runs is for the human token too.
  expect(await main(["attach", "DASH-1"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("run_token_refused");
  expect(runtime.callsOf("attach")).toEqual([]);
});

test("board attach --run picks a run; a run without a live terminal is refused", async () => {
  const tty = fakeTerminal();
  const t = cli(TOKEN, tty.terminal);
  expect(await main(["attach", "DASH-1", "--run", "r_old"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("can't attach to run r_old");
  expect(tty.started()).toBe(false);
  expect(await main(["attach", "DASH-1", "--run", "r_nope"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("DASH-1 has no run r_nope");
});

test("board attach finds a run whose agent rests behind a later one that ended (§7.8)", async () => {
  await store.updateRun("r_1", (r) => ({
    ...r,
    state: "stopped",
    rested: true,
    ended_at: "2026-12-01T12:30:00Z",
  }));
  const over = store.run("r_old");
  if (!over) throw new Error("no r_old");
  await store.writeRun({
    ...over,
    id: "r_later",
    started_at: "2026-12-01T13:00:00Z",
    ended_at: "2026-12-01T13:30:00Z",
  });
  const tty = fakeTerminal();
  const t = cli(TOKEN, tty.terminal);
  const exit = main(["attach", "DASH-1"], t.options);
  await until(tty.started);
  expect(t.err[0]).toContain("run r_1");
  tty.type([0x1c]);
  expect(await exit).toBe(0);
});

test("attachUrl uses ws:// for http and wss:// for https", () => {
  expect(attachUrl("http://127.0.0.1:7317", "r_1")).toBe("ws://127.0.0.1:7317/v1/runs/r_1/attach");
  expect(attachUrl("https://homelab.example:7317", "r_1")).toBe(
    "wss://homelab.example:7317/v1/runs/r_1/attach",
  );
});
