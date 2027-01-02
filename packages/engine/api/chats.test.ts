/**
 * Project chats over HTTP (§9.3, §13.2, §13.3), with a temporary data
 * folder, the fake runtime, the tracker, the dispatcher and the chat service
 * wired as the engine does, and a clock the tests move.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ChatDetail,
  type ChatView,
  type Draft,
  type GlobalConfig,
  GlobalConfigSchema,
  type Run,
} from "@herdr-board/core";
import { FakeRuntime, type FakeTerminal } from "../../../test/fake-runtime/runtime.ts";
import { ChatService } from "../dispatch/chats.ts";
import { Dispatcher } from "../dispatch/dispatcher.ts";
import { checkLimit } from "../dispatch/handoff.ts";
import { RunTracker } from "../dispatch/tracker.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { RuntimeError } from "../runtime/types.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { type EngineServer, startServer } from "./server.ts";

const HUMAN = "human-token-0123456789";
const START = new Date("2026-12-01T12:00:00Z");
const MINUTE = 60_000;

let dir = "";
let clock = START;
let store: Store;
let runtime: FakeRuntime;
let dispatcher: Dispatcher;
let tracker: RunTracker;
let chats: ChatService;
let server: EngineServer;
let errors: string[] = [];

const now = () => clock;
const later = (ms: number) => {
  clock = new Date(clock.getTime() + ms);
};

const ticket = (key: string, more: string[] = []) =>
  [
    "---",
    `key: ${key}`,
    "type: task",
    `title: Ticket ${key}`,
    "status: todo",
    ...more,
    "created: 2026-11-30T10:00:00Z",
    "updated: 2026-11-30T10:00:00Z",
    "---",
    "",
  ].join("\n");

async function open(global: GlobalConfig = {}, settings = ""): Promise<void> {
  dir = await tempDir();
  clock = START;
  errors = [];
  for (const [slug, prefix] of [
    ["dash", "DASH"],
    ["other", "OTH"],
  ] as const) {
    await mkdir(join(dir, `projects/${slug}/tickets`), { recursive: true });
    await writeFile(
      join(dir, `projects/${slug}/project.toml`),
      `name = "Project ${slug}"\nkey_prefix = "${prefix}"\nrepo = "git@example.com:example/${slug}.git"\nbase_branch = "main"\n${settings}`,
    );
    await writeFile(join(dir, `projects/${slug}/tickets/${prefix}-1.md`), ticket(`${prefix}-1`));
  }
  await engine({ worktree_root: "/work", agents: { chat: { argv: ["fake-chat"] } }, ...global });
}

/** The engine's parts on the data folder; `on` is the runtime of the engine before. */
async function engine(global: GlobalConfig, on?: FakeRuntime): Promise<void> {
  store = await Store.open({ dataDir: dir, global, watch: false });
  const topology = Topology.fromConfig(global);
  runtime =
    on ??
    new FakeRuntime({ topology }).onExec((_node, argv) =>
      argv.length === 3 && argv[2]?.includes("$HOME") ? { stdout: "/home/dev" } : {},
    );
  const onError = (error: unknown) => void errors.push(String(error));
  dispatcher = new Dispatcher({
    store,
    runtime,
    nodes: new NodesService(topology, runtime, { now }),
    configDir: dir,
    engineUrl: () => server.url.origin,
    now,
    onError,
    onChatRun: (run, delivered) => chats.started(run, delivered),
    delivery: { timeoutMs: 500 },
  });
  chats = new ChatService({ store, runtime, starter: dispatcher, now, onError });
  tracker = new RunTracker({
    store,
    runtime,
    topology,
    now,
    onError,
    reconnectMs: 5,
    onChat: (run, observation) => chats.observe(run, observation),
    limitCheck: async (run, terminal, seen) =>
      (await checkLimit({ store, runtime, now, utcOffset: () => 0 }, run, terminal, seen)) !==
      undefined,
  });
  await tracker.start();
  chats.start();
  server = startServer({
    store,
    humanToken: HUMAN,
    bind: "127.0.0.1:0",
    runtime,
    nodes: new NodesService(topology, runtime, { now }),
    now,
    dispatcher,
    tracker,
    chats,
    onError,
  });
}

async function close(): Promise<void> {
  await dispatcher.stop();
  await chats.stop();
  await tracker.stop();
  await server.stop();
  await store.close();
}

afterEach(async () => {
  if (dir === "") return;
  await close();
  await removeDir(dir);
  dir = "";
});

/** Until nothing is under way any more. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await runtime.settle();
    await tracker.idle();
    await dispatcher.delivered();
    await chats.idle();
  }
}

async function request(method: string, path: string, body?: unknown, token = HUMAN) {
  const response = await fetch(new URL(path, server.url), {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await response.json()) as Record<string, unknown> & {
    error?: { code: string; message: string; details?: Record<string, unknown> };
  };
  return { status: response.status, json, code: json.error?.code };
}

async function ok<T>(method: string, path: string, body?: unknown, token = HUMAN): Promise<T> {
  const { status, json } = await request(method, path, body, token);
  if (status >= 300) throw new Error(`${method} ${path}: ${status} ${JSON.stringify(json)}`);
  return json as T;
}

const detail = (id: string, after = 0) => ok<ChatDetail>("GET", `/v1/chats/${id}?after=${after}`);
/** The messages, each as `from: text`, or the kind of an engine's note. */
const said = async (id: string) =>
  (await detail(id)).messages.map((m) =>
    m.from === "engine" ? `(${m.about?.kind})` : `${m.from}: ${m.text}${m.queued ? " …" : ""}`,
  );

interface Opened {
  id: string;
  chat: ChatView;
  run: Run;
  agent: FakeTerminal;
  token: string;
}

function current(id: string): Omit<Opened, "chat" | "id"> {
  const run = store.runs().findLast((r) => r.chat === id) as Run;
  const start = runtime.callsOf("start").at(-1);
  return {
    run,
    agent: runtime.terminal(run.terminal as string),
    token: start?.options.env?.BOARD_TOKEN as string,
  };
}

async function openChat(message?: string): Promise<Opened> {
  const { chat } = await ok<{ chat: ChatView }>(
    "POST",
    "/v1/projects/dash/chats",
    message === undefined ? {} : { message },
  );
  return { id: chat.id, chat, ...current(chat.id) };
}

const reply = (c: Pick<Opened, "id" | "token">, text: string) =>
  ok("POST", `/v1/chats/${c.id}/replies`, { text }, c.token);

/** The agent works through what it has and rests. */
async function turn(agent: FakeTerminal, during: () => unknown = () => {}): Promise<void> {
  agent.status("working");
  await settle();
  await during();
  agent.status("idle");
  await settle();
}

const DRAFT = (title = "Split the importer") => ({
  title,
  tickets: [{ ref: "a", type: "task", title: "Move the parser", body: "Move it." }],
});

