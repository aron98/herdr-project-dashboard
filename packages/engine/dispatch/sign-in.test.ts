/**
 * Agents that are signed out on a node (§7.8), with a temporary data folder,
 * the fake runtime, the run tracker and the dispatcher: what the inbox says,
 * and that no new run starts there until the login works again.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type GlobalConfig, GlobalConfigSchema, type Run } from "@herdr-board/core";
import { type ExecHandler, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { ENGINE_VERSION } from "../api/version.ts";
import { NodesService, READINESS_CHECK } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { cancelRun } from "./actions.ts";
import { Dispatcher } from "./dispatcher.ts";
import { checkSignIn, signInCheckDue } from "./sign-in.ts";
import { RunTracker } from "./tracker.ts";

const topology = Topology.fromConfig({});
const START = Date.parse("2026-12-20T12:00:00Z");
const REASON = "claude on self is signed out: sign in there (run claude, then /login)";
const NOTICE = "agent signed out: claude on self";
const RULE = "─".repeat(40);
const SIGN_IN = `❯ Do it.\n\n∷ Login expired · Sign in again to continue\n\n${RULE}\n  Login\n\n  Your login expired. Sign in again to continue.\n\n  Select login method:\n\n  ❯ 1. Claude account\n\n  esc to cancel\n`;
const TIME_LIMIT = `❯ Do it.\n\n∷ Login reached its time limit · Please run /login\n\n${RULE}\n❯ \n${RULE}\n`;

let dir: string;
let configDir: string;
let store: Store;
let runtime: FakeRuntime;
let nodes: NodesService;
let dispatcher: Dispatcher;
let tracker: RunTracker;
let clock: number;
let graceMs: number;
/** What `board nodes check` says of claude's login on the node; nothing by an older `board`. */
let login: { state: string; changed_at?: string } | undefined;

beforeEach(async () => {
  dir = await tempDir();
  configDir = await tempDir();
  clock = START;
  graceMs = 120_000;
  login = { state: "unknown" };
});
afterEach(async () => {
  await tracker?.stop();
  await store?.close();
  await removeDir(dir);
  await removeDir(configDir);
});

const at = (ms: number) => new Date(START + ms).toISOString();
const now = () => new Date(clock);

const answers: ExecHandler = (_node, argv) => {
  if (argv.includes(READINESS_CHECK)) {
    const findings = login ? [{ check: "login claude", ok: true, message: "m", login }] : [];
    return {
      stdout: `board_version=${ENGINE_VERSION}\nagent_check=${JSON.stringify({ findings })}\n`,
    };
  }
  const line = argv.join(" ");
  if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
  if (line.includes("^{commit}")) return { stdout: "9e8d7b6\n" };
  if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
  if (line.includes("rev-parse --verify")) return { code: 1 };
  return {};
};

async function open(keys: string[], global: GlobalConfig = {}): Promise<void> {
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
  );
  for (const key of keys) {
    await writeFile(
      join(dir, `projects/dash/tickets/${key}.md`),
      `---\nkey: ${key}\ntype: task\ntitle: Ticket ${key}\nstatus: refined\ncreated: 2026-11-30T10:00:00Z\nupdated: 2026-11-30T10:00:00Z\n---\nDo it.\n`,
    );
  }
  store = await Store.open({ dataDir: dir, global, watch: false });
  runtime = new FakeRuntime({ topology }).onExec(answers);
  nodes = new NodesService(topology, runtime, {
    now,
    lookAgain: (node, last) => signInCheckDue(store, topology, { node, ...last }, now()),
  });
  dispatcher = new Dispatcher({
    store,
    runtime,
    nodes,
    configDir,
    engineUrl: "http://127.0.0.1:7317",
    now,
    onError: () => {},
    delivery: { timeoutMs: 200 },
  });
  tracker = new RunTracker({
    store,
    runtime,
    topology,
    now,
    reconnectMs: 5,
    signInAgainMs: 20,
    stopGraceMs: () => graceMs,
    onError: () => {},
    signInCheck: (run, terminal) => checkSignIn({ store, runtime, now }, run, terminal),
  });
  await tracker.start();
}

/** A pass of the dispatcher after a new node check, a minute on. */
async function pass(): Promise<string[]> {
  clock += 60_000;
  await nodes.check();
  return (await dispatcher.pass()).map((r) => r.run.ticket as string);
}

async function settle(): Promise<void> {
  await runtime.settle();
  await tracker.idle();
}

const runOf = (key: string) => store.runs().findLast((r) => r.ticket === key) as Run;
const items = () => inboxItems(store, now()).map((i) => [i.kind, i.ticket, i.reason]);

/** A ticket made later, ready for a run. */
async function addTicket(key: string): Promise<void> {
  const first = store.ticket("dash", "DASH-1");
  if (!first) throw new Error("no DASH-1");
  await store.createTicket("dash", () => ({ ...first, key, status: "refined" }), "human");
}

