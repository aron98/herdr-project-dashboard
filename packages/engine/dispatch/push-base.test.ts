/**
 * `merge` with `push_base` (§8.5), with real git: the fake runtime runs each
 * command on this machine and the project's remote is a bare repository
 * here. The squash commit lands on the remote's base and the local base
 * follows; a remote that moved or refuses the push fails the integration
 * with an inbox item; a local base that can't follow is a warning. Then a
 * project on GitHub, whose push goes out with the App's token
 * (`test/fake-github`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Project, Ticket } from "@herdr-board/core";
import { appKeyPair, FakeGitHub } from "../../../test/fake-github/github.ts";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { type EngineServer, startServer } from "../api/server.ts";
import { GitHubAppService } from "../forge/github/credentials.ts";
import { PUSH_TOKEN_ENV } from "../forge/github/push.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import type { ExecResult } from "../runtime/types.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { type Checkout, prepareCheckout } from "./checkout.ts";
import { plainGit } from "./git.ts";
import { type IntegrationOutcome, integrateTicket } from "./integrate.ts";
import { submitReview } from "./review.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const TOKEN = "test-token-0123456789";
const GITHUB_URL = "https://github.com/example/dash.git";
const NODES: GlobalConfig = {
  default_node: "gpu-box",
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
};
const topology = Topology.fromConfig(NODES);
const PUSH_BASE = '[integrate]\nmode = "merge"\npush_base = true\n';

let root: string;
let home: string;
let bare: string;
/** Someone else's clone of the remote. */
let elsewhere: string;
let store: Store;
let runtime: FakeRuntime;
let app: GitHubAppService | undefined;
let server: EngineServer | undefined;
/** Runs once, just before the node's next push. */
let beforePush: (() => Promise<unknown>) | undefined;
/** The pushes to GitHub's address, which go to the bare repository instead. */
let githubPushes: { argv: string[]; env: Record<string, string> | undefined }[];