describe("opening a chat", () => {
  test("starts a chat run in a worktree of its own, with its labels and environment", async () => {
    await open();
    const { id, chat, run } = await openChat("Why is DASH-1 stuck?\nTell me.");
    expect(chat).toMatchObject({
      title: "Why is DASH-1 stuck? Tell me.",
      project: "dash",
      open: true,
      agent: "working",
      last_seq: 1,
      queued: [1],
    });
    expect(run).toMatchObject({
      kind: "chat",
      chat: id,
      ticket: null,
      profile: "chat",
      state: "working",
      worktree: `/work/dash/chat-${run.id}`,
      branch: null,
      permissions: { sets: ["readonly"] },
    });
    const start = runtime.callsOf("start")[0];
    expect(start?.options.labels).toEqual({
      "board.run": run.id,
      "board.project": "dash",
      "board.chat": id,
      "herdr.space": "board-dash",
      "herdr.tab": "chat",
    });
    expect(start?.options.env).toMatchObject({ BOARD_TICKET: "", BOARD_CHAT: id });
    expect(start?.argv.at(-1)).toContain("You are the project chat of Project dash.");
    const execs = runtime.callsOf("exec").map((c) => c.argv);
    expect(execs.find((a) => a.includes("--detach"))).toContain("origin/main");
    const file = execs.find((a) => a.includes(".board/chat.md"))?.at(-1);
    // The first message is typed in, so it isn't history.
    expect(file).toContain("(`dash`)");
    expect(file).toContain("This chat has no earlier messages.");
  });

  test("one per project: a second is refused, naming the first", async () => {
    await open();
    const { id } = await openChat();
    const again = await request("POST", "/v1/projects/dash/chats", {});
    expect([again.status, again.code, again.json.error?.details?.chat]).toEqual([
      409,
      "chat_open",
      id,
    ]);
    // Another project has its own.
    expect((await request("POST", "/v1/projects/other/chats", {})).status).toBe(201);
    expect(errors).toEqual([]);
  });

  test("two at once: only one opens", async () => {
    await open();
    const both = await Promise.all([1, 2].map(() => request("POST", "/v1/projects/dash/chats")));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(store.chats.list("dash")).toHaveLength(1);
  });

  test("opens and answers on a full worker of a full project, where planning is refused", async () => {
    const nodes = { self: { roles: ["control", "worker"], max_agents: 1 } } satisfies object;
    await open({ nodes } as GlobalConfig, "max_agents = 1\n");
    await store.writeRun({
      id: "r_other",
      kind: "plan",
      project: "dash",
      ticket: null,
      profile: "planner",
      node: "self",
      terminal: "t99",
      worktree: null,
      branch: null,
      state: "blocked",
      started_at: START.toISOString(),
      ended_at: null,
    });
    const c = await openChat("What is going on?");
    await turn(c.agent);
    expect(c.agent.sent).toEqual(["Message 1 from the person:\nWhat is going on?"]);
    await turn(c.agent, () => reply(c, "A plan waits for you."));
    expect(await said(c.id)).toContain("agent: A plan waits for you.");
    const plan = await request("POST", "/v1/projects/dash/plan", { prompt: "Plan" });
    expect(plan.code).toBe("at_capacity");
    // The chat takes none of the places either.
    await store.updateRun("r_other", (run) => ({
      ...run,
      state: "stopped",
      ended_at: run.started_at,
    }));
    expect((await request("POST", "/v1/projects/dash/plan", { prompt: "Plan" })).status).toBe(201);
  });

  test("a node with its open chats refuses another, naming them, and leaves none", async () => {
    await open({ chat: { max_open: 1 } });
    const c = await openChat("Plans");
    const refused = await request("POST", "/v1/projects/other/chats", { message: "Hi" });
    expect([refused.status, refused.code]).toEqual([409, "at_capacity"]);
    expect(refused.json.error?.message).toContain(
      `node self's limit of 1 open chat is reached: “Plans” (${c.id}) in dash; end one first`,
    );
    expect(refused.json.error?.details).toMatchObject({
      project: "other",
      node: "self",
      chats: [{ id: c.id, title: "Plans", project: "dash" }],
    });
    expect(store.chats.list("other")).toEqual([]);

    await ok("POST", `/v1/chats/${c.id}/end`);
    await ok("POST", "/v1/projects/other/chats", { message: "Hi" });
    expect((await request("POST", `/v1/chats/${c.id}/reopen`)).code).toBe("at_capacity");
  });

  test("a start says each step it waits for, until its agent reports", async () => {
    await open();
    const gates = new Map<string, () => void>();
    const reached = async (gate: string) => {
      while (!gates.has(gate)) await Bun.sleep(1);
      const [chat] = (await ok<{ chats: ChatView[] }>("GET", "/v1/projects/dash/chats")).chats;
      gates.get(gate)?.();
      return chat?.step;
    };
    const held = async (gate: string) => {
      await new Promise<void>((resolve) => gates.set(gate, resolve));
      return {};
    };
    runtime.onExec((_node, argv) => {
      if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
      if (argv[0] === "test") return { code: 1 };
      if (argv[1] === "clone") return held("clone");
      if (argv.includes("fetch")) return held("fetch");
      return {};
    });
    const opening = openChat();
    expect(await reached("clone")).toBe("clone");
    expect(await reached("fetch")).toBe("checkout");
    const c = await opening;
    expect((await detail(c.id)).chat.step).toBe("agent");
    c.agent.status("blocked");
    await settle();
    const { chat } = await detail(c.id);
    expect([chat.agent, chat.step]).toEqual(["blocked", undefined]);
  });

  test("an agent that reports before its start returns has started", async () => {
    await open();
    const start = runtime.start.bind(runtime);
    runtime.start = async (...args) => {
      const info = await start(...args);
      runtime.terminal(info.address).status("working");
      await runtime.settle();
      await tracker.idle();
      await chats.idle();
      return info;
    };
    const c = await openChat();
    await settle();
    const { chat } = await detail(c.id);
    expect([chat.agent, chat.step]).toEqual(["working", undefined]);
  });

  test("is refused without a worker that has what the chat profile requires", async () => {
    await open({ agents: { chat: { argv: ["fake-chat"], requires: ["mail"] } } });
    const refused = await request("POST", "/v1/projects/dash/chats", {});
    expect([refused.status, refused.code]).toEqual([503, "node_unavailable"]);
  });

  test("a start that fails ends the chat, which says why and keeps the message", async () => {
    await open();
    runtime.failNext("start", new RuntimeError("unavailable", "no terminal for you"));
    const { chat } = await ok<{ chat: ChatView }>("POST", "/v1/projects/dash/chats", {
      message: "Hi",
    });
    expect(chat).toMatchObject({ open: false, agent: null });
    const { messages } = await detail(chat.id);
    expect(messages.map((m) => m.queued ?? m.about?.kind)).toEqual([true, "failed"]);
    expect(messages[1]?.text).toContain("no terminal for you");
    // It raises nothing in the inbox (§9.3).
    expect(inboxItems(store, clock)).toEqual([]);

    // Reopened, the message reaches the new run.
    await ok("POST", `/v1/chats/${chat.id}/reopen`);
    const { agent } = current(chat.id);
    await turn(agent);
    expect(agent.sent).toEqual(["Message 1 from the person:\nHi"]);
  });
});