/** Starts DASH-1's run, whose agent then shows `screen` with `status`; DASH-2 becomes ready. */
async function stopsAt(screen: string, status: string): Promise<Run> {
  expect(await pass()).toEqual(["DASH-1"]);
  const terminal = agent("DASH-1");
  terminal.status("working");
  terminal.print(screen);
  terminal.status(status);
  await settle();
  await addTicket("DASH-2");
  return runOf("DASH-1");
}

const agent = (key: string) => runtime.terminal(runOf(key).terminal as string);

describe("a run at its agent's sign-in screen", () => {
  test("its agent_blocked item names the worker and what to do; nothing else starts there", async () => {
    await open(["DASH-1"]);
    const run = await stopsAt(SIGN_IN, "blocked");
    expect(run).toMatchObject({ state: "blocked", sign_in: { agent: "claude", at: at(60_000) } });
    expect(items()).toEqual([["agent_blocked", "DASH-1", REASON]]);
    expect(await pass()).toEqual([]);
    // The run's own item says it: DASH-2 raises none.
    expect(items()).toEqual([["agent_blocked", "DASH-1", REASON]]);
  });

  test("a question of the agent is none, and holds nothing back", async () => {
    await open(["DASH-1"]);
    await stopsAt("● Which database?\n", "blocked");
    expect(items()).toEqual([["agent_blocked", "DASH-1", undefined]]);
    expect(await pass()).toEqual(["DASH-2"]);
  });

  test("a screen drawn just after the agent became blocked is seen by a second look", async () => {
    await open(["DASH-1"]);
    await stopsAt("", "blocked");
    agent("DASH-1").print(SIGN_IN);
    await Bun.sleep(60);
    await settle();
    expect(items()).toEqual([["agent_blocked", "DASH-1", REASON]]);
  });

  test("once the person answers it, runs start again", async () => {
    await open(["DASH-1"]);
    await stopsAt(SIGN_IN, "blocked");
    agent("DASH-1").status("working");
    await settle();
    expect(runOf("DASH-1").sign_in).toBeUndefined();
    expect(await pass()).toEqual(["DASH-2"]);
  });

  test("a check that finds a login stored since frees the worker, an older one doesn't", async () => {
    await open(["DASH-1"]);
    await stopsAt(SIGN_IN, "blocked");
    login = { state: "valid", changed_at: at(-60_000) };
    expect(await pass()).toEqual([]);
    login = { state: "valid", changed_at: at(130_000) };
    expect(await pass()).toEqual(["DASH-2"]);
  });

  test("cancelled, it holds nothing any more: the check decides, and a waiting ticket says why", async () => {
    await open(["DASH-1"]);
    const run = await stopsAt(SIGN_IN, "blocked");
    await cancelRun({ store, runtime, now }, run);
    login = { state: "expired" };
    expect(await pass()).toEqual([]);
    expect(items()).toContainEqual(["agent_stopped", "DASH-2", NOTICE]);
    login = { state: "unknown" };
    expect(await pass()).toContain("DASH-2");
    expect(items()).toEqual([]);
  });

  test("a login that expires again long after is reported again", async () => {
    await open(["DASH-1"]);
    const run = await stopsAt(SIGN_IN, "blocked");
    await cancelRun({ store, runtime, now }, run);
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "done" }), "human");
    login = { state: "valid", changed_at: at(130_000) };
    expect(await pass()).toEqual(["DASH-2"]);
    clock += 30 * 24 * 3_600_000;
    await addTicket("DASH-3");
    login = { state: "expired", changed_at: at(130_000) };
    expect(await pass()).toEqual([]);
    expect(items()).toEqual([["agent_stopped", "DASH-3", NOTICE]]);
  });

  test("restarted, it frees the worker, though the check finds no login", async () => {
    graceMs = 20;
    login = { state: "none" };
    await open(["DASH-1"]);
    await stopsAt(TIME_LIMIT, "idle");
    await Bun.sleep(60);
    await settle();
    expect(await pass()).toEqual([]);
    expect((await dispatcher.restart(runOf("DASH-1"))).started).toBe(true);
    agent("DASH-1").status("working");
    await settle();
    clock += 3_600_000;
    expect(await pass()).toEqual(["DASH-2"]);
  });

  test("a later run with its login that works frees the worker, while its item is open", async () => {
    login = { state: "none" };
    await open(["DASH-1", "DASH-2"]);
    expect(await pass()).toEqual(["DASH-1", "DASH-2"]);
    for (const key of ["DASH-1", "DASH-2"]) agent(key).print(SIGN_IN).status("blocked");
    await settle();
    await addTicket("DASH-3");
    expect(await pass()).toEqual([]);
    expect((await dispatcher.restart(runOf("DASH-1"))).started).toBe(true);
    // Not yet: it may stop at the same screen.
    agent("DASH-1").status("working");
    await settle();
    expect(await pass()).toEqual([]);
    clock += 120_000;
    expect(items()).toEqual([["agent_blocked", "DASH-2", REASON]]);
    expect(await pass()).toEqual(["DASH-3"]);
  });

  test("one whose terminal ended there says so too", async () => {
    await open(["DASH-1"]);
    await stopsAt(SIGN_IN, "blocked");
    agent("DASH-1").exit(1);
    await settle();
    expect(runOf("DASH-1").state).toBe("failed");
    expect(items()).toEqual([["agent_stopped", "DASH-1", REASON]]);
    expect(await pass()).toEqual([]);
  });

  test("resting there, its item is open before the stop grace is over", async () => {
    await open(["DASH-1"]);
    await stopsAt(TIME_LIMIT, "idle");
    expect(runOf("DASH-1").state).toBe("working");
    expect(items()).toEqual([["agent_blocked", "DASH-1", REASON]]);
    expect(await pass()).toEqual([]);
  });

  test("an agent that rests at its refusal stops, and its item says why; it goes on holding", async () => {
    graceMs = 20;
    await open(["DASH-1"]);
    await stopsAt(TIME_LIMIT, "idle");
    await Bun.sleep(60);
    await settle();
    expect(runOf("DASH-1").state).toBe("stopped");
    expect(items()).toEqual([["agent_stopped", "DASH-1", REASON]]);
    // Whether the login works can't be told, and nobody dealt with the run.
    expect(await pass()).toEqual([]);
    expect(await pass()).toEqual([]);
    // The person's restart is their answer.
    const restarted = await dispatcher.restart(runOf("DASH-1"));
    expect(restarted.started).toBe(true);
    expect(await pass()).toEqual(["DASH-2"]);
  });
});

