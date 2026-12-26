/**
 * The pull request lifecycle (§8.5) of a project on a Bitbucket Data Center
 * that only the laptop reaches (§8.6): the node with the project's required
 * capability makes every call, with the token that lives there. Real git, a
 * real curl on the "node" (this machine), a fake Bitbucket and the fake
 * runtime. And what happens when that node goes away, before a step or in
 * the middle of it.
 *
 * Everything runs with one capable node and with two, and with the
 * follower's pass before the poll and after it: each has a timer of its own,
 * so either may come first once a node is back.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Project, Run, Ticket } from "@herdr-board/core";
import { FakeBitbucket, refusal } from "../../../../test/fake-bitbucket/bitbucket.ts";
import { FakeRuntime } from "../../../../test/fake-runtime/runtime.ts";
import { type EngineServer, startServer } from "../../api/server.ts";
import { prepareCheckout } from "../../dispatch/checkout.ts";
import { submitReview } from "../../dispatch/review.ts";
import { submitRun } from "../../dispatch/submit.ts";
import { NodesService, READINESS_CHECK } from "../../nodes/service.ts";
import { Topology } from "../../nodes/topology.ts";
import { type ExecResult, RuntimeError } from "../../runtime/types.ts";
import { Store } from "../../store/store.ts";
import { removeDir, tempDir } from "../../store/test-support.test-helpers.ts";
import { board } from "../../views/board.ts";
import { inboxItems } from "../../views/inbox.ts";
import { ticketDetail } from "../../views/tickets.ts";
import { GitHubAppService } from "../github/credentials.ts";
import { integrationOf } from "../integration.ts";
import { PullRequestFollower } from "../pull-requests.ts";
import { BITBUCKET_CALL } from "./node.ts";

// Real git and curl, on a machine that may be busy.
setDefaultTimeout(30_000);

const HUMAN = "test-token-0123456789";
const TOKEN = "BBDC-secret0123456789";
const REMOTE = "ssh://git@bitbucket.example.com:7999/dash/dash.git";

let clock: Date;
let root: string;
let home: string;
let bare: string;
let dataDir: string;
let store: Store;
let bitbucket: FakeBitbucket;
let github: GitHubAppService;
let runtime: FakeRuntime;
let follower: PullRequestFollower;
let server: EngineServer | undefined;
let runs: number;
/** The laptop goes away right after it has run a command this matches. */
let loseAfter: ((argv: string[]) => boolean) | undefined;
/** The nodes that get through to Bitbucket. */
let capable: string[] = ["laptop"];
/** What comes first in {@link follow}. */
let first: "pass" | "poll" = "pass";
/** Whatever the engine logged. */
let logged: string[];

const tick = (ms = 60_000) => {
  clock = new Date(clock.getTime() + ms);
};

async function sh(argv: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawn(argv, {
    cwd: options.cwd ?? root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...options.env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr } satisfies Partial<ExecResult>;
}

async function must(argv: string[]): Promise<string> {
  const result = await sh(argv);
  if (result.code !== 0) throw new Error(`${argv.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function git(...args: string[]): string {
  const proc = Bun.spawnSync(["git", "--git-dir", bare, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
}

const headOf = (branch: string) =>
  git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`) || undefined;

const GLOBAL = (): GlobalConfig => ({
  default_node: "gpu-box",
  nodes: {
    self: { roles: ["control"] },
    "gpu-box": { roles: ["worker"] },
    ...Object.fromEntries(
      capable.map((name) => [name, { roles: ["worker"], capabilities: ["bitbucket:company"] }]),
    ),
  },
  bitbucket: {
    company: {
      url: bitbucket.url,
      ssh_host: "bitbucket.example.com",
      token_file: "~/bitbucket-token",
    },
  },
});

const project = () => store.project("dash") as Project;
const ticket = () => store.ticket("dash", "DASH-1") as Ticket;
const record = () => store.prs.get("dash", "DASH-1");
const pull = (id = 1) => bitbucket.pull(id);
const items = () => inboxItems(store, clock).filter((i) => i.ticket === "DASH-1");
const item = (kind: string) => items().find((i) => i.kind === kind);
const moveTo = (status: string) =>
  store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status }), "human");
