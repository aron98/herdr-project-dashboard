/**
 * Every place the engine holds or refuses a start because of a sign-in
 * (§7.8), one case per path: the person always has a word of it, an inbox
 * item or the answer to what they asked, and it goes once it no longer
 * holds. A new caller of `signedOutFor` needs a case here (the last test).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type GlobalConfig,
  GlobalConfigSchema,
  type Project,
  type Run,
  type Schedule,
  type Ticket,
} from "@herdr-board/core";
import { type ExecHandler, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { ENGINE_VERSION } from "../api/version.ts";
import { NodesService, READINESS_CHECK } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Scheduler } from "../schedule/scheduler.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { cancelRun } from "./actions.ts";
import { ChatService } from "./chats.ts";
import { Dispatcher } from "./dispatcher.ts";
import { signInCheckDue } from "./sign-in.ts";

const START = Date.parse("2026-12-20T12:00:00Z");
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
const CHAT = "c_0123456789ab";

/** `company` has a login of its own, `personal` uses the node's. */
const POOL = GlobalConfigSchema.parse({
  accounts: {
    company: {
      provider: "anthropic",
      kind: "subscription",
      harness: "claude",
      env: { CLAUDE_CONFIG_DIR: "~/.claude-company" },
    },
    personal: { provider: "anthropic", kind: "subscription", harness: "claude" },
  },
  pool: { order: ["company", "personal"] },
  tiers: {
    light: { anthropic: { model: "claude-haiku-5-5" } },
    standard: { anthropic: { model: "claude-sonnet-5-5" } },
    strong: { anthropic: { model: "claude-opus-5-5" } },
  },
});

/** What needs the VPN goes to `gpu-box`, which is full, or to `laptop`, which has room. */
const TWO_WORKERS: GlobalConfig = {
  default_node: "homelab",
  nodes: {
    self: { roles: ["control"] },
    homelab: { roles: ["worker"] },
    "gpu-box": { roles: ["worker"], capabilities: ["company-vpn"], max_agents: 1 },
    laptop: { roles: ["worker"], capabilities: ["company-vpn"] },
  },
};
const NEEDS_VPN = '[placement]\nrequires = ["company-vpn"]\n';

interface World {
  store: Store;
  runtime: FakeRuntime;
  nodes: NodesService;
  dispatcher: Dispatcher;
  chats: ChatService;
  now: () => Date;
  /** What `board nodes check` says of claude's login on {@link World.node}. */
  login: { state: string; changed_at?: string };
  /** The node whose login goes out. */
  node: string;
  pass(): Promise<Run[]>;
  /** The inbox's items that speak of a sign-in. */
  words(): (string | null | undefined)[][];
  project(): Project;
  later(minutes: number): void;
}

let dir: string;
let world: World | undefined;
afterEach(async () => {
  await world?.chats.stop();
  await world?.store.close();
  world = undefined;
  await removeDir(dir);
});