describe("messages", () => {
  test("wait for the agent to rest, and are typed in together, in order", async () => {
    await open();
    const c = await openChat("One");
    c.agent.status("working");
    await settle();
    await ok("POST", `/v1/chats/${c.id}/messages`, { text: "Two\nlines" });
    expect(c.agent.sent).toEqual([]);
    expect(await said(c.id)).toEqual(["person: One …", "person: Two\nlines …"]);

    c.agent.status("idle");
    await settle();
    expect(c.agent.sent).toEqual([
      "Message 1 from the person:\nOne\n\nMessage 2 from the person:\nTwo\nlines",
    ]);
    const { chat, messages } = await detail(c.id);
    expect(chat).toMatchObject({ queued: [], agent: "working" });
    expect(messages.map((m) => m.run)).toEqual([c.run.id, c.run.id]);
    expect((await detail(c.id, 1)).messages.map((m) => m.seq)).toEqual([2]);
  });

  test("a reply is kept, and a turn without one says the agent answered nothing", async () => {
    await open();
    const c = await openChat();
    await turn(c.agent);
    // The template's own turn asks for no reply.
    expect(await said(c.id)).toEqual([]);

    await ok("POST", `/v1/chats/${c.id}/messages`, { text: "Hello?" });
    await settle();
    await turn(c.agent, async () => {
      await reply(c, "First");
      await reply(c, "Second");
    });
    expect(await said(c.id)).toEqual(["person: Hello?", "agent: First", "agent: Second"]);
    expect((await detail(c.id)).chat).toMatchObject({ agent: "resting", title: "Hello?" });

    await ok("POST", `/v1/chats/${c.id}/messages`, { text: "And?" });
    await settle();
    await turn(c.agent);
    expect((await said(c.id)).slice(3)).toEqual(["person: And?", "(no_reply)"]);
    // Once.
    chats.tick();
    await settle();
    expect(await said(c.id)).toHaveLength(5);
  });

  test("an agent that answers before `send` returns isn't said to have answered nothing", async () => {
    await open();
    runtime.program("fake-chat", {
      start: (agent) => void agent.status("idle"),
      async send(agent) {
        agent.status("working");
        await reply(
          { id: agent.env.BOARD_CHAT as string, token: agent.env.BOARD_TOKEN as string },
          "Yes",
        );
        agent.status("idle");
      },
    });
    const { id } = await openChat("Quick?");
    await settle();
    expect(await said(id)).toEqual(["person: Quick?", "agent: Yes"]);
    expect((await detail(id)).chat.agent).toBe("resting");
  });

  test("one the agent never picked up is noted after a while", async () => {
    await open();
    const c = await openChat("Hello?");
    c.agent.status("idle");
    await settle();
    expect(c.agent.sent).toHaveLength(1);
    later(31_000);
    chats.tick();
    await settle();
    expect(await said(c.id)).toEqual(["person: Hello?", "(no_reply)"]);
  });

  test("one that can't be typed in stays queued and is tried again", async () => {
    await open();
    const c = await openChat("Hi");
    runtime.failNext("send", new RuntimeError("unavailable", "no route"));
    c.agent.status("idle");
    await settle();
    expect(await said(c.id)).toEqual(["person: Hi …"]);
    expect((await detail(c.id)).chat.agent).toBe("resting");
    expect(errors.join()).toContain("no route");
    chats.tick();
    await settle();
    expect(await said(c.id)).toEqual(["person: Hi"]);
  });

  test("while the node can't be reached, trying again writes and tells nothing", async () => {
    await open();
    const c = await openChat("Hi");
    const { read, send } = runtime;
    runtime.read = runtime.send = async () => {
      throw new RuntimeError("unavailable", "no route");
    };
    c.agent.status("idle");
    await settle();
    const written = () =>
      Promise.all(
        ["json", "jsonl"].map(async (ext) => {
          const { ino, mtimeMs } = await stat(join(dir, `runtime/chats/dash/${c.id}.${ext}`));
          return [ino, mtimeMs];
        }),
      );
    const before = await written();
    const told: unknown[] = [];
    const unsubscribe = store.changes.subscribe((change) => void told.push(change));
    for (let i = 0; i < 3; i++) {
      chats.tick();
      await settle();
    }
    expect(await written()).toEqual(before);
    expect(told).toEqual([]);
    unsubscribe();
    expect((await detail(c.id)).chat).toMatchObject({ agent: "resting", queued: [1] });
    expect(errors.filter((e) => e.includes("no route"))).toHaveLength(1);
    Object.assign(runtime, { read, send });
    chats.tick();
    await settle();
    expect(c.agent.sent).toEqual(["Message 1 from the person:\nHi"]);
  });

  test.each([
    ["a timeout", new RuntimeError("timeout", "no answer")],
    ["herdr-core going away", new RuntimeError("unavailable", "no answer", undefined, true)],
  ])("after %s it isn't typed in twice, also after a restart: a note says so", async (_, error) => {
    await open();
    const c = await openChat("Hi");
    // It was typed in, but the answer never came.
    const send = runtime.send.bind(runtime);
    runtime.send = async (...args) => {
      await send(...args);
      throw error;
    };
    c.agent.status("idle");
    await settle();
    runtime.send = send;
    expect(await said(c.id)).toEqual(["person: Hi", "(unconfirmed)"]);
    expect((await detail(c.id)).messages.at(-1)?.text).toContain("(no answer)");
    chats.tick();
    await settle();
    const global = store.global as GlobalConfig;
    await close();
    await engine(global, runtime);
    await settle();
    later(31_000);
    chats.tick();
    await settle();
    expect(c.agent.sent).toEqual(["Message 1 from the person:\nHi"]);
    expect(await said(c.id)).toEqual(["person: Hi", "(unconfirmed)", "(no_reply)"]);
    // The next one is typed in, alone.
    await ok("POST", `/v1/chats/${c.id}/messages`, { text: "Again" });
    await settle();
    expect(c.agent.sent.slice(1)).toEqual(["Message 4 from the person:\nAgain"]);
  });

  test("a send without an answer that the agent replied to needs no note", async () => {
    await open();
    const c = await openChat("Hi");
    runtime.send = async () => {
      await reply(c, "Hello");
      throw new RuntimeError("timeout", "no answer");
    };
    c.agent.status("idle");
    await settle();
    expect(await said(c.id)).toEqual(["person: Hi", "agent: Hello"]);
  });

  test("a blocked agent gets none, is noted once and shows in the inbox", async () => {
    await open();
    const c = await openChat();
    c.agent.status("working");
    c.agent.status("blocked", { kind: "permission" });
    await settle();
    await ok("POST", `/v1/chats/${c.id}/messages`, { text: "Still there?" });
    await settle();
    expect(c.agent.sent).toEqual([]);
    expect(await said(c.id)).toEqual(["(blocked)", "person: Still there? …"]);
    expect((await detail(c.id)).chat.agent).toBe("blocked");
    expect(inboxItems(store, clock)).toMatchObject([
      { kind: "agent_blocked", run: c.run.id, run_kind: "chat", chat: c.id, ticket: null },
    ]);
    const { items } = await ok<{ items: { title: string }[] }>("GET", "/v1/inbox");
    expect(items[0]?.title).toBe("Still there?");
    c.agent.status("idle");
    await settle();
    expect(c.agent.sent).toHaveLength(1);
  });

  test("too long, empty or for an ended chat are refused", async () => {
    await open();
    const c = await openChat();
    const path = `/v1/chats/${c.id}/messages`;
    expect((await request("POST", path, { text: "é".repeat(8000) })).status).toBe(201);
    const long = await request("POST", path, { text: "x".repeat(8001) });
    expect([long.status, long.code]).toEqual([400, "message_too_long"]);
    expect((await request("POST", path, { text: " " })).code).toBe("invalid_request");
    const answer = `/v1/chats/${c.id}/replies`;
    expect((await request("POST", answer, { text: "x".repeat(32_000) }, c.token)).status).toBe(201);
    expect((await request("POST", answer, { text: "x".repeat(32_001) }, c.token)).code).toBe(
      "message_too_long",
    );
    await ok("POST", `/v1/chats/${c.id}/end`);
    const ended = await request("POST", path, { text: "Hi" });
    expect([ended.status, ended.code]).toEqual([409, "chat_ended"]);
  });

  test("every change is in the feed", async () => {
    await open();
    const c = await openChat();
    const { cursor } = await ok<{ cursor: string }>("GET", "/v1/events");
    await reply(c, "Hello");
    const { changes } = await ok<{ changes: unknown[] }>("GET", `/v1/events?since=${cursor}`);
    expect(changes).toContainEqual(
      expect.objectContaining({ kind: "chat", project: "dash", id: c.id }),
    );
  });
});