const away = (...names: string[]) => {
  for (const name of names.length > 0 ? names : capable) runtime.machine(name, "unreachable");
};
const back = (...names: string[]) => {
  for (const name of names.length > 0 ? names : capable) runtime.machine(name, "connected");
};
/** How the item of a ticket begins that waits for Bitbucket with every capable node away. */
const waits = () =>
  capable.length === 1 ? "waits for node laptop" : "waits for one of laptop and server";
const approvals = () => pull().comments.filter((c) => c.text.startsWith("**Approved**"));
const merges = () => bitbucket.writes().filter((r) => r.path.includes("/merge"));

/** A minute later, a pass and a poll, whichever is {@link first}, and what follows from them. */
async function follow(): Promise<void> {
  tick();
  if (first === "poll") await follower.pollNow();
  await follower.pass();
  await follower.pollNow();
  await follower.pass();
}

async function implement(text = "hello\n"): Promise<Run> {
  runs += 1;
  const checkout = await prepareCheckout(runtime, {
    node: "laptop",
    project: project(),
    ticket: "DASH-1",
    brief: "# DASH-1\n",
  });
  await writeFile(join(checkout.worktree, "feature.txt"), text);
  await must(["git", "-C", checkout.worktree, "add", "feature.txt"]);
  await must(["git", "-C", checkout.worktree, "commit", "-q", "-m", `Work ${runs}`]);
  const run = await store.writeRun({
    id: `r_impl_${runs}`,
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "laptop",
    terminal: `laptop/t${runs}`,
    worktree: checkout.worktree,
    branch: "board/DASH-1",
    state: "working",
    ...(checkout.expectedHead !== undefined ? { expected_head: checkout.expectedHead } : {}),
    started_at: clock.toISOString(),
    ended_at: null,
  });
  if (ticket().status !== "in_progress") await moveTo("in_progress");
  tick(1000);
  return (await submitRun(store, runtime, run, "DASH-1", `Said hello (${runs})`, clock)).run;
}

async function review(verdict: "pass" | "reject", risk: "low" | "med" = "med"): Promise<void> {
  const implemented = store.runs().findLast((r) => r.kind === "implement") as Run;
  const reviewer = await store.writeRun({
    id: `r_rev_${runs}`,
    kind: "review",
    project: "dash",
    ticket: "DASH-1",
    profile: "reviewer",
    node: "laptop",
    terminal: "laptop/t99",
    worktree: "/elsewhere/DASH-1-review",
    branch: "board/DASH-1",
    state: "working",
    base: `main@${headOf("main")}`,
    head: implemented.head as string,
    started_at: clock.toISOString(),
    ended_at: null,
  });
  tick(1000);
  const topology = Topology.fromConfig(GLOBAL());
  await submitReview(
    store,
    { runtime, topology },
    reviewer,
    "DASH-1",
    {
      verdict,
      risk,
      criteria: [{ text: "Says hello", met: verdict === "pass", evidence: "feature.txt" }],
      findings: [
        { severity: "minor", file: "feature.txt", line: 1, title: "Say it louder" },
        { severity: "nit", file: "README.md", line: 1, title: "Mention it in the README" },
      ],
    },
    clock,
  );
}