async function open(path: Pick<Path, "global" | "settings" | "node" | "ticket">): Promise<World> {
  dir = await tempDir();
  const global = path.global ?? {};
  const topology = Topology.fromConfig(global);
  const node = path.node ?? "self";
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n${path.settings ?? ""}`,
  );
  if (path.ticket !== undefined) {
    await writeFile(
      join(dir, "projects/dash/tickets/DASH-1.md"),
      `---\nkey: DASH-1\ntype: task\ntitle: Ticket\nstatus: ${path.ticket}\ncreated: 2026-11-30T10:00:00Z\nupdated: 2026-11-30T10:00:00Z\n---\nDo it.\n`,
    );
  }
  const store = await Store.open({ dataDir: dir, global, watch: false });
  let clock = START;
  const now = () => new Date(clock);
  const answers: ExecHandler = (on, argv) => {
    const line = argv.join(" ");
    if (argv.includes(READINESS_CHECK)) {
      const login = on === node ? w.login : { state: "unknown" };
      const findings = [{ check: "login claude", ok: true, message: "m", login }];
      return {
        stdout: `board_version=${ENGINE_VERSION}\nagent_check=${JSON.stringify({ findings })}\n`,
      };
    }
    if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
    if (line.includes("^{commit}")) return { stdout: "9e8d7b6\n" };
    if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
    if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
    if (line.includes("rev-parse --verify")) return { code: 1 };
    if (line.includes("rev-list --count")) return { stdout: "1\n" };
    return {};
  };
  const runtime = new FakeRuntime({ topology }).onExec(answers);
  const nodes = new NodesService(topology, runtime, {
    now,
    lookAgain: (name, last) => signInCheckDue(store, topology, { node: name, ...last }, now()),
  });
  const dispatcher = new Dispatcher({
    store,
    runtime,
    nodes,
    configDir: dir,
    engineUrl: "http://127.0.0.1:7317",
    now,
    onError: () => {},
    delivery: { timeoutMs: 200 },
  });
  const w: World = {
    store,
    runtime,
    nodes,
    dispatcher,
    chats: new ChatService({ store, runtime, starter: dispatcher, now, onError: () => {} }),
    now,
    login: { state: "valid", changed_at: at(-60) },
    node,
    async pass() {
      clock += 60_000;
      await nodes.check();
      return (await dispatcher.pass()).map((r) => r.run);
    },
    words: () =>
      inboxItems(store, now())
        .filter((i) => /signed out/.test(i.reason ?? ""))
        .map((i) => [i.kind, i.ticket ?? i.chat ?? i.run, i.reason]),
    project: () => store.project("dash") as Project,
    later(minutes) {
      clock += minutes * 60_000;
    },
  };
  world = w;
  return w;
}

/** A run of DASH-1 from before; by default one that submitted. */
function past(w: World, fields: Partial<Run> = {}): Promise<Run> {
  return w.store.writeRun({
    id: "r_past",
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: w.node,
    terminal: `${w.node}/t900`,
    worktree: "/home/dev/work/dash/DASH-1",
    branch: "board/DASH-1",
    state: "submitted",
    submitted_at: at(-50),
    started_at: at(-60),
    ended_at: at(-50),
    ...fields,
  });
}

/** A run that stopped at `company`'s limit, so its hand-off goes to `personal`. */
async function limited(w: World, fields: Partial<Run>): Promise<void> {
  const until = at(600);
  await w.store.accounts.mark(
    { account: "company", until, reason: "session", message: "m", run: "r_past", at: at(-5) },
    w.now(),
  );
  await past(w, {
    state: "stopped",
    submitted_at: undefined,
    started_at: at(1),
    ended_at: at(2),
    account: "company",
    limit: { account: "company", reason: "session", until },
    ...fields,
  });
  w.later(3);
}

const update = (w: World, change: Partial<Ticket>) =>
  w.store.updateTicket("dash", "DASH-1", (t) => ({ ...t, ...change }), "human");

const SCHEDULE = {
  id: "hourly",
  cron: "0 * * * *",
  timezone: "UTC",
  spawn_into: "refined",
  template: { type: "task", title: "Update dependencies" },
  body: "Do it.",
} as Schedule;

/** One way to a start that a sign-in can hold or refuse. */
interface Path {
  name: string;
  /** The module of `dispatch/` that looks at the login for it. */
  site: string;
  global?: GlobalConfig;
  settings?: string;
  node?: string;
  /** DASH-1's state, when the path has a ticket. */
  ticket?: string;
  /** Brings the board to just before the start. */
  prepare?: (w: World) => Promise<unknown>;
  /** What the person asks for, when the start is their answer; else a pass starts it. */
  asks?: (w: World) => Promise<unknown>;
  /** Started by the person whatever a run saw (§7.8): only an expired login refuses it. */
  answersRun?: true;
  /** The item while it waits, for a path that starts by itself: its subject, and what it says. */
  says?: "notice" | "its run";
  subject?: string;
  /** The kind of run that starts in the end. */
  starts: Run["kind"];
}

const stoppedPlan: Partial<Run> = {
  kind: "plan",
  profile: "planner",
  ticket: null,
  prompt: "Add a page",
  state: "stopped",
  submitted_at: undefined,
};

const full = (w: World) =>
  past(w, {
    id: "r_full",
    ticket: null,
    kind: "plan",
    node: "gpu-box",
    terminal: "gpu-box/t901",
    state: "working",
    submitted_at: undefined,
    ended_at: null,
  });

const PATHS: Path[] = [
  {
    name: "a ready ticket",
    site: "placement.ts",
    ticket: "refined",
    says: "notice",
    starts: "implement",
  },
  {
    name: "a ticket a schedule made",
    site: "placement.ts",
    prepare: async (w) => {
      await w.store.createSchedule("dash", SCHEDULE, "human");
      const scheduler = new Scheduler({ store: w.store, now: w.now, timeZone: "UTC" });
      await scheduler.tick();
      w.later(61);
      expect(await scheduler.tick()).toMatchObject([{ kind: "created", ticket: "DASH-1" }]);
    },
    says: "notice",
    starts: "implement",
  },
  {
    name: "a ticket whose other capable worker is full",
    site: "placement.ts",
    global: TWO_WORKERS,
    settings: NEEDS_VPN,
    node: "laptop",
    ticket: "refined",
    prepare: full,
    says: "notice",
    starts: "implement",
  },
  {
    name: "a review",
    site: "review.ts",
    ticket: "agent_review",
    prepare: (w) => past(w),
    says: "notice",
    starts: "review",
  },
  {
    name: "a review without a worktree whose other capable worker is full",
    site: "review.ts",
    global: TWO_WORKERS,
    settings: NEEDS_VPN,
    node: "laptop",
    ticket: "agent_review",
    prepare: full,
    says: "notice",
    starts: "review",
  },
  {
    name: "rework after a rejected review",
    site: "rework.ts",
    ticket: "in_progress",
    prepare: async (w) => {
      await past(w);
      await w.store.addReview(
        "dash",
        "DASH-1",
        (round) => ({
          ticket: "DASH-1",
          round,
          run: "r_review",
          profile: "reviewer",
          base: "main@3f2c1a0",
          head: "board/DASH-1@9e8d7b6",
          verdict: "reject",
          risk: "med",
          criteria: [],
          findings: [{ severity: "major", title: "Off by one" }],
          submitted: at(-20),
        }),
        "agent:r_review",
      );
    },
    says: "notice",
    starts: "implement",
  },
  {
    name: "a fix run for its pull request",
    site: "rework.ts",
    ticket: "in_progress",
    prepare: async (w) => {
      await past(w);
      await w.store.addFixRequest(
        "dash",
        "DASH-1",
        (number) => ({
          ticket: "DASH-1",
          number,
          reason: "conflict",
          pr: "https://github.com/example/dash/pull/1",
          head: "board/DASH-1@9e8d7b6",
          base: "main@3f2c1a0",
          checks: [],
          at: at(-20),
        }),
        "system",
      );
    },
    says: "notice",
    starts: "implement",
  },
  {
    name: "the run that continues one that asked for more sets",
    site: "rework.ts",
    global: GlobalConfigSchema.parse({ permissions: { mail: { description: "Mail" } } }),
    settings: '[permissions]\napproved = ["mail"]\n',
    ticket: "in_progress",
    prepare: async (w) => {
      await past(w, {
        state: "stopped",
        submitted_at: undefined,
        elevation_requested: { sets: ["mail"], reason: "Mail the notes" },
      });
      await update(w, { permissions: [{ set: "mail", by: "agent:r_past", reason: "Mail it" }] });
    },
    says: "notice",
    starts: "implement",
  },
  {
    name: "the person's restart of a run",
    site: "actions.ts",
    ticket: "in_progress",
    prepare: (w) => past(w, { state: "stopped", submitted_at: undefined }),
    asks: (w) => w.dispatcher.restart(w.store.run("r_past") as Run),
    answersRun: true,
    starts: "implement",
  },
  {
    name: "the person's restart of a review run",
    site: "actions.ts",
    ticket: "agent_review",
    prepare: (w) =>
      past(w, {
        kind: "review",
        profile: "reviewer",
        head: "board/DASH-1@9e8d7b6",
        state: "stopped",
        submitted_at: undefined,
      }),
    asks: (w) => w.dispatcher.restart(w.store.run("r_past") as Run),
    answersRun: true,
    starts: "review",
  },
  {
    name: "the person's restart of a planning run",
    site: "plan.ts",
    prepare: (w) => past(w, stoppedPlan),
    asks: (w) => w.dispatcher.restart(w.store.run("r_past") as Run),
    answersRun: true,
    starts: "plan",
  },
  {
    name: "a planning run",
    site: "plan.ts",
    asks: (w) => w.dispatcher.plan(w.project(), "Add a health page"),
    starts: "plan",
  },
  {
    name: "a planning run whose other capable worker is full",
    site: "plan.ts",
    global: TWO_WORKERS,
    settings: NEEDS_VPN,
    node: "laptop",
    prepare: full,
    asks: (w) => w.dispatcher.plan(w.project(), "Add a health page"),
    starts: "plan",
  },
  {
    name: "a new chat",
    site: "plan.ts",
    asks: (w) => w.chats.open(w.project(), "Hi"),
    starts: "chat",
  },
  {
    name: "an ended chat the person goes on in",
    site: "plan.ts",
    prepare: async (w) => {
      await chatRecord(w);
      await past(w, { kind: "chat", ticket: null, chat: CHAT, state: "stopped", ended: "person" });
    },
    asks: (w) => w.chats.reopen(CHAT),
    starts: "chat",
  },
  {
    name: "the hand-off of an implementation run",
    site: "handoff.ts",
    global: POOL,
    ticket: "in_progress",
    prepare: (w) => limited(w, {}),
    says: "its run",
    starts: "implement",
  },
  {
    name: "the hand-off of a review run",
    site: "handoff.ts",
    global: POOL,
    ticket: "agent_review",
    prepare: (w) =>
      limited(w, { kind: "review", profile: "reviewer", head: "board/DASH-1@9e8d7b6" }),
    says: "its run",
    starts: "review",
  },
  {
    name: "the hand-off of a planning run",
    site: "handoff.ts",
    global: POOL,
    prepare: (w) =>
      limited(w, { kind: "plan", profile: "planner", ticket: null, prompt: "Add a page" }),
    says: "its run",
    subject: "r_past",
    starts: "plan",
  },
  {
    name: "the hand-off of a chat",
    site: "handoff.ts",
    global: POOL,
    prepare: async (w) => {
      await chatRecord(w);
      await limited(w, { kind: "chat", profile: "chat", ticket: null, chat: CHAT });
    },
    says: "its run",
    subject: CHAT,
    starts: "chat",
  },
];

const chatRecord = (w: World) =>
  w.store.chats.create(
    { id: CHAT, project: "dash", title: "Hi", created: at(-60), updated: at(-60) },
    [{ seq: 1, at: at(-60), from: "person", text: "Hi", run: null, queued: true }],
  );

const reasonOn = (node: string) =>
  `claude on ${node} is signed out: sign in there (run claude, then /login)`;

/** What the path's own word is while it waits; none for one the person asks for. */
function ownWord(path: Path, node: string): (string | null | undefined)[][] {
  const subject = path.subject ?? "DASH-1";
  if (path.says === "notice") {
    return [["agent_stopped", subject, `agent signed out: claude on ${node}`]];
  }
  if (path.says === "its run") {
    return [["agent_stopped", subject, `its hand-off waits: ${reasonOn(node)}`]];
  }
  return [];
}

/** Tries the path's start: the runs it started, and the refusal the person got. */
async function attempt(w: World, path: Path): Promise<{ started: Run[]; refusal?: string }> {
  const before = new Set(w.store.runs().map((r) => r.id));
  let refusal: string | undefined;
  const passed = await w.pass();
  if (path.asks !== undefined) {
    expect(passed).toEqual([]);
    await path.asks(w).catch((error: Error) => {
      refusal = error.message;
    });
  }
  const started = w.store.runs().filter((r) => !before.has(r.id));
  return { started, ...(refusal !== undefined ? { refusal } : {}) };
}

describe("each start a sign-in holds tells the person (§7.8)", () => {
  test.each(PATHS.map((path) => [path.name, path] as const))(
    "%s, by a login the check found expired",
    async (_name, path) => {
      const w = await open(path);
      await path.prepare?.(w);
      w.login = { state: "expired", changed_at: at(-60) };
      // Twice: it goes on saying so, once.
      for (let i = 0; i < 2; i++) {
        const { started, refusal } = await attempt(w, path);
        expect(started).toEqual([]);
        expect(w.words()).toEqual(ownWord(path, w.node));
        if (path.asks !== undefined) expect(refusal).toContain(reasonOn(w.node));
      }
      w.login = { state: "valid", changed_at: w.now().toISOString() };
      const { started } = await attempt(w, path);
      expect(started).toMatchObject([{ kind: path.starts, node: w.node, state: "working" }]);
      await w.dispatcher.pass();
      expect(w.words()).toEqual([]);
    },
  );

  test.each(PATHS.map((path) => [path.name, path] as const))(
    "%s, by a run at its sign-in screen",
    async (_name, path) => {
      const w = await open(path);
      await path.prepare?.(w);
      const seen = await past(w, {
        id: "r_seen",
        kind: "plan",
        ticket: null,
        terminal: w.runtime.allTerminals()[0]?.address ?? `${w.node}/t902`,
        state: "blocked",
        submitted_at: undefined,
        started_at: at(-120),
        ended_at: null,
        sign_in: { agent: "claude", at: w.now().toISOString() },
      });
      const its = ["agent_blocked", "r_seen", reasonOn(w.node)];
      const { started, refusal } = await attempt(w, path);
      if (path.answersRun) {
        expect(started).toMatchObject([{ kind: path.starts, state: "working" }]);
        return;
      }
      expect(started).toEqual([]);
      // That run's item says it for the tickets that wait; a stopped run's hand-off says it itself.
      expect(w.words()).toEqual([its, ...(path.says === "its run" ? ownWord(path, w.node) : [])]);
      if (path.asks !== undefined) expect(refusal).toContain(reasonOn(w.node));
      await w.store.updateRun(seen.id, (run) => ({
        ...run,
        state: "cancelled",
        ended_at: w.now().toISOString(),
      }));
      const after = await attempt(w, path);
      expect(after.started).toMatchObject([{ kind: path.starts, node: w.node, state: "working" }]);
      await w.dispatcher.pass();
      expect(w.words()).toEqual([]);
    },
  );

  test("a planning run stopped at the sign-in screen itself can be restarted", async () => {
    const w = await open({});
    await past(w, { ...stoppedPlan, sign_in: { agent: "claude", at: at(-50) } });
    await w.pass();
    expect(w.words()).toEqual([["agent_stopped", "r_past", reasonOn("self")]]);
    const { run } = await w.dispatcher.restart(w.store.run("r_past") as Run);
    expect(run).toMatchObject({ kind: "plan", state: "working" });
    expect(w.words()).toEqual([]);
  });

  test("every module that looks at a login before a start has a case", async () => {
    const sites = new Set<string>();
    for (const file of await readdir(import.meta.dir)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file === "sign-in.ts") continue;
      const text = await readFile(join(import.meta.dir, file), "utf8");
      if (/\b(signedOutFor|signedOut|waitsForSignIn)\(/.test(text)) sites.add(file);
    }
    expect([...sites].sort()).toEqual([...new Set(PATHS.map((p) => p.site))].sort());
  });
});

test.each(["the hand-off of a chat", "the hand-off of a planning run"])(
  "%s: the change feed says that the inbox changed, as its item comes and goes (§7.8)",
  async (name) => {
    const path = PATHS.find((p) => p.name === name) as Path;
    const w = await open(path);
    await path.prepare?.(w);
    const changed = async () => {
      const kinds: string[] = [];
      const stop = w.store.changes.subscribe((change) => kinds.push(change.kind));
      await w.pass();
      stop();
      return kinds;
    };
    w.login = { state: "expired", changed_at: at(-60) };
    expect(await changed()).toContain("inbox");
    expect(await changed()).toEqual([]);
    w.login = { state: "valid", changed_at: w.now().toISOString() };
    expect(await changed()).toContain("inbox");
  },
);

describe("the word goes when nothing waits for the login any more (§7.8)", () => {
  /** The path of `name` held by an expired login, with its word. */
  async function held(name: string): Promise<World> {
    const path = PATHS.find((p) => p.name === name) as Path;
    const w = await open(path);
    await path.prepare?.(w);
    w.login = { state: "expired", changed_at: at(-60) };
    await w.pass();
    expect(w.words()).toEqual(ownWord(path, w.node));
    return w;
  }

  test.each(["implementation", "review", "planning"])(
    "the hand-off of the %s run is cancelled",
    async (kind) => {
      const article = kind === "implementation" ? "an" : "a";
      const w = await held(`the hand-off of ${article} ${kind} run`);
      await cancelRun(
        { store: w.store, runtime: w.runtime, now: w.now },
        w.store.run("r_past") as Run,
      );
      expect(w.words()).toEqual([]);
      expect(await w.pass()).toEqual([]);
      expect(w.store.run("r_past")?.handoff_held).toBeUndefined();
    },
  );

  test("the planning run whose hand-off waits is restarted: one run plans the request", async () => {
    const w = await held("the hand-off of a planning run");
    w.login = { state: "valid", changed_at: w.now().toISOString() };
    await w.dispatcher.restart(w.store.run("r_past") as Run);
    expect(await w.pass()).toEqual([]);
    expect(w.words()).toEqual([]);
    expect(w.store.runs().filter((r) => r.state === "working")).toHaveLength(1);
  });

  test("the chat whose hand-off waits is ended; until then it says why in the chat", async () => {
    const w = await held("the hand-off of a chat");
    const chat = w.store.chats.get(CHAT);
    if (chat === undefined) throw new Error("no chat");
    expect(w.chats.view(chat).handoff_wait).toEqual({ until: null, reason: reasonOn("self") });
    await w.chats.end(CHAT);
    expect(w.words()).toEqual([]);
  });

  test("the hand-off waits for an account again: that item says so", async () => {
    const w = await held("the hand-off of an implementation run");
    await w.store.accounts.mark(
      { account: "personal", until: at(600), reason: "session", message: "m", run: "r", at: at(5) },
      w.now(),
    );
    await w.pass();
    expect(w.words()).toEqual([]);
    expect(inboxItems(w.store, w.now()).map((i) => i.kind)).toEqual(["accounts_exhausted"]);
  });

  test.each(["a ready ticket", "rework after a rejected review"])(
    "%s is set to agent: never",
    async (name) => {
      const w = await held(name);
      await update(w, { agent: "never" });
      await w.pass();
      expect(w.words()).toEqual([]);
    },
  );

  test("a ticket is pinned to another worker", async () => {
    const w = await held("a ticket whose other capable worker is full");
    await update(w, { labels: ["node:gpu-box"] });
    expect(await w.pass()).toEqual([]);
    expect(w.words()).toEqual([]);
  });
});