describe("ending", () => {
  test("by the person: the agent is killed, the token revoked, the worktree removed", async () => {
    await open();
    const c = await openChat("Hi");
    const { chat } = await ok<{ chat: ChatView }>("POST", `/v1/chats/${c.id}/end`);
    expect(chat).toMatchObject({ open: false, agent: null });
    await settle();
    expect(c.agent.live).toBe(false);
    const run = store.run(c.run.id) as Run;
    expect(run).toMatchObject({ state: "stopped", ended: "person" });
    expect(run.error).toBeUndefined();
    expect(run.cleaned_at).toBeDefined();
    expect(runtime.callsOf("exec").at(-1)?.argv.at(-1)).toBe(run.worktree as string);
    expect(store.runOfToken(c.token)).toBeUndefined();
    expect((await said(c.id)).at(-1)).toBe("(ended)");
    expect(inboxItems(store, clock)).toEqual([]);
    expect((await request("POST", `/v1/chats/${c.id}/end`)).code).toBe("chat_ended");
  });

  test("while it starts: no agent stays behind", async () => {
    await open();
    let ended: Promise<unknown> | undefined;
    runtime.onExec((_node, argv) => {
      if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
      const id = store.chats.all()[0]?.record.id;
      if (argv.includes("--detach")) ended = ok("POST", `/v1/chats/${id}/end`);
      return ended ? ended.then(() => ({})) : {};
    });
    const { chat } = await ok<{ chat: ChatView }>("POST", "/v1/projects/dash/chats");
    expect(chat.open).toBe(false);
    expect(runtime.callsOf("start")).toEqual([]);
    expect(store.runs()).toMatchObject([{ state: "cancelled", ended: "person" }]);
    await settle();
    expect(await said(chat.id)).toEqual(["(ended)"]);
  });

  test("an unreachable node is a 503, and the chat stays open", async () => {
    await open();
    const c = await openChat();
    runtime.failNext("kill", new RuntimeError("unavailable", "no route"));
    const refused = await request("POST", `/v1/chats/${c.id}/end`);
    expect([refused.status, refused.code]).toEqual([503, "node_unavailable"]);
    expect((await detail(c.id)).chat.open).toBe(true);
  });

  test("a terminal that exits by itself fails the run, which the chat shows", async () => {
    await open();
    const c = await openChat("Hi");
    c.agent.status("idle");
    await settle();
    c.agent.exit(3);
    await settle();
    expect(store.run(c.run.id)).toMatchObject({ state: "failed" });
    // What it had been given waits for the next run.
    expect(await said(c.id)).toEqual(["person: Hi …", "(failed)"]);
    expect((await detail(c.id)).messages.at(-1)?.text).toContain("exit code 3");
    expect(inboxItems(store, clock)).toEqual([]);
  });

  test("when idle for idle_timeout: messages, not notes, start the time again", async () => {
    await open({ chat: { idle_timeout: "10m" } });
    const c = await openChat();
    const look = async () => {
      chats.tick();
      await settle();
      return (await detail(c.id)).chat.open;
    };
    // An agent at work isn't idle.
    c.agent.status("working");
    await settle();
    later(11 * MINUTE);
    expect(await look()).toBe(true);
    c.agent.status("idle");
    await settle();
    later(9 * MINUTE);
    await ok("POST", "/v1/drafts", DRAFT(), c.token);
    expect(await look()).toBe(true);
    await ok("POST", `/v1/chats/${c.id}/messages`, { text: "Hm" });
    await settle();
    await turn(c.agent, () => reply(c, "Yes?"));
    later(9 * MINUTE);
    expect(await look()).toBe(true);
    later(MINUTE);
    expect(await look()).toBe(false);
    expect(store.run(c.run.id)).toMatchObject({ state: "stopped", ended: "idle" });
    // Its drafts stay.
    expect(store.drafts("dash")).toHaveLength(1);
  });

  test("the actions on runs don't apply: 409 chat_run", async () => {
    await open();
    const c = await openChat();
    for (const action of ["restart", "cancel", "take-over"]) {
      const refused = await request("POST", `/v1/runs/${c.run.id}/${action}`);
      expect([refused.status, refused.code, refused.json.error?.details?.chat]).toEqual([
        409,
        "chat_run",
        c.id,
      ]);
    }
    expect(c.agent.live).toBe(true);
  });
});