describe("a login the node check found expired", () => {
  test("holds new runs, says so once per ticket, and ends with the next check", async () => {
    await open(["DASH-1"]);
    login = { state: "expired" };
    expect(await pass()).toEqual([]);
    expect(await pass()).toEqual([]);
    expect(items()).toEqual([["agent_stopped", "DASH-1", NOTICE]]);
    login = { state: "valid", changed_at: at(0) };
    expect(await pass()).toEqual(["DASH-1"]);
    expect(items()).toEqual([]);
  });

  test("a login not found is a guess, and an older board says nothing: neither holds a run", async () => {
    await open(["DASH-1"]);
    login = { state: "none" };
    expect(await pass()).toEqual(["DASH-1"]);
    await addTicket("DASH-2");
    login = undefined;
    expect(await pass()).toEqual(["DASH-2"]);
  });

  test("a planning run and a restart are refused, unless a new check finds a login", async () => {
    await open(["DASH-1"]);
    await stopsAt(SIGN_IN, "blocked");
    login = { state: "expired" };
    await pass();
    const project = store.project("dash");
    if (!project) throw new Error("no project");
    expect(dispatcher.plan(project, "Plan it")).rejects.toMatchObject({
      code: "node_unavailable",
      message: `can't start a planning run: ${REASON}`,
    });
    expect(dispatcher.restart(runOf("DASH-1"))).rejects.toMatchObject({ code: "agent_signed_out" });
    await settle();
    expect(runOf("DASH-1").state).toBe("blocked");
    // Signed in since the last check: the restart looks again.
    login = { state: "valid", changed_at: at(600_000) };
    expect((await dispatcher.restart(runOf("DASH-1"))).started).toBe(true);
  });

  test("an account with a login of its own isn't the node's", async () => {
    const pool = (env: object) =>
      GlobalConfigSchema.parse({
        accounts: {
          company: { provider: "anthropic", kind: "subscription", harness: "claude", ...env },
        },
        pool: { order: ["company"] },
        tiers: {
          light: { anthropic: { model: "claude-haiku-5-5" } },
          standard: { anthropic: { model: "claude-sonnet-5-5" } },
          strong: { anthropic: { model: "claude-opus-5-5" } },
        },
      });
    await open(["DASH-1"], pool({ env: { CLAUDE_CONFIG_DIR: "~/.claude-company" } }));
    login = { state: "expired" };
    const run = await stopsAt(SIGN_IN, "blocked");
    expect(run.sign_in).toMatchObject({ agent: "claude", account: "company" });
    expect(items()[0]?.[2]).toContain("claude on self (account company) is signed out");
    expect(await pass()).toEqual([]);
  });
});

test("a dismissed dialog leaves it signed out; one that led to a login doesn't", async () => {
  await open(["DASH-1"]);
  await stopsAt(SIGN_IN, "blocked");
  const terminal = agent("DASH-1");
  terminal.print(TIME_LIMIT).status("idle");
  await settle();
  expect(runOf("DASH-1").sign_in).toBeDefined();
  terminal.status("blocked").print("∷ Login successful\n").status("idle");
  await settle();
  expect(runOf("DASH-1").sign_in).toBeUndefined();
});