async function sh(argv: string[], env: Record<string, string> = {}): Promise<Partial<ExecResult>> {
  const proc = Bun.spawn(argv, {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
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

async function git(dir: string, ...args: string[]): Promise<string> {
  const result = await sh(["git", "-C", dir, ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

const log = async (dir: string, ref = "main") =>
  (await git(dir, "log", "--format=%s", ref)).split("\n");

async function commit(dir: string, file: string, text: string, message: string): Promise<void> {
  await writeFile(join(dir, file), text);
  await git(dir, "add", file);
  await git(dir, "commit", "-q", "-m", message);
}

/** Someone else's commit on the remote's main. */
async function pushElsewhere(message: string): Promise<void> {
  await git(elsewhere, "pull", "-q", "--ff-only");
  await commit(elsewhere, "upstream.txt", `${message}\n`, message);
  await git(elsewhere, "push", "-q", "origin", "main");
}

/** The remote refuses every push, as a branch rule does. */
async function refusePushes(): Promise<void> {
  const hook = join(bare, "hooks/pre-receive");
  await mkdir(join(bare, "hooks"), { recursive: true });
  await writeFile(hook, "#!/bin/sh\necho 'main is protected' >&2\nexit 1\n");
  await chmod(hook, 0o755);
}

async function openStore(
  settings = PUSH_BASE,
  { repo = bare, global = NODES, status = "human_review" } = {},
): Promise<void> {
  const dataDir = join(root, "data");
  await mkdir(join(dataDir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dataDir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "${repo}"\nbase_branch = "main"\n${settings}`,
  );
  await writeFile(
    join(dataDir, "projects/dash/tickets/DASH-1.md"),
    `---\nkey: DASH-1\ntype: task\ntitle: Say hello\nstatus: ${status}\ncreated: 2026-11-30T10:00:00Z\nupdated: 2026-11-30T10:00:00Z\n---\nDo it.\n`,
  );
  store = await Store.open({ dataDir, global, watch: false });
  expect(store.problems()).toEqual([]);
}

const project = () => store.project("dash") as Project;
const ticket = () => store.ticket("dash", "DASH-1") as Ticket;

/** The ticket's branch in the clone on gpu-box, with one commit, and its run. */
async function implemented(): Promise<Checkout> {
  const checkout = await prepareCheckout(runtime, {
    node: "gpu-box",
    project: project(),
    ticket: "DASH-1",
    brief: "# DASH-1\n",
  });
  await commit(checkout.worktree, "feature.txt", "feature\n", "Work on DASH-1");
  await store.writeRun({
    id: "r_impl",
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t1",
    worktree: checkout.worktree,
    branch: "board/DASH-1",
    state: "submitted",
    submitted_at: "2026-12-01T11:00:00Z",
    started_at: "2026-12-01T10:00:00Z",
    ended_at: "2026-12-01T11:01:00Z",
  });
  return checkout;
}

const integrate = (): Promise<IntegrationOutcome> =>
  integrateTicket({ runtime, topology, github: app }, store, project(), ticket());

const reason = (outcome: IntegrationOutcome) => (outcome.ok ? "" : outcome.reason);

async function approve(status: number): Promise<Record<string, unknown>> {
  server ??= startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    now: () => NOW,
    runtime,
    ...(app ? { github: app } : {}),
    nodes: new NodesService(topology, runtime, { now: () => NOW }),
  });
  const response = await fetch(new URL("/v1/tickets/DASH-1/decision", server.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "approve" }),
  });
  expect(response.status).toBe(status);
  return (await response.json()) as Record<string, unknown>;
}

const items = () => inboxItems(store, NOW).filter((i) => i.ticket === "DASH-1");

beforeEach(async () => {
  root = await realpath(await tempDir());
  home = join(root, "home");
  bare = join(root, "origin.git");
  elsewhere = join(root, "elsewhere");
  app = undefined;
  beforePush = undefined;
  githubPushes = [];
  await mkdir(home);
  await git(root, "init", "-q", "--bare", "-b", "main", bare);
  await git(root, "clone", "-q", bare, elsewhere);
  await git(elsewhere, "checkout", "-q", "-B", "main");
  await commit(elsewhere, "README.md", "one\n", "Initial commit");
  await git(elsewhere, "push", "-q", "-u", "origin", "main");
  runtime = new FakeRuntime({ topology }).onExec(async (_node, called, options) => {
    const argv = plainGit(called);
    if (argv[0] === "git" && argv.includes("push")) {
      const before = beforePush;
      beforePush = undefined;
      await before?.();
      if (argv.includes(GITHUB_URL)) {
        githubPushes.push({ argv, env: options.env });
        const dir = argv[argv.indexOf("-C") + 1] as string;
        const lease = argv.filter((a) => a.startsWith("--force-with-lease"));
        const refspec = argv.at(-1) as string;
        return sh(["git", "-C", dir, "push", "--porcelain", ...lease, bare, refspec]);
      }
    }
    // `get-url` applies the rewrite that leads GitHub's address to the bare repository: answer without it.
    if (argv.includes("get-url")) return sh(called, { GIT_CONFIG_GLOBAL: "/dev/null" });
    return sh(called, options.env);
  });
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  await store?.close();
  await removeDir(root);
});

describe("push_base with the node's own git credentials", () => {
  test("Approve puts the squash commit on the remote's base, and the local base follows", async () => {
    await openStore();
    const { clone } = await implemented();
    await pushElsewhere("Upstream change");
    const body = await approve(200);
    expect((body.ticket as Ticket).status).toBe("done");
    expect(body.warnings).toBeUndefined();
    const expected = ["DASH-1: Say hello", "Upstream change", "Initial commit"];
    expect(await log(bare)).toEqual(expected);
    expect(await log(clone)).toEqual(expected);
    expect(await log(clone, "origin/main")).toEqual(expected);
    expect(await git(bare, "show", "--name-only", "--format=", "main")).toBe("feature.txt");
    // main is checked out in the clone: its files moved with it.
    expect(await readFile(join(clone, "feature.txt"), "utf8")).toBe("feature\n");
    expect(await git(clone, "status", "--porcelain")).toBe("");
    expect(await git(clone, "worktree", "list")).not.toContain("integrate");
  });

  test("without push_base the remote stays as it is, and one that can't be reached is no failure", async () => {
    await openStore('[integrate]\nmode = "merge"\n');
    const { clone } = await implemented();
    await git(clone, "remote", "set-url", "origin", join(root, "gone.git"));
    expect(await integrate()).toMatchObject({ ok: true, result: "merged" });
    expect(await log(clone)).toEqual(["DASH-1: Say hello", "Initial commit"]);
    expect(await log(bare)).toEqual(["Initial commit"]);
  });

  test("a remote that can't be fetched is a failure", async () => {
    await openStore();
    const { clone } = await implemented();
    await git(clone, "remote", "set-url", "origin", join(root, "gone.git"));
    expect(reason(await integrate())).toContain("fetch on gpu-box failed");
    expect(await log(clone)).toEqual(["Initial commit"]);
  });

  test("a remote without the base branch is a failure", async () => {
    await openStore();
    const { clone } = await implemented();
    await git(bare, "branch", "-m", "main", "trunk");
    expect(reason(await integrate())).toBe("the remote has no branch main to push to");
    expect(await log(clone)).toEqual(["Initial commit"]);
  });

  test("a remote that moved meanwhile is a failure with an inbox item; approving again works", async () => {
    await openStore();
    const { clone } = await implemented();
    beforePush = () => pushElsewhere("Meanwhile");
    const body = await approve(409);
    expect(body).toMatchObject({ error: { code: "integration_failed" } });
    expect(ticket().status).toBe("human_review");
    expect(items().map((i) => i.kind)).toEqual(["integration_failed"]);
    expect(items()[0]?.reason).toContain("the remote refused the push to main");
    expect(items()[0]?.reason).toContain("stale info");
    expect(await log(bare)).toEqual(["Meanwhile", "Initial commit"]);
    expect(await log(clone)).toEqual(["Initial commit"]);

    await approve(200);
    expect(await log(bare)).toEqual(["DASH-1: Say hello", "Meanwhile", "Initial commit"]);
    expect(await log(clone)).toEqual(await log(bare));
  });

  test("a remote whose base was moved back meanwhile doesn't get the dropped commit again", async () => {
    await openStore();
    await implemented();
    await pushElsewhere("Taken back");
    beforePush = () => git(bare, "update-ref", "refs/heads/main", "main~1");
    expect((await integrate()).ok).toBe(false);
    expect(await log(bare)).toEqual(["Initial commit"]);
  });

  test("a push the remote refuses is a failure with an inbox item, and the local base stays", async () => {
    await openStore();
    const { clone } = await implemented();
    await refusePushes();
    await approve(409);
    expect(items().map((i) => i.kind)).toEqual(["integration_failed"]);
    expect(items()[0]?.reason).toContain("main is protected");
    expect(await log(bare)).toEqual(["Initial commit"]);
    expect(await log(clone)).toEqual(["Initial commit"]);
  });

  test("the clone's pre-push hook doesn't run", async () => {
    await openStore();
    const { clone } = await implemented();
    const hook = join(clone, ".git/hooks/pre-push");
    await mkdir(join(clone, ".git/hooks"), { recursive: true });
    await writeFile(hook, "#!/bin/sh\necho 'hook ran' >&2\nexit 1\n");
    await chmod(hook, 0o755);
    // The hook works: a push of the person's own runs it.
    await expect(git(clone, "push", "origin", "main:other")).rejects.toThrow("hook ran");
    expect(await integrate()).toMatchObject({ ok: true, result: "merged" });
    expect(await log(bare)).toEqual(["DASH-1: Say hello", "Initial commit"]);
  });

  test("a local base with commits of its own is left alone, with a warning in the answer", async () => {
    await openStore();
    const { clone } = await implemented();
    await commit(clone, "mine.txt", "mine\n", "My own work");
    const body = await approve(200);
    expect((body.ticket as Ticket).status).toBe("done");
    expect(body.warnings).toEqual([
      { message: expect.stringContaining("has commits of its own and was left as it is") },
    ]);
    expect(await log(clone)).toEqual(["My own work", "Initial commit"]);
    // The person's commit isn't pushed.
    expect(await log(bare)).toEqual(["DASH-1: Say hello", "Initial commit"]);
  });

  test("changes in the clone the fast-forward would overwrite: pushed, with a warning", async () => {
    await openStore();
    const { clone } = await implemented();
    await writeFile(join(clone, "feature.txt"), "mine, not committed\n");
    const outcome = await integrate();
    expect(outcome).toMatchObject({
      ok: true,
      result: "merged",
      warning: expect.stringContaining("can't move to the squash commit"),
    });
    expect(await readFile(join(clone, "feature.txt"), "utf8")).toBe("mine, not committed\n");
    expect(await log(clone)).toEqual(["Initial commit"]);
    expect(await log(bare)).toEqual(["DASH-1: Say hello", "Initial commit"]);
  });

  test("a push that landed before the local base followed: the next Approve lets it follow", async () => {
    await openStore();
    const { clone } = await implemented();
    await integrate();
    await git(clone, "reset", "-q", "--hard", "HEAD~1");
    expect(await integrate()).toEqual({ ok: true, result: "unchanged" });
    expect(await log(clone)).toEqual(["DASH-1: Say hello", "Initial commit"]);
    expect(await log(bare)).toEqual(["DASH-1: Say hello", "Initial commit"]);
  });

  test("a review that closes the ticket puts the warning in its auto_done item", async () => {
    await openStore(PUSH_BASE, { status: "agent_review" });
    const { clone } = await implemented();
    await commit(clone, "mine.txt", "mine\n", "My own work");
    const run = await store.writeRun({
      id: "r_rev",
      kind: "review",
      project: "dash",
      ticket: "DASH-1",
      profile: "reviewer",
      node: "gpu-box",
      terminal: "gpu-box/t2",
      worktree: "/elsewhere/DASH-1-review",
      branch: "board/DASH-1",
      state: "working",
      base: "main@3f2c1a0",
      head: "board/DASH-1@9e8d7b6",
      started_at: "2026-12-01T11:10:00Z",
      ended_at: null,
    });
    const result = await submitReview(
      store,
      { runtime, topology },
      run,
      "DASH-1",
      { verdict: "pass", risk: "low", criteria: [], findings: [] },
      NOW,
    );
    expect(result.ticket.status).toBe("done");
    expect(items()).toMatchObject([
      {
        kind: "auto_done",
        reason: expect.stringMatching(/^closed without human review; .*commits of its own/),
      },
    ]);
  });
});

describe("push_base on GitHub", () => {
  let github: FakeGitHub;

  /** The project on GitHub, whose `git@github.com:` address is the bare repository for the node's fetch. */
  async function onGitHub(configured = true): Promise<Checkout> {
    await writeFile(
      join(home, ".gitconfig"),
      `[url "${bare}"]\n\tinsteadOf = git@github.com:example/dash.git\n`,
    );
    const keys = appKeyPair();
    const keyFile = join(root, "app.pem");
    await writeFile(keyFile, keys.privateKey, { mode: 0o600 });
    github = new FakeGitHub({ appId: 42, publicKey: keys.publicKey, now: () => NOW });
    github.repo("example/dash");
    github.install({
      id: 7,
      account: "example",
      permissions: { contents: "write", pull_requests: "write", checks: "write", metadata: "read" },
    });
    await openStore(PUSH_BASE, {
      repo: "git@github.com:example/dash.git",
      global: {
        ...NODES,
        ...(configured ? { github: { app_id: 42, private_key_file: keyFile } } : {}),
      },
    });
    app = new GitHubAppService({
      config: () => store.global?.github,
      home,
      apiUrl: github.url,
      fetch: github.fetch,
      now: () => NOW,
    });
    return implemented();
  }

  test("pushes with the App's token for that push only, and the local base follows", async () => {
    const { clone } = await onGitHub();
    const upstream = await git(bare, "rev-parse", "main");
    await approve(200);
    expect(ticket().status).toBe("done");
    const expected = ["DASH-1: Say hello", "Initial commit"];
    expect(await log(bare)).toEqual(expected);
    expect(await log(clone)).toEqual(expected);
    expect(await log(clone, "origin/main")).toEqual(expected);

    expect(githubPushes).toHaveLength(1);
    const [push] = githubPushes;
    const token = push?.env?.[PUSH_TOKEN_ENV] as string;
    expect(token).toBeTruthy();
    expect(push?.argv.join(" ")).not.toContain(token);
    expect(push?.argv).toContain("credential.helper=");
    expect(push?.argv).toContain(`--force-with-lease=refs/heads/main:${upstream}`);
    expect(github.liveTokens()).not.toContain(token);
  });

  test("a clone whose origin is another repository keeps its origin/<base>", async () => {
    const { clone } = await onGitHub();
    // Its own address: from Git 2.56 on, a push to a remote's address moves that remote's branches too.
    const other = join(root, "other.git");
    await git(root, "clone", "-q", "--bare", bare, other);
    await git(clone, "remote", "set-url", "origin", other);
    expect(await integrate()).toMatchObject({ ok: true, result: "merged" });
    expect(await log(bare)).toEqual(["DASH-1: Say hello", "Initial commit"]);
    expect(await log(clone)).toEqual(["DASH-1: Say hello", "Initial commit"]);
    expect(await log(clone, "origin/main")).toEqual(["Initial commit"]);
  });

  test("a push GitHub refuses is a failure with an inbox item", async () => {
    const { clone } = await onGitHub();
    await refusePushes();
    await approve(409);
    expect(items().map((i) => i.kind)).toEqual(["integration_failed"]);
    expect(items()[0]?.reason).toContain("the remote refused the push to main");
    expect(await log(clone)).toEqual(["Initial commit"]);
  });

  test("a remote that moved meanwhile is a failure", async () => {
    const { clone } = await onGitHub();
    beforePush = () => pushElsewhere("Meanwhile");
    expect(reason(await integrate())).toContain("the remote refused the push to main");
    expect(await log(bare)).toEqual(["Meanwhile", "Initial commit"]);
    expect(await log(clone)).toEqual(["Initial commit"]);
  });

  test("without the App nothing is pushed with the node's credentials", async () => {
    await onGitHub(false);
    expect(reason(await integrate())).toContain("the board's GitHub App, which isn't set up");
    expect(await log(bare)).toEqual(["Initial commit"]);
  });
});