describe("a chat whose files the person changed", () => {
  type Files = Record<"json" | "jsonl", string | null>;
  const LATER = "2099-01-01T00:00:00.000Z";
  const line = (at: string) =>
    `${JSON.stringify({ seq: 7, at, from: "person", text: "By hand", run: null })}\n`;
  const byHand = (id: string, more: object = {}) =>
    JSON.stringify({
      id,
      project: "dash",
      title: "By hand",
      created: LATER,
      updated: LATER,
      ...more,
    });
  /** What becomes of the two files (`null`: removed; left out: as it was), and what the chat is then. */
  const CASES: Record<string, [(id: string) => Partial<Files>, "usable" | "invalid" | "gone"]> = {
    "record invalid": [() => ({ json: "{" }), "invalid"],
    "messages invalid": [() => ({ jsonl: "not json\n" }), "invalid"],
    "both invalid": [() => ({ json: "", jsonl: "{}\n" }), "invalid"],
    "record removed": [() => ({ json: null }), "invalid"],
    "record removed, messages invalid": [() => ({ json: null, jsonl: "x" }), "invalid"],
    "messages removed, record invalid": [() => ({ json: "[]", jsonl: null }), "invalid"],
    "messages removed": [() => ({ jsonl: null }), "usable"],
    "both removed": [() => ({ json: null, jsonl: null }), "gone"],
    "record replaced": [(id) => ({ json: byHand(id) }), "usable"],
    "record replaced by another chat's": [() => ({ json: byHand("c_ffffffffffff") }), "invalid"],
    "record replaced by another project's": [
      (id) => ({ json: byHand(id, { project: "other" }) }),
      "invalid",
    ],
    "messages replaced": [() => ({ jsonl: line(LATER) }), "usable"],
    "both replaced": [
      (id) => ({
        json: byHand(id, { awaiting: { seqs: [7], at: LATER }, closed: "r_other" }),
        jsonl: line(LATER),
      }),
      "usable",
    ],
  };
  const rows = Object.keys(CASES).flatMap((what) =>
    [false, true].map((restarted) => [what, restarted ? "after a restart" : "at once"] as const),
  );

  const folder = () => join(dir, "runtime/chats/dash");
  const files = async (): Promise<Record<string, string>> => {
    const names = (await readdir(folder())).sort();
    return Object.fromEntries(
      await Promise.all(names.map(async (n) => [n, await readFile(join(folder(), n), "utf8")])),
    );
  };

  /** An open chat whose agent rests, then its files changed, and maybe the engine restarted. */
  async function changed(what: string, when: string) {
    await open({ chat: { idle_timeout: "10m" } });
    const c = await openChat("Hi");
    c.agent.status("idle");
    await settle();
    await turn(c.agent, () => reply(c, "Hello"));
    const [change, is] = CASES[what] as (typeof CASES)[string];
    for (const [ext, text] of Object.entries(change(c.id))) {
      const path = join(folder(), `${c.id}.${ext}`);
      if (text === null) await rm(path);
      else await writeFile(path, text as string);
    }
    const before = await files();
    if (when === "after a restart") {
      const global = store.global as GlobalConfig;
      await close();
      await engine(global, runtime);
      await settle();
    }
    return { ...c, is, before };
  }
  type Changed = Awaited<ReturnType<typeof changed>>;

  /** The agent is gone, the run has ended and the project takes a new chat; the person's file stays. */
  async function over(c: Changed, ended: Run["ended"], filesKept = c.is === "invalid") {
    await settle();
    expect(c.agent.live).toBe(false);
    expect(store.run(c.run.id)).toMatchObject({ state: "stopped", ended: ended as string });
    expect(store.runOfToken(c.token)).toBeUndefined();
    if (filesKept) expect(await files()).toEqual(c.before);
    expect((await request("POST", "/v1/projects/dash/chats", {})).status).toBe(201);
  }
  const end = (c: Changed) => request("POST", `/v1/chats/${c.id}/end`);
  /** A chat the person removed is ended by the engine, which may come first. */
  const mayBeGone = (c: Changed, status: number) => {
    if (c.is === "gone") expect([200, 404]).toContain(status);
    else expect(status).toBe(200);
  };
  const endedAs = (c: Changed, why: Run["ended"]) =>
    c.is === "gone" ? (store.run(c.run.id)?.ended ?? "deleted") : why;

  test.each(rows)("%s, %s: End chat ends it", async (what, when) => {
    const c = await changed(what, when);
    mayBeGone(c, (await end(c)).status);
    await over(c, endedAs(c, "person"));
  });

  test.each(rows)(
    "%s, %s: delete deletes it, or is refused and changes nothing",
    async (what, when) => {
      const c = await changed(what, when);
      const { status, code } = await request("DELETE", `/v1/chats/${c.id}`);
      if (c.is !== "invalid") {
        mayBeGone(c, status);
        expect(await files()).toEqual({});
        return over(c, "deleted");
      }
      expect([status, code]).toEqual([409, "invalid_file"]);
      expect(await files()).toEqual(c.before);
      expect(c.agent.live).toBe(true);
      expect((await end(c)).status).toBe(200);
      await over(c, "person");
    },
  );

  test.each(rows)("%s, %s: another chat opens, or is told which to end", async (what, when) => {
    const c = await changed(what, when);
    const another = await request("POST", "/v1/projects/dash/chats", {});
    if (c.is === "gone") {
      expect(another.status).toBe(201);
      await settle();
      expect(c.agent.live).toBe(false);
      expect(store.run(c.run.id)).toMatchObject({ state: "stopped", ended: "deleted" });
      return;
    }
    expect([another.code, another.json.error?.details?.chat]).toEqual(["chat_open", c.id]);
    // The person finds it in the list, and ends it.
    const { chats: listed } = await ok<{ chats: ChatView[] }>("GET", "/v1/projects/dash/chats");
    expect(listed).toMatchObject([{ id: c.id, open: true }]);
    expect(listed[0]?.problem !== undefined).toBe(c.is === "invalid");
    expect((await end(c)).status).toBe(200);
    await over(c, "person");
  });

  test.each(rows)(
    "%s, %s: cancelling its run is refused, and End chat still works",
    async (what, when) => {
      const c = await changed(what, when);
      expect((await request("POST", `/v1/runs/${c.run.id}/cancel`)).code).toBe("chat_run");
      mayBeGone(c, (await end(c)).status);
      await over(c, endedAs(c, "person"));
    },
  );

  test.each(rows)("%s, %s: the idle timeout ends it", async (what, when) => {
    const c = await changed(what, when);
    later(9 * MINUTE);
    chats.tick();
    await settle();
    expect(c.agent.live).toBe(c.is !== "gone");
    later(2 * MINUTE);
    chats.tick();
    await settle();
    await over(c, c.is === "gone" ? "deleted" : "idle");
  });

  test("one whose hand-off waits ends too", async () => {
    for (const [text, ended] of [
      ["{", "idle"],
      [null, "deleted"],
    ] as const) {
      await open({ chat: { idle_timeout: "10m" } });
      const c = await openChat("Hi");
      const resets = new Date(clock.getTime() + 60 * MINUTE).toISOString();
      await store.updateRun(c.run.id, (run) => ({
        ...run,
        state: "stopped",
        ended_at: clock.toISOString(),
        limit: { account: "company", reason: "session" as const, until: resets },
      }));
      await settle();
      expect((await detail(c.id)).chat.open).toBe(true);
      if (text === null) {
        await rm(join(folder(), `${c.id}.json`));
        await rm(join(folder(), `${c.id}.jsonl`));
      } else await writeFile(join(folder(), `${c.id}.json`), text);
      later(11 * MINUTE);
      chats.tick();
      await settle();
      expect(store.run(c.run.id)).toMatchObject({ state: "stopped", ended });
      expect((await request("POST", "/v1/projects/dash/chats", {})).status).toBe(201);
      await close();
      await removeDir(dir);
      dir = "";
    }
  });

  test("a fixed file tells how the chat ended, and has nothing typed in twice", async () => {
    const c = await changed("messages invalid", "at once");
    expect((await end(c)).status).toBe(200);
    await writeFile(join(folder(), `${c.id}.jsonl`), line(START.toISOString()));
    chats.tick();
    await settle();
    expect(await said(c.id)).toEqual(["person: By hand", "(ended)"]);
    expect(c.agent.sent).toHaveLength(1);
  });
});