async function decide(decision: "approve" | "changes" | "cancel", comment?: string) {
  const topology = Topology.fromConfig(GLOBAL());
  server ??= startServer({
    store,
    humanToken: HUMAN,
    bind: "127.0.0.1:0",
    now: () => clock,
    runtime,
    github,
    pullRequests: follower,
    nodes: new NodesService(topology, runtime, { now: () => clock }),
  });
  tick(1000);
  const response = await fetch(new URL("/v1/tickets/DASH-1/decision", server.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${HUMAN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ decision, ...(comment ? { comment } : {}) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** A ticket in human review with its pull request ready. */
async function toHumanReview(): Promise<void> {
  await implement();
  await follower.pass();
  await review("pass");
  await follower.pass();
  expect(ticket().status).toBe("human_review");
  expect(pull().draft).toBe(false);
}

const shaOf = (run: Run) => run.head?.split("@")[1] as string;

/** The person asked for changes; a second submission passed its review, but isn't pushed yet. */
async function reworked(): Promise<{ before: string; after: string }> {
  await toHumanReview();
  const before = headOf("board/DASH-1") as string;
  await decide("changes", "Louder");
  await follower.pass();
  const run = await implement("HELLO\n");
  await review("pass");
  expect(ticket().status).toBe("human_review");
  return { before, after: shaOf(run) };
}

/** Every file under a folder, as one text. */
async function textOf(folder: string): Promise<string> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  return (await Promise.all(files.map((f) => readFile(f, "utf8")))).join("\n");
}

beforeEach(async () => {
  clock = new Date("2026-12-01T12:00:00Z");
  runs = 0;
  loseAfter = undefined;
  logged = [];
  root = await realpath(await tempDir());
  home = join(root, "home");
  bare = join(root, "bitbucket", "dash.git");
  dataDir = join(root, "data");
  await mkdir(home, { recursive: true });
  await mkdir(join(dataDir, "projects/dash/tickets"), { recursive: true });
  const seed = join(root, "seed");
  await must(["git", "init", "-q", "-b", "main", seed]);
  await writeFile(join(seed, "README.md"), "one\n");
  await must(["git", "-C", seed, "add", "README.md"]);
  await must(["git", "-C", seed, "commit", "-q", "-m", "Initial commit"]);
  await must(["git", "clone", "-q", "--bare", seed, bare]);
  await writeFile(join(home, ".gitconfig"), `[url "${bare}"]\n\tinsteadOf = ${REMOTE}\n`);
  await writeFile(join(home, "bitbucket-token"), `${TOKEN}\n`, { mode: 0o600 });
  bitbucket = new FakeBitbucket({
    token: TOKEN,
    project: "DASH",
    slug: "dash",
    now: () => clock,
    headOf,
    diffOf: () => ({ "feature.txt": { 1: "ADDED" } }),
    onMerge: (p) => {
      git("update-ref", `refs/heads/${p.to}`, headOf(p.from) as string);
    },
  });
  await writeFile(
    join(dataDir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "${REMOTE}"\nbase_branch = "main"\n[placement]\nrequires = ["bitbucket:company"]\n`,
  );
  await writeFile(
    join(dataDir, "projects/dash/tickets/DASH-1.md"),
    "---\nkey: DASH-1\ntype: task\ntitle: Say hello\nstatus: in_progress\ncreated: 2026-11-30T10:00:00Z\nupdated: 2026-11-30T10:00:00Z\n---\nGreet the reader.\n\n## Acceptance criteria\n\n- [ ] Says hello\n",
  );
  store = await Store.open({ dataDir, global: GLOBAL(), watch: false });
  runtime = new FakeRuntime({ topology: Topology.fromConfig(GLOBAL()) }).onExec(
    async (node, argv, options) => {
      if (argv[3] === READINESS_CHECK) return {};
      // Only these get through to the company's network.
      if (!capable.includes(node)) throw new Error(`${node} was asked to run ${argv.join(" ")}`);
      const result = await sh(argv, options);
      if (loseAfter?.(argv)) {
        loseAfter = undefined;
        away(node);
        throw new RuntimeError("unavailable", `the machine ${node} went away`);
      }
      return result;
    },
  );
  github = new GitHubAppService({ config: () => undefined, home });
  follower = new PullRequestFollower({
    store,
    runtime,
    github,
    now: () => clock,
    onError: (error) => logged.push(String(error)),
  });
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  await follower.stop();
  await store.close();
  await bitbucket.stop();
  await removeDir(root);
});

const callOf = (method: string, part: string) => (argv: string[]) =>
  argv[3] === BITBUCKET_CALL && argv[6] === method && (argv[7] as string).includes(part);

for (const nodes of [["laptop"], ["laptop", "server"]]) {
  for (const order of ["pass", "poll"] as const) {
    describe(`with ${nodes.join(" and ")} capable, the ${order} first:`, () => {
      beforeAll(() => {
        capable = nodes;
        first = order;
      });

      test("a ticket goes from its submission to done, through the capable nodes alone", async () => {
        expect(integrationOf(project(), store.global)).toMatchObject({
          effective: "pr",
          problem: null,
        });
        const one = await implement();
        await follower.pass();
        expect(headOf("board/DASH-1")).toBe(one.head?.split("@")[1]);
        expect(pull()).toMatchObject({ draft: true, title: "DASH-1: Say hello", to: "main" });
        expect(pull().description).toContain("herdr-board: DASH-1");
        expect(record()).toMatchObject({ forge: "bitbucket", repo: "DASH/dash", number: 1 });

        await review("reject");
        await follower.pass();
        expect(pull().comments.map((c) => c.anchor?.line)).toEqual([1, undefined]);
        expect(pull().comments[1]?.text).toContain("**Agent review: reject** (round 1)");
        expect(pull().comments[1]?.text).toContain("Mention it in the README");
        // The round links to the comment with the review's body (§3.1).
        expect(record()?.review_urls).toEqual({
          "1": `${record()?.url}/overview?commentId=${pull().comments[1]?.id}`,
        });

        const two = await implement("HELLO\n");
        await follower.pass();
        expect(headOf("board/DASH-1")).toBe(two.head?.split("@")[1]);
        expect(bitbucket.pulls).toHaveLength(1);
        await review("pass");
        await follower.pass();
        expect(ticket().status).toBe("human_review");
        expect(pull().draft).toBe(false);

        bitbucket.vetoes = ["Needs 1 approval"];
        expect(await decide("approve", "Good")).toMatchObject({ status: 200 });
        expect(ticket().status).toBe("merging");
        await follow();
        expect(ticket().status).toBe("merging");
        expect(item("pr_blocked")?.reason).toContain("Needs 1 approval");
        expect(ticketDetail(store, project(), ticket()).pr).toMatchObject({
          forge: "bitbucket",
          repo: "DASH/dash",
          state: "ready",
          merge: "blocked",
        });
        expect(approvals()).toHaveLength(1);

        bitbucket.vetoes = [];
        await follow();
        expect(pull()).toMatchObject({ state: "MERGED", strategy: "squash" });
        expect(ticket().status).toBe("done");
        expect(items().filter((i) => i.kind.startsWith("pr_"))).toEqual([]);

        // The token never left the laptop: not in the data, the calls, the views or the logs.
        const answers = JSON.stringify([
          runtime.calls,
          ticketDetail(store, project(), ticket()),
          board(store, project(), clock),
          inboxItems(store, clock),
          follower.problems(),
          logged,
        ]);
        expect(answers).toContain("~/bitbucket-token");
        expect(answers).not.toContain("secret0123");
        expect(await textOf(dataDir)).not.toContain("secret0123");
      });

      test("the push goes to the project's address as the node's user, without a token or a hook", async () => {
        await implement();
        await follower.pass();
        const push = runtime.callsOf("exec").find((c) => c.argv.includes("push"));
        expect(push?.node).toBe("laptop");
        expect(push?.argv).toContain(REMOTE);
        expect(push?.argv).toContain("core.hooksPath=/dev/null");
        expect(push?.options.env).toEqual({ GIT_TERMINAL_PROMPT: "0" });
      });

      describe("a push", () => {
        test("whose answer is lost isn't taken for refused, and goes on when the laptop is back", async () => {
          await implement();
          loseAfter = (argv) => argv.includes("push");
          await follower.pass();
          expect(record()?.refused_run).toBeUndefined();
          expect(item("pr_failed")?.reason).toStartWith("waits for the run's node");
          back();
          await follow();
          expect(record()).toMatchObject({ number: 1, pushed_run: "r_impl_1" });
          expect(item("pr_failed")).toBeUndefined();
        });

        test("over someone's commit is refused; one a hook declines is tried again", async () => {
          const run = await implement();
          git("update-ref", "refs/heads/board/DASH-1", headOf("main") as string);
          await follower.pass();
          expect(record()?.refused_run).toBe(run.id);
          expect(item("pr_failed")?.reason).toContain("commits the board didn't push");

          git("update-ref", "-d", "refs/heads/board/DASH-1");
          const next = await implement("again\n");
          const hook = join(bare, "hooks", "pre-receive");
          await writeFile(hook, "#!/bin/sh\necho 'needs an issue key' >&2\nexit 1\n", {
            mode: 0o755,
          });
          await follower.pass();
          expect(record()?.refused_run).toBe(run.id);
          expect(item("pr_failed")?.reason).toContain("needs an issue key");
          await Bun.file(hook).delete();
          await follow();
          expect(record()).toMatchObject({ pushed_run: next.id, number: 1 });
          expect(item("pr_failed")).toBeUndefined();
        });
      });

      describe("while the laptop is away", () => {
        test("a step waits with one item, and goes on when it is back", async () => {
          await implement();
          await follower.pass();
          await review("pass");
          away();
          await follower.pass();
          const waiting = item("pr_failed");
          expect(waiting?.reason).toStartWith(waits());
          for (let i = 0; i < 5; i += 1) await follow();
          expect(item("pr_failed")).toEqual(waiting as never);
          expect(pull().comments).toEqual([]);
          back();
          // At once, not after a failed step's growing wait.
          await follow();
          expect(pull().comments).toHaveLength(2);
          expect(pull().draft).toBe(false);
          expect(item("pr_failed")).toBeUndefined();
        });

        test("Approve moves the ticket on, and the merge follows", async () => {
          await toHumanReview();
          away();
          expect(await decide("approve", "Good")).toMatchObject({ status: 200 });
          expect(ticket().status).toBe("merging");
          await follow();
          expect(ticket().status).toBe("merging");
          expect(item("pr_failed")?.reason).toStartWith(waits());
          expect(item("integration_failed")).toBeUndefined();
          // An engine that restarts meanwhile knows it too.
          follower = new PullRequestFollower({ store, runtime, github, now: () => clock });
          await follow();
          expect(item("pr_failed")).toBeDefined();
          back();
          await follow();
          expect(approvals()).toHaveLength(1);
          expect(pull().state).toBe("MERGED");
          expect(ticket().status).toBe("done");
        });

        test("a ticket that waits for its merge says so, others don't", async () => {
          await toHumanReview();
          away();
          await follow();
          expect(items().map((i) => i.kind)).toEqual(["human_review"]);
          back();
          bitbucket.vetoes = ["Needs 1 approval"];
          await decide("approve");
          await follow();
          away();
          for (let i = 0; i < 11; i += 1) await follow();
          expect(item("pr_failed")?.reason).toStartWith(waits());
          expect(ticket().status).toBe("merging");
          expect(follower.problems()).toEqual([
            { forge: "bitbucket", message: expect.stringContaining("DASH/dash") },
          ]);
          back();
          await follow();
          expect(item("pr_failed")).toBeUndefined();
          expect(follower.problems()).toEqual([]);
        });

        test("Approve of a pull request that isn't open yet fails, as on any forge", async () => {
          await implement();
          await moveTo("human_review");
          away();
          expect((await decide("approve")).status).toBe(409);
          expect(ticket().status).toBe("human_review");
        });
      });

      describe("the laptop goes away in the middle of", () => {
        test("opening: the pull request is found again", async () => {
          await implement();
          loseAfter = callOf("POST", "/pull-requests");
          await follower.pass();
          expect(bitbucket.pulls).toHaveLength(1);
          expect(record()?.number).toBeUndefined();
          back();
          await follow();
          expect(bitbucket.pulls).toHaveLength(1);
          expect(record()?.number).toBe(1);
        });

        test("Approve: the approval is posted once, and it merges", async () => {
          await toHumanReview();
          loseAfter = callOf("POST", "/comments");
          expect((await decide("approve")).status).toBe(200);
          expect(ticket().status).toBe("merging");
          back();
          await follow();
          expect(approvals()).toHaveLength(1);
          expect(ticket().status).toBe("done");
        });

        test("the merge: the poll sees it merged", async () => {
          await toHumanReview();
          await decide("approve");
          loseAfter = callOf("POST", "/merge");
          await follow();
          expect(pull().state).toBe("MERGED");
          // A second node may have seen it already.
          if (nodes.length === 1) expect(ticket().status).toBe("merging");
          back();
          await follow();
          expect(ticket().status).toBe("done");
          expect(merges()).toHaveLength(1);
        });

        test("Cancel: one comment, and declined", async () => {
          await toHumanReview();
          await decide("cancel", "Not now");
          loseAfter = callOf("POST", "/comments");
          await follower.pass();
          expect(pull().state).toBe("OPEN");
          back();
          await follow();
          expect(pull().state).toBe("DECLINED");
          expect(pull().comments.filter((c) => c.text.startsWith("**Cancelled**"))).toHaveLength(1);
        });

        test("a poll: nothing moves", async () => {
          await toHumanReview();
          bitbucket.vetoes = ["Needs 1 approval"];
          await decide("approve");
          bitbucket.end(1, "DECLINED");
          loseAfter = callOf("GET", "/pull-requests/1");
          await follow();
          if (nodes.length === 1) expect(ticket().status).toBe("merging");
          back();
          await follow();
          expect(ticket().status).toBe("human_review");
          expect(item("pr_closed")).toBeDefined();
        });
      });

      describe("rework", () => {
        test("a required build that fails makes a fix request; one that can't be read doesn't", async () => {
          await toHumanReview();
          bitbucket.minimumBuilds = 1;
          bitbucket.vetoes = ["Not enough successful builds"];
          bitbucket.builds.set(headOf("board/DASH-1") as string, [
            { key: "TEST-1", name: "Tests", state: "FAILED", description: "1 failed" },
          ]);
          await decide("approve");
          bitbucket.intercept = (_method, path) =>
            path.endsWith("/settings/pull-requests")
              ? new Response("", { status: 502 })
              : undefined;
          await follow();
          expect(ticket().status).toBe("merging");
          expect(store.fixRequests("dash")).toEqual([]);
          bitbucket.intercept = undefined;
          await follow();
          expect(ticket().status).toBe("in_progress");
          expect(store.fixRequests("dash")).toEqual([
            expect.objectContaining({
              reason: "checks",
              checks: [expect.objectContaining({ name: "Tests", output: "1 failed" })],
            }),
          ]);
        });

        test("a failing build beside another veto isn't silent", async () => {
          await toHumanReview();
          bitbucket.vetoes = ["Needs 1 approval"];
          bitbucket.builds.set(headOf("board/DASH-1") as string, [
            { key: "DOCS", state: "FAILED" },
          ]);
          await decide("approve");
          await follow();
          expect(ticket().status).toBe("merging");
          expect(item("pr_blocked")?.reason).toContain("Needs 1 approval");
        });

        test("a conflict makes a fix request", async () => {
          await toHumanReview();
          await decide("approve");
          bitbucket.conflicted = true;
          await follow();
          expect(store.fixRequests("dash")).toEqual([
            expect.objectContaining({ reason: "conflict" }),
          ]);
          expect(ticket().status).toBe("in_progress");
        });
      });

      test("a missing token fails the step, naming its file on the laptop", async () => {
        await Bun.file(join(home, "bitbucket-token")).delete();
        await implement();
        await follower.pass();
        expect(item("pr_failed")?.reason).toBe(
          "opening or updating the pull request failed: on node laptop, ~/bitbucket-token doesn't exist: put an HTTP access token there (mode 0600)",
        );
      });

      describe("a submission that isn't pushed yet when it is approved", () => {
        test("is what merges, not the one before", async () => {
          const { before, after } = await reworked();
          away();
          await follower.pass();
          expect(item("pr_failed")?.reason).toStartWith("waits for the run's node");
          expect((await decide("approve", "Good")).status).toBe(200);
          expect(ticket().status).toBe("merging");
          await follow();
          expect(merges()).toEqual([]);
          expect(headOf("board/DASH-1")).toBe(before);
          back();
          await follow();
          await follow();
          expect(headOf("main")).toBe(after);
          expect(approvals()).toHaveLength(1);
          expect(ticket().status).toBe("done");
          expect(items().filter((i) => i.kind.startsWith("pr_"))).toEqual([]);
        });

        test("also with Bitbucket in reach, whatever is polled meanwhile", async () => {
          const { before, after } = await reworked();
          // No pass has pushed it: Approve and a poll come first.
          expect((await decide("approve")).status).toBe(200);
          bitbucket.conflicted = true;
          tick();
          await follower.pollNow();
          // Nor does the old commit's conflict send the ticket back.
          expect(ticket().status).toBe("merging");
          expect(store.fixRequests("dash")).toEqual([]);
          bitbucket.conflicted = false;
          tick();
          await follower.pollNow();
          expect(merges()).toEqual([]);
          expect(headOf("board/DASH-1")).toBe(before);
          await follow();
          await follow();
          expect(headOf("main")).toBe(after);
          expect(ticket().status).toBe("done");
        });

        test("isn't mistaken for the head Bitbucket still shows after the push", async () => {
          const { before, after } = await reworked();
          bitbucket.shownHead = before;
          await decide("approve");
          await follow();
          await follow();
          expect(headOf("board/DASH-1")).toBe(after);
          expect(merges()).toEqual([]);
          expect(item("pr_blocked")).toBeUndefined();
          bitbucket.shownHead = undefined;
          await follow();
          expect(headOf("main")).toBe(after);
          expect(ticket().status).toBe("done");
        });

        test("and never will be, as its push was refused, can't be approved", async () => {
          await reworked();
          git("update-ref", "refs/heads/board/DASH-1", headOf("main") as string);
          await follower.pass();
          expect(item("pr_failed")?.reason).toContain("commits the board didn't push");
          const { status, body } = await decide("approve");
          expect(status).toBe(409);
          expect(JSON.stringify(body)).toContain("push was refused");
          await follow();
          expect(ticket().status).toBe("human_review");
          expect(merges()).toEqual([]);
          expect(approvals()).toEqual([]);
        });

        test("and is refused after the approval doesn't merge", async () => {
          await reworked();
          away();
          await decide("approve");
          git("update-ref", "refs/heads/board/DASH-1", headOf("main") as string);
          back();
          for (let i = 0; i < 3; i += 1) await follow();
          expect(ticket().status).toBe("merging");
          expect(item("pr_failed")?.reason).toContain("commits the board didn't push");
          expect(merges()).toEqual([]);
        });
      });

      test("a merge without a person waits for the agent review to be posted", async () => {
        bitbucket.drafts = false;
        await implement();
        await follower.pass();
        await review("pass", "low");
        expect(ticket().status).toBe("merging");
        tick();
        await follower.pollNow();
        expect(merges()).toEqual([]);
        await follow();
        await follow();
        expect(ticket().status).toBe("done");
        expect(pull().comments.at(-1)?.text).toEndWith("herdr-board: DASH-1 review 1");
      });

      test("but not for good when the review can't be posted, and its item says so", async () => {
        bitbucket.drafts = false;
        await implement();
        await follower.pass();
        await review("pass", "low");
        bitbucket.intercept = (method, path) =>
          method === "POST" && path.includes("/comments")
            ? refusal(403, "AuthorisationException", "No comments here.")
            : undefined;
        await follow();
        expect(ticket().status).toBe("merging");
        expect(merges()).toEqual([]);
        expect(item("pr_failed")?.reason).toMatch(
          /^posting the review failed: .*No comments here\.\. The merge waits for the agent review, until 5 tries have failed$/,
        );
        // Longer than any of the waits between the first five tries.
        for (let i = 0; i < 3; i += 1) {
          tick(10 * 60_000);
          await follower.pass();
        }
        await follower.pollNow();
        expect(merges()).toEqual([]);
        bitbucket.vetoes = ["Needs 1 approval"];
        tick(10 * 60_000);
        await follow();
        expect(item("pr_failed")?.reason).toContain(
          "The merge no longer waits for the agent review",
        );
        bitbucket.vetoes = [];
        await follow();
        expect(ticket().status).toBe("done");
        expect(merges()).toHaveLength(1);
      });

      test("a deleted pull request sends the ticket back with an item; the next submission opens another", async () => {
        await toHumanReview();
        bitbucket.vetoes = ["Needs 1 approval"];
        await decide("approve");
        await follow();
        expect(ticket().status).toBe("merging");
        bitbucket.remove(1);
        await follow();
        expect(ticket().status).toBe("human_review");
        expect(items().map((i) => i.kind)).toEqual(["pr_closed"]);
        expect(item("pr_closed")?.reason).toContain("was deleted on Bitbucket");
        const raised = item("pr_closed");
        await follow();
        expect(item("pr_closed")).toEqual(raised as never);

        const { status, body } = await decide("approve");
        expect(status).toBe(409);
        expect(JSON.stringify(body)).toContain("request changes, and the next submission opens");
        await decide("changes", "Louder");
        await implement("HELLO\n");
        await follow();
        expect(record()).toMatchObject({ number: 2, state: "open" });
        expect(pull(2).state).toBe("OPEN");
        expect(items().filter((i) => i.kind.startsWith("pr_"))).toEqual([]);
      });

      test("the board doesn't merge commits someone else pushed after the approval", async () => {
        await toHumanReview();
        bitbucket.vetoes = ["Needs 1 approval"];
        await decide("approve");
        await follow();
        const own = headOf("board/DASH-1") as string;
        const theirs = await must([
          ...["git", "--git-dir", bare, "commit-tree", `${own}^{tree}`],
          ...["-p", own, "-m", "Theirs"],
        ]);
        git("update-ref", "refs/heads/board/DASH-1", theirs);
        bitbucket.vetoes = [];
        await follow();
        expect(merges()).toEqual([]);
        expect(item("pr_blocked")?.reason).toContain(`its head is ${theirs}`);
        // One item for as long as it holds, not another at every poll.
        const raised = item("pr_blocked");
        await follow();
        expect(item("pr_blocked")).toEqual(raised as never);
        expect(ticket().status).toBe("merging");
      });

      test("a pull request merged before Cancel reaches it isn't taken for closed", async () => {
        await toHumanReview();
        await decide("cancel", "Not now");
        bitbucket.end(1, "MERGED");
        await follower.pass();
        await follow();
        expect(record()).toMatchObject({ state: "merged", move_pending: false });
        expect(ticket().status).toBe("cancelled");
        expect(item("pr_merged")?.reason).toContain("the cancelled ticket was merged");
      });
    });
  }
}

describe("of two capable nodes", () => {
  beforeAll(() => {
    capable = ["laptop", "server"];
    first = "poll";
  });
  /** The nodes that called Bitbucket since the last time this was asked. */
  const callers = () => {
    const names = runtime
      .callsOf("exec")
      .filter((c) => c.argv[3] === BITBUCKET_CALL)
      .map((c) => c.node);
    runtime.calls.length = 0;
    return [...new Set(names)];
  };

  test("the second takes over while the first is away, and gives back", async () => {
    await implement();
    await follower.pass();
    expect(callers()).toEqual(["laptop"]);
    away("laptop");
    await review("pass");
    await follow();
    expect(callers()).toEqual(["server"]);
    expect(pull().draft).toBe(false);
    expect(item("pr_failed")).toBeUndefined();
    back("laptop");
    expect((await decide("approve")).status).toBe(200);
    await follow();
    expect(callers()).toEqual(["laptop"]);
    expect(ticket().status).toBe("done");
  });

  test("the run's node alone away: the old commit isn't merged through the other", async () => {
    const { before, after } = await reworked();
    away("laptop");
    expect((await decide("approve")).status).toBe(200);
    for (let i = 0; i < 3; i += 1) await follow();
    expect(ticket().status).toBe("merging");
    expect(headOf("board/DASH-1")).toBe(before);
    expect(merges()).toEqual([]);
    expect(item("pr_failed")?.reason).toStartWith("waits for the run's node");
    back("laptop");
    await follow();
    await follow();
    expect(headOf("main")).toBe(after);
    expect(ticket().status).toBe("done");
  });

  test("the one that comes back first is enough", async () => {
    await toHumanReview();
    away();
    await decide("approve", "Good");
    await follow();
    expect(item("pr_failed")?.reason).toStartWith(waits());
    back("server");
    await follow();
    expect(approvals()).toHaveLength(1);
    expect(ticket().status).toBe("done");
    expect(item("pr_failed")).toBeUndefined();
  });

  test("the one chosen disappearing in the middle of a review: the other goes on with it", async () => {
    await implement();
    await follower.pass();
    await review("pass");
    loseAfter = callOf("POST", "/comments");
    await follower.pass();
    expect(item("pr_failed")?.reason).toStartWith("waits for node laptop");
    await follow();
    expect(pull().comments.map((c) => c.text.split("\n").at(-1))).toEqual([
      "herdr-board: DASH-1 review 1, finding 1",
      "herdr-board: DASH-1 review 1",
    ]);
    expect(item("pr_failed")).toBeUndefined();
  });

  test("none is looked for while a ticket has nothing to do on its pull request", async () => {
    await toHumanReview();
    await decide("approve");
    await follow();
    expect(ticket().status).toBe("done");
    runtime.calls.length = 0;
    tick();
    await follower.pass();
    await follower.pollNow();
    expect(runtime.calls).toEqual([]);
  });
});