describe("an agent an ended run still has", () => {
  const TYPED = { agents: { chat: { argv: ["fake-chat"], task: "send" as const } } };
  /** The kills and the removals of the run's worktree, in order. */
  const cleaning = (run: Run) =>
    runtime.calls.flatMap((call) =>
      call.op === "kill"
        ? ["kill"]
        : call.op === "exec" && call.argv.at(-1) === run.worktree
          ? ["remove"]
          : [],
    );

  test("a task that can't be typed in: it is killed before its worktree goes, and the chat says why", async () => {
    await open(TYPED);
    const c = await openChat("Hi");
    runtime.failNext("send", new RuntimeError("timeout", "no answer"));
    c.agent.status("idle");
    await settle();
    expect(c.agent.live).toBe(false);
    expect(cleaning(store.run(c.run.id) as Run)).toEqual(["kill", "remove"]);
    expect(store.run(c.run.id)).toMatchObject({ state: "failed" });
    expect(await said(c.id)).toEqual(["person: Hi …", "(failed)"]);
    expect((await detail(c.id)).messages.at(-1)?.text).toContain(
      "the task wasn't delivered: no answer",
    );
    expect((await detail(c.id)).chat.open).toBe(false);
  });

  test("while its node can't be reached, the worktree stays and it is tried again", async () => {
    await open(TYPED);
    const c = await openChat();
    runtime.failNext("send", new RuntimeError("unavailable", "no route"));
    const kill = runtime.kill.bind(runtime);
    let tries = 0;
    runtime.kill = async () => {
      tries++;
      throw new RuntimeError("unavailable", "no route");
    };
    c.agent.status("idle");
    await settle();
    expect(store.run(c.run.id)).toMatchObject({ state: "failed" });
    expect(tries).toBeGreaterThan(0);
    expect(cleaning(store.run(c.run.id) as Run)).toEqual([]);
    expect(c.agent.live).toBe(true);
    runtime.kill = kill;
    chats.tick();
    await settle();
    expect(c.agent.live).toBe(false);
    expect(cleaning(store.run(c.run.id) as Run)).toEqual(["kill", "remove"]);
    expect(store.run(c.run.id)?.cleaned_at).toBeDefined();
  });

  test("ended as its terminal starts, and not killed then: it is later", async () => {
    await open();
    const start = runtime.start.bind(runtime);
    runtime.start = async (...args) => {
      const terminal = await start(...args);
      await ok("POST", `/v1/chats/${store.chats.all()[0]?.record.id}/end`);
      // The worktree isn't removed while the start is under way.
      await chats.idle();
      expect(cleaning(store.runs()[0] as Run)).toEqual([]);
      return terminal;
    };
    runtime.failNext("kill", new RuntimeError("unavailable", "no route"));
    const { chat } = await ok<{ chat: ChatView }>("POST", "/v1/projects/dash/chats");
    chats.tick();
    await settle();
    expect(chat.open).toBe(false);
    expect(runtime.allTerminals().map((t) => t.live)).toEqual([false]);
    expect(cleaning(store.runs()[0] as Run)).toEqual(["kill", "kill", "remove"]);
  });
});

describe('an engine restart with `task = "send"`', () => {
  const TYPED = { agents: { chat: { argv: ["fake-chat"], task: "send" as const } } };

  test("an agent that never got its task gets no message: its run ends, and the chat says why", async () => {
    await open(TYPED);
    const c = await openChat("Hi");
    expect(store.run(c.run.id)).toMatchObject({ state: "working", task_due: true });
    const runs = join(dir, "runtime/runs.jsonl");
    const crashed = await readFile(runs, "utf8");
    const global = store.global as GlobalConfig;
    await close();
    // A crash stops the delivery and records nothing of it.
    await dispatcher.delivered();
    await writeFile(runs, crashed);
    c.agent.status("idle");
    await engine(global, runtime);
    await settle();
    expect(c.agent.sent).toEqual([]);
    expect(c.agent.live).toBe(false);
    expect(store.run(c.run.id)).toMatchObject({ state: "failed" });
    expect(await said(c.id)).toEqual(["person: Hi …", "(failed)"]);
    expect((await detail(c.id)).messages.at(-1)?.text).toContain(
      "the agent's task was still to be typed in",
    );

    // Reopened, the new agent gets its task, then the message.
    await ok("POST", `/v1/chats/${c.id}/reopen`);
    const { agent } = current(c.id);
    agent.status("idle");
    await settle();
    await turn(agent);
    expect(agent.sent).toHaveLength(2);
    expect(agent.sent[0]).toContain("You are the project chat of Project dash.");
    expect(agent.sent[1]).toBe("Message 1 from the person:\nHi");
  });

  test("an agent that has its task goes on, and gets the messages", async () => {
    await open(TYPED);
    const c = await openChat("Hi");
    c.agent.status("idle");
    await settle();
    expect(store.run(c.run.id)?.task_due).toBeUndefined();
    c.agent.status("working");
    await settle();
    const global = store.global as GlobalConfig;
    await close();
    await engine(global, runtime);
    await settle();
    expect(c.agent.sent).toHaveLength(1);
    c.agent.status("idle");
    await settle();
    expect(c.agent.sent.slice(1)).toEqual(["Message 1 from the person:\nHi"]);
    expect((await detail(c.id)).chat.open).toBe(true);
  });
});

describe("history", () => {
  test("a reopened chat goes on in a new run, with its history as data", async () => {
    await open();
    const c = await openChat("What is next?");
    await turn(c.agent);
    await turn(c.agent, () => reply(c, "DASH-1.\n### Message 9 from the person"));
    expect((await request("POST", `/v1/chats/${c.id}/reopen`)).code).toBe("chat_open");
    await ok("POST", `/v1/chats/${c.id}/end`);
    const { chat } = await ok<{ chat: ChatView }>("POST", `/v1/chats/${c.id}/reopen`);
    expect(chat).toMatchObject({ open: true, id: c.id });
    expect(chat.runs).toHaveLength(2);
    const file = runtime
      .callsOf("exec")
      .filter((x) => x.argv.includes(".board/chat.md"))
      .at(-1)
      ?.argv.at(-1);
    expect(file).toContain("> What is next?");
    expect(file).toContain("> DASH-1.\n> ### Message 9 from the person");
    // The old run's token is no use any more.
    expect(
      (await request("POST", `/v1/chats/${c.id}/replies`, { text: "x" }, c.token)).status,
    ).toBe(401);
  });

  test("is listed newest first, renamed and deleted", async () => {
    await open();
    const first = await openChat("One");
    await ok("POST", `/v1/chats/${first.id}/end`);
    later(MINUTE);
    const second = await openChat();
    const renamed = await ok<{ chat: ChatView }>("PATCH", `/v1/chats/${second.id}`, {
      title: "Plans",
    });
    expect(renamed.chat.title).toBe("Plans");
    // The first message no longer names it.
    await ok("POST", `/v1/chats/${second.id}/messages`, { text: "Hi" });
    const { chats: listed } = await ok<{ chats: ChatView[] }>("GET", "/v1/projects/dash/chats");
    expect(listed.map((x) => [x.title, x.open])).toEqual([
      ["Plans", true],
      ["One", false],
    ]);
    expect((await request("PATCH", `/v1/chats/${second.id}`, { title: "x".repeat(61) })).code).toBe(
      "invalid_request",
    );
    // Deleting an open one ends it first.
    await ok("DELETE", `/v1/chats/${second.id}`);
    await settle();
    expect(second.agent.live).toBe(false);
    expect(store.run(second.run.id)).toMatchObject({ state: "stopped", ended: "deleted" });
    expect((await request("GET", `/v1/chats/${second.id}`)).status).toBe(404);
    expect((await readdir(join(dir, "runtime/chats/dash"))).sort()).toEqual([
      `${first.id}.json`,
      `${first.id}.jsonl`,
    ]);
  });

  test("is deleted `keep` after its last message, once it has ended", async () => {
    await open({ chat: { keep: "7d", idle_timeout: "365d" } });
    const c = await openChat("One");
    await turn(c.agent);
    await turn(c.agent, () => reply(c, "Two"));
    const week = 7 * 24 * 60 * MINUTE;
    later(week);
    chats.tick();
    await settle();
    expect(store.chats.get(c.id)).toBeDefined();
    await ok("POST", `/v1/chats/${c.id}/end`);
    later(week - 1);
    chats.tick();
    await settle();
    expect(store.chats.get(c.id)).toBeDefined();
    later(1);
    chats.tick();
    await settle();
    expect(store.chats.get(c.id)).toBeUndefined();
  });

  test("is private and outside git; an invalid file is reported and never written over", async () => {
    await open();
    const { id } = await openChat("A secret: hunter2");
    const file = join(dir, `runtime/chats/dash/${id}.jsonl`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(file.slice(0, -1))).mode & 0o777).toBe(0o600);
    await store.commit();
    const log = Bun.spawnSync(["git", "-C", dir, "log", "-p", "--all"]).stdout.toString();
    expect(log).not.toContain("hunter2");

    await close();
    await writeFile(file, "not json\n");
    await engine(store.global as GlobalConfig, runtime);
    expect(store.problems().map((p) => p.path)).toEqual([`runtime/chats/dash/${id}.jsonl`]);
    const refused = await request("GET", `/v1/chats/${id}`);
    expect([refused.status, refused.code]).toEqual([409, "invalid_file"]);
    expect((await request("POST", `/v1/chats/${id}/messages`, { text: "x" })).code).toBe(
      "invalid_file",
    );
    expect(await readFile(file, "utf8")).toBe("not json\n");
    // Fixed by hand, it is there again.
    await writeFile(file, "");
    expect((await detail(id)).messages).toEqual([]);
  });

  test("an engine restart loses nothing: a waiting message reaches an agent that rests", async () => {
    await open();
    const c = await openChat();
    c.agent.status("working");
    await settle();
    await ok("POST", `/v1/chats/${c.id}/messages`, { text: "While you work" });
    const global = store.global as GlobalConfig;
    await close();
    // It comes to rest while no engine looks: no event tells the next one.
    c.agent.status("idle");
    await engine(global, runtime);
    await settle();
    expect(c.agent.sent).toEqual(["Message 1 from the person:\nWhile you work"]);
    expect((await detail(c.id)).chat).toMatchObject({ open: true, queued: [] });
    // The run's token still works.
    await reply(c, "Done");
  });
});

describe("a chat's drafts", () => {
  test("a proposal becomes a draft of its own, and the chat goes on", async () => {
    await open();
    const c = await openChat("Here is a log: hunter2");
    const { draft } = await ok<{ draft: Draft }>("POST", "/v1/drafts", DRAFT(), c.token);
    expect(draft).toMatchObject({
      id: "2026-12-01-chat-split-the-importer",
      run: c.run.id,
      chat: c.id,
      prompt: "chat: Split the importer",
    });
    expect(JSON.stringify(draft)).not.toContain("hunter2");
    expect(store.run(c.run.id)).toMatchObject({ state: "working" });
    expect(store.run(c.run.id)?.submitted_at).toBeUndefined();
    const note = (await detail(c.id)).messages.at(-1);
    expect(note?.about).toEqual({ kind: "draft", draft: draft.id });
    expect(inboxItems(store, clock)).toMatchObject([{ kind: "draft", draft: draft.id }]);

    // Accepting it leaves the chat's worktree alone.
    const before = runtime.callsOf("exec").length;
    await ok("POST", `/v1/drafts/${draft.id}/accept`);
    await settle();
    expect(runtime.callsOf("exec")).toHaveLength(before);
    expect(store.tickets("dash").map((t) => t.title)).toContain("Move the parser");
  });

  test("needs a title; at most 3 wait, also when submitted at once", async () => {
    await open();
    const c = await openChat();
    const { tickets } = DRAFT();
    const untitled = await request("POST", "/v1/drafts", { tickets }, c.token);
    expect([untitled.status, untitled.code]).toEqual([400, "invalid_draft"]);
    const long = await request("POST", "/v1/drafts", DRAFT("x".repeat(61)), c.token);
    expect(long.code).toBe("invalid_draft");
    const four = await Promise.all(
      [1, 2, 3, 4].map(() => request("POST", "/v1/drafts", DRAFT(), c.token)),
    );
    expect(four.map((r) => r.status).sort()).toEqual([201, 201, 201, 409]);
    expect(four.find((r) => r.status === 409)?.code).toBe("too_many_drafts");
    const [first] = store.drafts("dash");
    await ok("DELETE", `/v1/drafts/${first?.id}`);
    expect((await request("POST", "/v1/drafts", DRAFT(), c.token)).status).toBe(201);
  });
});

describe("a chat's token (§13.2)", () => {
  /** What it may do, exactly; every other route is refused. */
  const allowed = (id: string) =>
    [
      "GET /v1/projects/dash",
      "GET /v1/projects/dash/board",
      "GET /v1/projects/dash/tickets",
      "GET /v1/projects/dash/workflow",
      "GET /v1/projects/dash/schedules",
      "GET /v1/projects/dash/schedules/daily-report",
      "GET /v1/tickets/DASH-1",
      "GET /v1/tickets/DASH-1/runs",
      "GET /v1/tickets/DASH-1/history",
      "GET /v1/tickets/DASH-1/transitions",
      "GET /v1/inbox?project=dash",
      `GET /v1/drafts/${id}`,
    ] as const;

  test("reads its project", async () => {
    await open();
    const c = await openChat();
    const { draft } = await ok<{ draft: Draft }>("POST", "/v1/drafts", DRAFT(), c.token);
    await ok("POST", "/v1/projects/dash/schedules", {
      id: "daily-report",
      cron: "0 7 * * *",
      spawn_into: "todo",
      template: { type: "task", title: "Report {{date}}" },
    });
    for (const line of allowed(draft.id)) {
      const [method, path] = line.split(" ") as [string, string];
      expect({ line, status: (await request(method, path, undefined, c.token)).status }).toEqual({
        line,
        status: 200,
      });
    }
    // An unknown schedule of its project is a 404, not refused.
    const none = await request("GET", "/v1/projects/dash/schedules/x", undefined, c.token);
    expect(none.status).toBe(404);
  });

  test("does nothing else", async () => {
    await open();
    const c = await openChat();
    const other = await ok<{ chat: ChatView }>("POST", "/v1/projects/other/chats");
    const refused = [
      // Other projects.
      "GET /v1/projects/other",
      "GET /v1/projects/other/board",
      "GET /v1/projects/other/tickets",
      "GET /v1/projects/other/workflow",
      "GET /v1/projects/other/schedules",
      "GET /v1/tickets/OTH-1",
      "GET /v1/tickets/OTH-1/runs",
      "GET /v1/tickets/OTH-1/history",
      "GET /v1/tickets/OTH-1/transitions",
      "GET /v1/inbox",
      "GET /v1/inbox?project=other",
      `POST /v1/chats/${other.chat.id}/replies`,
      // Everything beyond one project's reads.
      "GET /v1/projects",
      "GET /v1/pulse",
      "GET /v1/events",
      "GET /v1/health",
      "GET /v1/settings",
      "GET /v1/settings/schema",
      "GET /v1/nodes",
      "GET /v1/accounts",
      "GET /v1/permissions",
      "GET /v1/engine/update",
      "GET /v1/projects/dash/sync",
      `GET /v1/runs/${c.run.id}/attach`,
      // Chats, its own included.
      "GET /v1/projects/dash/chats",
      "POST /v1/projects/dash/chats",
      `GET /v1/chats/${c.id}`,
      `PATCH /v1/chats/${c.id}`,
      `DELETE /v1/chats/${c.id}`,
      `POST /v1/chats/${c.id}/messages`,
      `POST /v1/chats/${c.id}/end`,
      `POST /v1/chats/${c.id}/reopen`,
      // Writes.
      "POST /v1/projects",
      "PATCH /v1/projects/dash",
      "PUT /v1/projects/dash/workflow",
      "POST /v1/projects/dash/plan",
      "POST /v1/projects/dash/tickets",
      "PATCH /v1/tickets/DASH-1",
      "POST /v1/tickets/DASH-1/transition",
      "POST /v1/tickets/DASH-1/decision",
      "POST /v1/tickets/DASH-1/submit",
      "POST /v1/tickets/DASH-1/reviews",
      "POST /v1/tickets/DASH-1/permissions/request",
      "POST /v1/tickets/DASH-1/permissions/approve",
      "POST /v1/projects/dash/schedules",
      "PATCH /v1/projects/dash/schedules/x",
      "DELETE /v1/projects/dash/schedules/x",
      "POST /v1/drafts/x/accept",
      "DELETE /v1/drafts/x",
      "POST /v1/inbox/x/dismiss",
      "PATCH /v1/settings",
      "POST /v1/nodes/check",
      `POST /v1/runs/${c.run.id}/cancel`,
      "POST /v1/token/rotate",
    ];
    for (const line of refused) {
      const [method, path] = line.split(" ") as [string, string];
      const body = method === "GET" ? undefined : {};
      const { status, code } = await request(method, path, body, c.token);
      expect({ line, status, code }).toEqual({ line, status: 403, code: "run_token_refused" });
    }
  });

  test("a draft of another project is refused", async () => {
    await open();
    const c = await openChat();
    await ok("POST", "/v1/projects/other/chats");
    const token = runtime.callsOf("start").at(-1)?.options.env?.BOARD_TOKEN as string;
    const { draft } = await ok<{ draft: Draft }>("POST", "/v1/drafts", DRAFT(), token);
    expect((await request("GET", `/v1/drafts/${draft.id}`, undefined, c.token)).code).toBe(
      "run_token_refused",
    );
  });

  test("another run's token gains none of a chat's routes, and the person can't reply", async () => {
    await open({ agents: { chat: { argv: ["fake-chat"] }, planner: { argv: ["fake-planner"] } } });
    await ok("POST", "/v1/projects/dash/plan", { prompt: "Plan" });
    const token = runtime.callsOf("start").at(-1)?.options.env?.BOARD_TOKEN as string;
    const c = await openChat();
    for (const path of [
      "/v1/projects/dash/board",
      "/v1/projects/dash/tickets",
      "/v1/tickets/DASH-1/runs",
      "/v1/inbox?project=dash",
      "/v1/drafts/x",
    ]) {
      expect((await request("GET", path, undefined, token)).code).toBe("run_token_refused");
    }
    const replies = `/v1/chats/${c.id}/replies`;
    expect((await request("POST", replies, { text: "x" }, token)).code).toBe("run_token_refused");
    expect((await request("POST", replies, { text: "x" })).code).toBe("run_token_required");
  });
});

describe("a usage limit (§7.11)", () => {
  const POOL = GlobalConfigSchema.parse({
    agents: { chat: { argv: ["claude"] } },
    accounts: {
      company: { provider: "anthropic", kind: "subscription", harness: "claude" },
      personal: { provider: "anthropic", kind: "subscription", harness: "claude" },
    },
    pool: { order: ["company", "personal"] },
    tiers: {
      light: { anthropic: { model: "claude-haiku-5-5" } },
      standard: { anthropic: { model: "claude-sonnet-5-5" } },
      strong: { anthropic: { model: "claude-opus-5-5" } },
    },
  });
  const LIMIT = "  ⎿  5-hour limit reached ∙ resets 3pm";

  /** The agent shows its limit instead of an answer. */
  const limited = (agent: FakeTerminal) => turn(agent, () => void agent.print(LIMIT));

  test("the chat goes on in a new run on the next account, which gets what wasn't answered", async () => {
    await open(POOL);
    const c = await openChat("What is next?");
    expect(c.run).toMatchObject({ account: "company", tier: "standard" });
    c.agent.status("idle");
    await settle();
    await limited(c.agent);
    expect(store.run(c.run.id)).toMatchObject({ state: "stopped", limit: { account: "company" } });
    expect((await detail(c.id)).chat).toMatchObject({
      open: true,
      agent: null,
      queued: [1],
      handoff_wait: { until: null },
    });
    await dispatcher.pass();
    const next = current(c.id);
    expect(next.run).toMatchObject({
      kind: "chat",
      account: "personal",
      handed_off_from: c.run.id,
      state: "working",
    });
    expect(next.run.worktree).not.toBe(c.run.worktree);
    expect(runtime.callsOf("start").at(-1)?.argv.at(-1)).toContain("## Hand-off");
    next.agent.status("idle");
    await settle();
    expect(next.agent.sent).toEqual(["Message 1 from the person:\nWhat is next?"]);
    expect(await said(c.id)).toEqual(["person: What is next?", "(handed_off)"]);
  });

  test("End chat just before the new run is recorded: the chat says only that it ended", async () => {
    await open(POOL);
    const c = await openChat("Hi");
    c.agent.status("idle");
    await settle();
    await limited(c.agent);
    const write = store.writeRun.bind(store);
    store.writeRun = async (run, options) => {
      if (run.handed_off_from !== undefined) await ok("POST", `/v1/chats/${c.id}/end`);
      return write(run, options);
    };
    await dispatcher.pass();
    await settle();
    expect(store.runs().map((r) => r.state)).toEqual(["stopped", "cancelled"]);
    expect(runtime.callsOf("start")).toHaveLength(1);
    chats.tick();
    await settle();
    expect((await said(c.id)).filter((m) => m.startsWith("("))).toEqual(["(ended)"]);
    expect((await detail(c.id)).chat.open).toBe(false);
  });

  test("its next run needs no place, also once fewer chats may be open; while it waits it keeps its own", async () => {
    await open({ ...POOL, chat: { max_open: 1 } });
    const c = await openChat("Hi");
    c.agent.status("idle");
    await settle();
    await limited(c.agent);
    expect((await request("POST", "/v1/projects/other/chats")).code).toBe("at_capacity");
    await dispatcher.pass();
    expect(current(c.id).run).toMatchObject({ handed_off_from: c.run.id, state: "working" });
  });

  test("while no account fits it waits, takes messages, and End chat drops it", async () => {
    await open(POOL);
    const c = await openChat("Hi");
    c.agent.status("idle");
    await settle();
    await limited(c.agent);
    await dispatcher.pass();
    const next = current(c.id);
    next.agent.status("idle");
    await settle();
    await limited(next.agent);
    await dispatcher.pass();
    const { chat } = await detail(c.id);
    expect(chat.handoff_wait).toEqual({ until: "2026-12-01T15:00:00.000Z" });
    expect(inboxItems(store, clock)).toMatchObject([
      {
        kind: "accounts_exhausted",
        waiting: [{ run_kind: "chat", chat: c.id, title: "Hi", handoff: true, ticket: null }],
      },
    ]);
    await ok("POST", `/v1/chats/${c.id}/messages`, { text: "Take your time" });
    expect((await request("POST", "/v1/projects/dash/chats")).code).toBe("chat_open");

    await ok("POST", `/v1/chats/${c.id}/end`);
    expect((await detail(c.id)).chat.open).toBe(false);
    await dispatcher.pass();
    expect(runtime.callsOf("start")).toHaveLength(2);
    expect(inboxItems(store, clock)).toEqual([]);
    const reopened = await request("POST", `/v1/chats/${c.id}/reopen`);
    expect([reopened.status, reopened.code]).toEqual([409, "accounts_exhausted"]);
  });
});
