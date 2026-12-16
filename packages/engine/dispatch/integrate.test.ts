/**
 * The `integrate` effect (§8.5) with temporary git repositories: the fake
 * runtime runs each `exec` on this machine, so the modes `none`, `merge`
 * and `push` act on a real clone, including a merge that conflicts. Then
 * how the engine enters an `integrate` state: the person's approval and a
 * review that closes the ticket both wait for the branch, and a branch that
 * doesn't integrate leaves the ticket in human review with an
 * `integration_failed` item.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Project, Review, Run, Ticket } from "@herdr-board/core";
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
import { prepareCheckout } from "./checkout.ts";
import { Dispatcher } from "./dispatcher.ts";
import {
  type IntegrateOptions,
  integrateTicket,
  integrationFallback,
  integrationPlan,
  isGitHubRemote,
  moveTurn,
} from "./integrate.ts";
import { settleReviews, submitReview } from "./review.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const TOKEN = "test-token-0123456789";
const GLOBAL: GlobalConfig = {
  default_node: "gpu-box",
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
};
const topology = Topology.fromConfig(GLOBAL);

let root: string;
let home: string;
let origin: string;
let dataDir: string;
let store: Store;
let server: EngineServer | undefined;

/** Runs a command on this machine, as a node would, with a test identity for git. */
async function sh(argv: string[], cwd?: string): Promise<Partial<ExecResult>> {
  const proc = Bun.spawn(argv, {
    cwd: cwd ?? root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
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

async function must(argv: string[], cwd?: string): Promise<string> {
  const result = await sh(argv, cwd);
  if (result.code !== 0) throw new Error(`${argv.join(" ")}: ${result.stderr}`);
  return result.stdout ?? "";
}

function localRuntime(): FakeRuntime {
  return new FakeRuntime({ topology }).onExec((_node, argv, options) => sh(argv, options.cwd));
}

/** Writes `file` with `text` in `dir` and commits it there. */
async function commit(dir: string, file: string, text: string, message = `Change ${file}`) {
  await writeFile(join(dir, file), text);
  await must(["git", "-C", dir, "add", file]);
  await must(["git", "-C", dir, "commit", "-q", "-m", message]);
}

async function openStore(
  statuses: Record<string, string>,
  settings = "",
  global: GlobalConfig = GLOBAL,
  repo = origin,
): Promise<void> {
  await mkdir(join(dataDir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dataDir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "${repo}"\nbase_branch = "main"\n${settings}`,
  );
  for (const [key, status] of Object.entries(statuses)) {
    await writeFile(
      join(dataDir, `projects/dash/tickets/${key}.md`),
      [
        "---",
        `key: ${key}`,
        "type: task",
        `title: Ticket ${key}`,
        `status: ${status}`,
        "created: 2026-11-30T10:00:00Z",
        "updated: 2026-11-30T10:00:00Z",
        "---",
        "Do it.",
        "",
      ].join("\n"),
    );
  }
  store = await Store.open({ dataDir, global, watch: false });
}

function project(): Project {
  return store.project("dash") as Project;
}

function ticket(key = "DASH-1"): Ticket {
  return store.ticket("dash", key) as Ticket;
}

/** The ticket's worktree and branch in the clone on gpu-box, with one commit, and its run. */
async function implemented(key = "DASH-1", file = "feature.txt", text = "feature\n") {
  const runtime = localRuntime();
  const checkout = await prepareCheckout(runtime, {
    node: "gpu-box",
    project: project(),
    ticket: key,
    brief: `# ${key}\n`,
  });
  await commit(checkout.worktree, file, text, `Work on ${key}`);
  await store.writeRun({
    id: `r_impl_${key}`,
    kind: "implement",
    project: "dash",
    ticket: key,
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t1",
    worktree: checkout.worktree,
    branch: `board/${key}`,
    state: "submitted",
    submitted_at: "2026-12-01T11:00:00Z",
    started_at: "2026-12-01T10:00:00Z",
    ended_at: "2026-12-01T11:01:00Z",
  });
  return checkout;
}

function options(runtime = localRuntime()): IntegrateOptions {
  return { runtime, topology };
}

const log = (dir: string, ref = "main") =>
  must(["git", "-C", dir, "log", "--format=%s", ref]).then((out) => out.trim().split("\n"));

beforeEach(async () => {
  // Resolved, as git reports it (on macOS the temporary folder is behind a symlink).
  root = await realpath(await tempDir());
  home = join(root, "home");
  origin = join(root, "origin");
  dataDir = join(root, "data");
  await must(["mkdir", "-p", home, origin, dataDir]);
  await must(["git", "init", "-q", "-b", "main", origin]);
  await commit(origin, "README.md", "one\n", "Initial commit");
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  await store?.close();
  await removeDir(root);
});

describe("integrate modes (§8.5) on a temporary clone", () => {
  test("none: the branch is left as it is, and nothing runs on the node", async () => {
    await openStore({ "DASH-1": "human_review" }, '[integrate]\nmode = "none"\n');
    const checkout = await implemented();
    const runtime = localRuntime();
    expect(integrationPlan(store, project(), ticket())).toBeUndefined();
    expect(await integrateTicket(options(runtime), store, project(), ticket())).toEqual({
      ok: true,
      result: "skipped",
    });
    expect(runtime.callsOf("exec")).toEqual([]);
    expect(await log(checkout.clone)).toEqual(["Initial commit"]);
  });

  test("merge (the default): one squash commit on main, with the key and title", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented();
    await commit(checkout.worktree, "more.txt", "more\n", "More work");
    expect(integrationPlan(store, project(), ticket())).toEqual({ mode: "merge", node: "gpu-box" });

    const outcome = await integrateTicket(options(), store, project(), ticket());
    expect(outcome).toMatchObject({ ok: true, result: "merged" });
    expect(await log(checkout.clone)).toEqual(["DASH-1: Ticket DASH-1", "Initial commit"]);
    // main is checked out in the clone: its files moved with it, nothing left over.
    expect(await readFile(join(checkout.clone, "feature.txt"), "utf8")).toBe("feature\n");
    expect(await must(["git", "-C", checkout.clone, "status", "--porcelain"])).toBe("");
    expect(await must(["git", "-C", checkout.clone, "worktree", "list"])).not.toContain(
      "integrate",
    );
    // The branch stays; the squash commit has its changes.
    expect(await log(checkout.clone, "board/DASH-1")).toContain("More work");
    expect(
      (await must(["git", "-C", checkout.clone, "show", "--name-only", "--format=", "main"]))
        .trim()
        .split("\n")
        .sort(),
    ).toEqual(["feature.txt", "more.txt"]);

    // Integrating again changes nothing.
    expect(await integrateTicket(options(), store, project(), ticket())).toEqual({
      ok: true,
      result: "unchanged",
    });
    expect(await log(checkout.clone)).toHaveLength(2);
  });

  test("merge into a base no worktree has checked out moves the branch only", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented();
    await must(["git", "-C", checkout.clone, "checkout", "-q", "--detach"]);
    const outcome = await integrateTicket(options(), store, project(), ticket());
    expect(outcome).toMatchObject({ ok: true, result: "merged" });
    expect(await log(checkout.clone)).toEqual(["DASH-1: Ticket DASH-1", "Initial commit"]);
    expect((await sh(["test", "-e", join(checkout.clone, "feature.txt")])).code).not.toBe(0);
  });

  test("merge onto the remote's newer base: the squash holds only the ticket's changes", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented();
    await commit(origin, "upstream.txt", "upstream\n", "Upstream change");
    const outcome = await integrateTicket(options(), store, project(), ticket());
    expect(outcome).toMatchObject({ ok: true, result: "merged" });
    expect(await log(checkout.clone)).toEqual([
      "DASH-1: Ticket DASH-1",
      "Upstream change",
      "Initial commit",
    ]);
    expect(
      (
        await must(["git", "-C", checkout.clone, "show", "--name-only", "--format=", "main"])
      ).trim(),
    ).toBe("feature.txt");
  });

  test("merge with a conflict fails, naming the file; main and the clone stay as they were", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented("DASH-1", "README.md", "two\n");
    await commit(checkout.clone, "README.md", "three\n", "Meanwhile on main");
    const before = await must(["git", "-C", checkout.clone, "rev-parse", "main"]);

    const outcome = await integrateTicket(options(), store, project(), ticket());
    expect(outcome).toEqual({
      ok: false,
      reason: "board/DASH-1 doesn't merge cleanly into main: conflicts in README.md",
    });
    expect(await must(["git", "-C", checkout.clone, "rev-parse", "main"])).toBe(before);
    expect(await must(["git", "-C", checkout.clone, "status", "--porcelain"])).toBe("");
    expect(await must(["git", "-C", checkout.clone, "worktree", "list"])).not.toContain(
      "integrate",
    );
  });

  test("merge never overwrites the person's changes in the clone", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented();
    await writeFile(join(checkout.clone, "feature.txt"), "mine, not committed\n");
    const before = await must(["git", "-C", checkout.clone, "rev-parse", "main"]);

    const outcome = await integrateTicket(options(), store, project(), ticket());
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.reason).toContain(`main is checked out at ${checkout.clone}`);
    expect(await must(["git", "-C", checkout.clone, "rev-parse", "main"])).toBe(before);
    expect(await readFile(join(checkout.clone, "feature.txt"), "utf8")).toBe(
      "mine, not committed\n",
    );
  });

  test("push: the branch goes to the remote; no pull request for a remote that isn't GitHub", async () => {
    await openStore({ "DASH-1": "human_review" }, '[integrate]\nmode = "push"\n');
    const checkout = await implemented();
    const runtime = localRuntime();
    expect(await integrateTicket(options(runtime), store, project(), ticket())).toEqual({
      ok: true,
      result: "pushed",
    });
    expect(await log(origin, "board/DASH-1")).toEqual(["Work on DASH-1", "Initial commit"]);
    expect(await log(origin)).toEqual(["Initial commit"]);
    expect(await log(checkout.clone)).toEqual(["Initial commit"]);
    expect(runtime.callsOf("exec").some((c) => c.argv[0] === "gh")).toBe(false);
  });

  test("push to a remote that refuses fails", async () => {
    await openStore({ "DASH-1": "human_review" }, '[integrate]\nmode = "push"\n');
    await implemented();
    await removeDir(origin);
    const outcome = await integrateTicket(options(), store, project(), ticket());
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.reason).toStartWith("pushing board/DASH-1 failed:");
  });

  test("a clone without the ticket's branch fails, naming it", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented();
    await must(["git", "-C", checkout.clone, "worktree", "remove", "--force", checkout.worktree]);
    await must(["git", "-C", checkout.clone, "branch", "-q", "-D", "board/DASH-1"]);
    const outcome = await integrateTicket(options(), store, project(), ticket());
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.reason).toContain("has no branch board/DASH-1");
    expect(await log(checkout.clone)).toEqual(["Initial commit"]);
  });

  test("a ticket whose runs never checked out a branch has nothing to integrate", async () => {
    await openStore({ "DASH-1": "human_review" });
    await store.writeRun({
      id: "r_failed",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "gpu-box",
      terminal: null,
      worktree: null,
      branch: null,
      state: "failed",
      error: "gpu-box is unreachable",
      started_at: "2026-12-01T10:00:00Z",
      ended_at: "2026-12-01T10:00:01Z",
    });
    const runtime = localRuntime();
    expect(await integrateTicket(options(runtime), store, project(), ticket())).toEqual({
      ok: true,
      result: "skipped",
    });
    expect(runtime.callsOf("exec")).toEqual([]);
  });
});

describe("push with GitHub (§8.5)", () => {
  /** A node whose clone's remote is `remote` (on GitHub); `gh` answers as given. */
  function github(
    gh: Partial<ExecResult> | "missing",
    remote = "git@github.com:example/dash.git",
  ): FakeRuntime {
    return new FakeRuntime({ topology }).onExec((_node, argv) => {
      const line = argv.join(" ");
      if (argv[0] === "sh" && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
      if (line.includes("remote get-url")) return { stdout: `${remote}\n` };
      if (line === "sh -c command -v gh") return gh === "missing" ? { code: 1 } : {};
      if (argv[0] === "gh") return gh === "missing" ? { code: 127 } : gh;
      return {};
    });
  }

  test("opens a pull request into the base branch, in the clone", async () => {
    await openStore({ "DASH-1": "human_review" }, '[integrate]\nmode = "push"\n');
    await store.writeRun({
      id: "r_impl",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "gpu-box",
      terminal: "gpu-box/t1",
      worktree: "/home/dev/worktrees/dash/DASH-1",
      branch: "board/DASH-1",
      state: "submitted",
      started_at: "2026-12-01T10:00:00Z",
      ended_at: "2026-12-01T10:01:00Z",
    });
    const runtime = github({ stdout: "https://github.com/example/dash/pull/7\n" });
    expect(await integrateTicket(options(runtime), store, project(), ticket())).toEqual({
      ok: true,
      result: "pushed",
      pullRequest: "https://github.com/example/dash/pull/7",
    });
    const execs = runtime.callsOf("exec");
    const clone = "/home/dev/.herdr-board/repos/dash";
    expect(execs.find((c) => c.argv[1] === "-C" && c.argv[3] === "push")?.argv).toEqual([
      "git",
      "-C",
      clone,
      "push",
      "origin",
      "board/DASH-1:board/DASH-1",
    ]);
    const pr = execs.find((c) => c.argv[0] === "gh");
    expect(pr?.argv.slice(0, 9)).toEqual([
      "gh",
      "pr",
      "create",
      "--head",
      "board/DASH-1",
      "--base",
      "main",
      "--title",
      "DASH-1: Ticket DASH-1",
    ]);
    expect(pr?.options.cwd).toBe(clone);

    // One already open is fine; another failure isn't.
    const again = github({ code: 1, stderr: "a pull request for branch already exists" });
    expect(await integrateTicket(options(again), store, project(), ticket())).toMatchObject({
      ok: true,
    });
    const denied = github({ code: 1, stderr: "HTTP 403" });
    expect(await integrateTicket(options(denied), store, project(), ticket())).toEqual({
      ok: false,
      reason: "board/DASH-1 is pushed, but opening a pull request failed: HTTP 403",
    });
    // Without gh, the push is all.
    const plain = github("missing");
    expect(await integrateTicket(options(plain), store, project(), ticket())).toEqual({
      ok: true,
      result: "pushed",
    });
    expect(plain.callsOf("exec").some((c) => c.argv[0] === "gh")).toBe(false);
  });

  test("with the board's GitHub App, the push carries a token for that push only (§8.6)", async () => {
    await openStore(
      { "DASH-1": "human_review" },
      '[integrate]\nmode = "push"\n',
      GLOBAL,
      "git@github.com:example/dash.git",
    );
    await store.writeRun({
      id: "r_impl",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "gpu-box",
      terminal: "gpu-box/t1",
      worktree: "/home/dev/worktrees/dash/DASH-1",
      branch: "board/DASH-1",
      state: "submitted",
      started_at: "2026-12-01T10:00:00Z",
      ended_at: "2026-12-01T10:01:00Z",
    });
    const keys = appKeyPair();
    const fake = new FakeGitHub({ appId: 42, publicKey: keys.publicKey });
    fake.install({
      id: 9,
      account: "example",
      permissions: { contents: "write", pull_requests: "write", checks: "write", metadata: "read" },
    });
    const keyFile = join(root, "github-app.pem");
    await writeFile(keyFile, keys.privateKey, { mode: 0o600 });
    let configured = true;
    const app = new GitHubAppService({
      config: () => (configured ? { app_id: 42, private_key_file: keyFile } : undefined),
      home,
      apiUrl: fake.url,
      fetch: fake.fetch,
    });
    const runtime = github("missing");
    expect(
      await integrateTicket({ ...options(runtime), github: app }, store, project(), ticket()),
    ).toEqual({ ok: true, result: "pushed" });
    const push = runtime.callsOf("exec").find((c) => c.argv.includes("push"));
    expect(push?.argv.slice(-2)).toEqual([
      "https://github.com/example/dash.git",
      "refs/heads/board/DASH-1:refs/heads/board/DASH-1",
    ]);
    const token = fake.tokens.at(-1);
    expect(token).toMatchObject({ repositories: ["dash"], revoked: true });
    expect(push?.options.env?.[PUSH_TOKEN_ENV]).toBe(token?.token as string);
    // Then the clone's origin/board/DASH-1 is moved to what was pushed.
    const execs = runtime.callsOf("exec");
    expect(execs[execs.indexOf(push as (typeof execs)[number]) + 1]?.argv).toEqual([
      "git",
      "-C",
      "/home/dev/.herdr-board/repos/dash",
      "update-ref",
      "refs/remotes/origin/board/DASH-1",
      "refs/heads/board/DASH-1",
    ]);
    // No other command on the node saw it.
    const others = runtime.calls.filter((c) => c !== push);
    expect(JSON.stringify(others)).not.toContain(token?.token as string);

    // An App that is set up but can't be used fails the push; it doesn't fall back.
    await writeFile(keyFile, "broken\n");
    const broken = github("missing");
    const failed = await integrateTicket(
      { ...options(broken), github: app },
      store,
      project(),
      ticket(),
    );
    expect(!failed.ok && failed.reason).toStartWith(
      `pushing board/DASH-1 failed: [github] private_key_file ${keyFile} isn't the App's RSA private key`,
    );
    expect(broken.callsOf("exec").some((c) => c.argv.includes("push"))).toBe(false);
    // Without [github], the node's own credentials push to origin, as before.
    configured = false;
    const plain = github("missing");
    expect(
      await integrateTicket({ ...options(plain), github: app }, store, project(), ticket()),
    ).toMatchObject({ ok: true });
    expect(plain.callsOf("exec").find((c) => c.argv.includes("push"))?.argv).toEqual([
      "git",
      "-C",
      "/home/dev/.herdr-board/repos/dash",
      "push",
      "origin",
      "board/DASH-1:board/DASH-1",
    ]);
  });

  test("the project's repo, not the clone's origin, decides whether the App pushes, as board doctor checks it", async () => {
    const run = {
      id: "r_impl",
      kind: "implement" as const,
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "gpu-box",
      terminal: "gpu-box/t1",
      worktree: "/home/dev/worktrees/dash/DASH-1",
      branch: "board/DASH-1",
      state: "submitted" as const,
      started_at: "2026-12-01T10:00:00Z",
      ended_at: "2026-12-01T10:01:00Z",
    };
    const keys = appKeyPair();
    const fake = new FakeGitHub({ appId: 42, publicKey: keys.publicKey });
    fake.install({ id: 9, account: "example", permissions: { contents: "write" } });
    const keyFile = join(root, "github-app.pem");
    await writeFile(keyFile, keys.privateKey, { mode: 0o600 });
    const app = new GitHubAppService({
      config: () => ({ app_id: 42, private_key_file: keyFile }),
      home,
      apiUrl: fake.url,
      fetch: fake.fetch,
    });

    // `repo` on GitHub, `origin` a fork: the push goes to `repo` with the
    // App's token, and the fork's origin/board/DASH-1 stays where it was.
    await openStore(
      { "DASH-1": "human_review" },
      '[integrate]\nmode = "push"\n',
      GLOBAL,
      "https://github.com/example/dash",
    );
    await store.writeRun(run);
    const fork = github("missing", "git@github.com:someone/dash.git");
    expect(
      await integrateTicket({ ...options(fork), github: app }, store, project(), ticket()),
    ).toEqual({ ok: true, result: "pushed" });
    const execs = fork.callsOf("exec").map((c) => c.argv);
    expect(execs.find((argv) => argv.includes("push"))?.slice(-2)).toEqual([
      "https://github.com/example/dash.git",
      "refs/heads/board/DASH-1:refs/heads/board/DASH-1",
    ]);
    expect(execs.some((argv) => argv.includes("update-ref"))).toBe(false);
    expect(fake.tokens.at(-1)).toMatchObject({ repositories: ["dash"], revoked: true });

    // `repo` not on GitHub (doctor checks no App for it), `origin` on
    // GitHub: the node's own credentials push to origin, with no token.
    await store.close();
    await openStore({ "DASH-1": "human_review" }, '[integrate]\nmode = "push"\n');
    const minted = fake.tokens.length;
    const plain = github("missing");
    expect(
      await integrateTicket({ ...options(plain), github: app }, store, project(), ticket()),
    ).toMatchObject({ ok: true });
    expect(plain.callsOf("exec").find((c) => c.argv.includes("push"))?.argv).toEqual([
      "git",
      "-C",
      "/home/dev/.herdr-board/repos/dash",
      "push",
      "origin",
      "board/DASH-1:board/DASH-1",
    ]);
    expect(fake.tokens.length).toBe(minted);
  });

  test("GitHub remotes", () => {
    expect(isGitHubRemote("git@github.com:aron98/herdr-project-dashboard.git")).toBe(true);
    expect(isGitHubRemote("https://github.com/example/dash.git\n")).toBe(true);
    expect(isGitHubRemote("ssh://git@github.com/example/dash")).toBe(true);
    expect(isGitHubRemote("git@gitlab.com:example/dash.git")).toBe(false);
    expect(isGitHubRemote("https://example.com/github.com/dash.git")).toBe(false);
    expect(isGitHubRemote("/srv/git/dash")).toBe(false);
  });
});

describe("entering an integrate state", () => {
  async function serve(runtime: FakeRuntime): Promise<void> {
    server = startServer({
      store,
      humanToken: TOKEN,
      bind: "127.0.0.1:0",
      now: () => NOW,
      runtime,
      nodes: new NodesService(topology, runtime, { now: () => NOW }),
    });
  }

  async function approve(status: number) {
    if (!server) throw new Error("serve first");
    const response = await fetch(new URL("/v1/tickets/DASH-1/transition", server.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "done" }),
    });
    expect(response.status).toBe(status);
    return (await response.json()) as Record<string, unknown>;
  }

  const items = () =>
    inboxItems(store, NOW)
      .filter((i) => i.ticket === "DASH-1")
      .map((i) => i.kind);

  test("the person's approval merges the branch, then closes the ticket", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented();
    await serve(localRuntime());
    const body = await approve(200);
    expect((body.ticket as Ticket).status).toBe("done");
    expect(await log(checkout.clone)).toEqual(["DASH-1: Ticket DASH-1", "Initial commit"]);
  });

  test("a conflict leaves the ticket in human review, with integration_failed instead of human_review", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented("DASH-1", "README.md", "two\n");
    await commit(checkout.clone, "README.md", "three\n");
    await serve(localRuntime());
    expect(items()).toEqual(["human_review"]);

    const body = await approve(409);
    expect(body).toMatchObject({
      error: {
        code: "integration_failed",
        details: { ticket: "DASH-1", status: "human_review" },
      },
    });
    expect(ticket().status).toBe("human_review");
    expect(items()).toEqual(["integration_failed"]);
    const notice = store.inbox().notices?.[0];
    expect(notice).toMatchObject({ kind: "integration_failed", status: "human_review" });
    expect(notice?.reason).toContain("conflicts in README.md");
  });

  test("approving again after a failure keeps one integration_failed item, with the latest reason", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented("DASH-1", "README.md", "two\n");
    await commit(checkout.clone, "README.md", "three\n");
    await serve(localRuntime());
    await approve(409);
    await approve(409);
    expect(items()).toEqual(["integration_failed"]);
    expect(store.inbox().notices).toHaveLength(1);
  });

  /** A local runtime that runs `during` as the squash merge starts. */
  function racing(during: () => Promise<unknown>): FakeRuntime {
    let once = false;
    return new FakeRuntime({ topology }).onExec(async (_node, argv, options) => {
      if (!once && argv.includes("--squash")) {
        once = true;
        await during();
      }
      return sh(argv, options.cwd);
    });
  }

  test("an edit during the merge doesn't keep a merged ticket from closing", async () => {
    await mkdir(join(dataDir, "projects/dash"), { recursive: true });
    await writeFile(
      join(dataDir, "projects/dash/workflow.toml"),
      [
        "[[states]]",
        'id = "todo"',
        'name = "To do"',
        'category = "todo"',
        "[[states]]",
        'id = "human_review"',
        'name = "Human review"',
        'category = "review"',
        'on_enter = [{ effect = "notify" }]',
        "[[states]]",
        'id = "done"',
        'name = "Done"',
        'category = "done"',
        'on_enter = [{ effect = "integrate" }]',
        "[[transitions]]",
        'from = "todo"',
        'to = "human_review"',
        'actor = ["human"]',
        "[[transitions]]",
        'from = "human_review"',
        'to = "done"',
        'actor = ["human"]',
        'guards = ["not_before_passed"]',
        "",
      ].join("\n"),
    );
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented();
    // The guard would refuse the move after this edit; the merge has happened by then.
    await serve(
      racing(() =>
        store.updateTicket("dash", "DASH-1", (t) => ({ ...t, not_before: "2027-01-01" }), "human"),
      ),
    );
    const body = await approve(200);
    expect((body.ticket as Ticket).status).toBe("done");
    expect(await log(checkout.clone)).toEqual(["DASH-1: Ticket DASH-1", "Initial commit"]);
  });

  test("a ticket moved elsewhere during the merge stays there, and the 409 says it merged", async () => {
    await openStore({ "DASH-1": "human_review" });
    await implemented();
    await serve(
      racing(() =>
        store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "cancelled" }), "human"),
      ),
    );
    const body = await approve(409);
    expect(body).toMatchObject({ error: { code: "transition_rejected" } });
    expect((body.error as { message: string }).message).toContain(
      "DASH-1's branch was integrated, but the ticket moved from human_review to cancelled",
    );
    expect(ticket().status).toBe("cancelled");
  });

  test("another move of the ticket waits until the merge and its move are done", async () => {
    await openStore({ "DASH-1": "human_review" });
    await implemented();
    let waiting: Promise<string> | undefined;
    await serve(
      racing(async () => {
        // The move after a review (or another click) asked for mid-merge.
        waiting = moveTurn("dash", "DASH-1", async () => ticket().status);
      }),
    );
    await approve(200);
    expect(await waiting).toBe("done");
  });

  async function decideApprove(status: number) {
    if (!server) throw new Error("serve first");
    const response = await fetch(new URL("/v1/tickets/DASH-1/decision", server.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(response.status).toBe(status);
    return (await response.json()) as Record<string, unknown>;
  }

  test("the person's Approve decision merges the branch, then closes the ticket and stores the decision", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented();
    await serve(localRuntime());
    const body = await decideApprove(200);
    expect((body.ticket as Ticket).status).toBe("done");
    expect(body.decision).toMatchObject({ decision: "approve", from: "human_review", to: "done" });
    expect(await log(checkout.clone)).toEqual(["DASH-1: Ticket DASH-1", "Initial commit"]);
  });

  test("an Approve decision whose branch conflicts is a 409 integration_failed and decides nothing", async () => {
    await openStore({ "DASH-1": "human_review" });
    const checkout = await implemented("DASH-1", "README.md", "two\n");
    await commit(checkout.clone, "README.md", "three\n");
    await serve(localRuntime());

    const body = await decideApprove(409);
    expect(body).toMatchObject({
      error: {
        code: "integration_failed",
        details: { ticket: "DASH-1", status: "human_review" },
      },
    });
    expect(ticket().status).toBe("human_review");
    expect(store.decisions("dash")).toEqual([]);
    expect(items()).toEqual(["integration_failed"]);
  });

  test("a move the workflow refuses doesn't merge", async () => {
    await openStore({ "DASH-1": "in_progress" });
    const checkout = await implemented();
    const runtime = localRuntime();
    await serve(runtime);
    await approve(409);
    expect(runtime.callsOf("exec")).toEqual([]);
    expect(await log(checkout.clone)).toEqual(["Initial commit"]);
  });

  /** A review run of DASH-1 that has its worktree, about to submit. */
  async function reviewRun(): Promise<Run> {
    return store.writeRun({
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
  }

  test("a review that closes the ticket merges first; auto_done follows", async () => {
    await openStore({ "DASH-1": "agent_review" });
    const checkout = await implemented();
    const result = await submitReview(
      store,
      options(),
      await reviewRun(),
      "DASH-1",
      { verdict: "pass", risk: "low", criteria: [], findings: [] },
      NOW,
    );
    expect(result.ticket.status).toBe("done");
    expect(await log(checkout.clone)).toEqual(["DASH-1: Ticket DASH-1", "Initial commit"]);
    expect(items()).toEqual(["auto_done"]);
  });

  test("a review's merge is followed by its move even if an edit changed the guards meanwhile", async () => {
    await openStore({ "DASH-1": "agent_review" });
    const checkout = await implemented();
    // High risk would send the ticket to human review, but its branch is merged by then.
    const runtime = racing(() =>
      store.updateTicket("dash", "DASH-1", (t) => ({ ...t, risk: "high" }), "human"),
    );
    const result = await submitReview(
      store,
      options(runtime),
      await reviewRun(),
      "DASH-1",
      { verdict: "pass", risk: "low", criteria: [], findings: [] },
      NOW,
    );
    expect(result.ticket.status).toBe("done");
    expect(await log(checkout.clone)).toEqual(["DASH-1: Ticket DASH-1", "Initial commit"]);
  });

  test("a review that would close a conflicting ticket sends it to human review", async () => {
    await openStore({ "DASH-1": "agent_review" });
    const checkout = await implemented("DASH-1", "README.md", "two\n");
    await commit(checkout.clone, "README.md", "three\n");
    const result = await submitReview(
      store,
      options(),
      await reviewRun(),
      "DASH-1",
      { verdict: "pass", risk: "low", criteria: [], findings: [] },
      NOW,
    );
    expect(result.ticket.status).toBe("human_review");
    expect(items()).toEqual(["integration_failed"]);
    expect(store.inbox().notices?.map((n) => n.kind)).toEqual(["integration_failed"]);
  });

  test("the fallback is the ticket's own human review state, else the first one", () => {
    const states = [
      { id: "agent_review", name: "A", category: "review" as const },
      {
        id: "human_review",
        name: "H",
        category: "review" as const,
        on_enter: [{ effect: "notify" as const }],
      },
      { id: "done", name: "D", category: "done" as const },
    ];
    expect(integrationFallback({ states }, "agent_review")).toBe("human_review");
    expect(integrationFallback({ states }, "human_review")).toBe("human_review");
    expect(integrationFallback({ states: [states[0], states[2]] as typeof states }, "done")).toBe(
      "done",
    );
  });
});

describe("tickets a stored review left behind (#54 follow-up, §8.2 step 4)", () => {
  /** A low-risk pass of DASH-1 stored without the move that follows it. */
  async function storedPass(submitted: string): Promise<void> {
    await store.addReview(
      "dash",
      "DASH-1",
      (round): Review => ({
        ticket: "DASH-1",
        round,
        run: "r_rev",
        profile: "reviewer",
        base: "main@3f2c1a0",
        head: "board/DASH-1@9e8d7b6",
        verdict: "pass",
        risk: "low",
        criteria: [],
        findings: [],
        submitted,
      }),
      "agent:r_rev",
    );
  }

  test("the dispatcher moves them on, once", async () => {
    await openStore({ "DASH-1": "agent_review" }, '[integrate]\nmode = "none"\n');
    await storedPass("2026-12-01T11:30:00Z");
    const runtime = new FakeRuntime({ topology });
    const dispatcher = new Dispatcher({
      store,
      runtime,
      nodes: new NodesService(topology, runtime, { now: () => NOW }),
      configDir: root,
      engineUrl: "http://127.0.0.1:7317",
      now: () => NOW,
      onError: (error) => {
        throw error;
      },
    });
    await dispatcher.pass();
    await dispatcher.settled();
    expect(ticket().status).toBe("done");
    expect(store.inbox().notices?.map((n) => n.kind)).toEqual(["auto_done"]);
    await dispatcher.pass();
    await dispatcher.settled();
    expect(store.inbox().notices).toHaveLength(1);
  });

  test("a merge for a review left behind doesn't hold up the dispatcher's pass", async () => {
    await openStore({ "DASH-1": "agent_review" });
    await storedPass("2026-12-01T11:30:00Z");
    await implemented();
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let merging = false;
    const runtime = new FakeRuntime({ topology }).onExec(async (_node, argv, opts) => {
      if (argv.includes("--squash")) {
        merging = true;
        await blocked;
      }
      return sh(argv, opts.cwd);
    });
    const dispatcher = new Dispatcher({
      store,
      runtime,
      nodes: new NodesService(topology, runtime, { now: () => NOW }),
      configDir: root,
      engineUrl: "http://127.0.0.1:7317",
      now: () => NOW,
      onError: (error) => {
        throw error;
      },
    });
    // The pass ends while the merge is still waiting.
    await dispatcher.pass();
    for (let i = 0; i < 100 && !merging; i++) await new Promise((r) => setTimeout(r, 10));
    expect(merging).toBe(true);
    expect(ticket().status).toBe("agent_review");
    // A second pass doesn't start a second merge of the same project's tickets.
    await dispatcher.pass();
    release();
    await dispatcher.settled();
    expect(ticket().status).toBe("done");
    expect(store.inbox().notices?.map((n) => n.kind)).toEqual(["auto_done"]);
  });

  test("a review older than the ticket's entry into the state moves nothing", async () => {
    await openStore({ "DASH-1": "agent_review" }, '[integrate]\nmode = "none"\n');
    await storedPass("2026-11-01T11:30:00Z");
    // The ticket came back with a later submission, which a new review reads.
    await store.writeRun({
      id: "r_impl",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "gpu-box",
      terminal: "gpu-box/t1",
      worktree: "/elsewhere/DASH-1",
      branch: "board/DASH-1",
      state: "submitted",
      submitted_at: "2026-12-01T11:00:00Z",
      started_at: "2026-12-01T10:00:00Z",
      ended_at: "2026-12-01T11:01:00Z",
    });
    expect(await settleReviews(store, project(), NOW, undefined)).toEqual([]);
    expect(ticket().status).toBe("agent_review");
  });

  test("a ticket an integration_failed notice explains stays", async () => {
    await openStore({ "DASH-1": "agent_review" });
    const checkout = await implemented("DASH-1", "README.md", "two\n");
    await commit(checkout.clone, "README.md", "three\n");
    await storedPass("2026-12-01T11:30:00Z");
    // A workflow without a human review state: the ticket stays where it is.
    await writeFile(
      join(dataDir, "projects/dash/workflow.toml"),
      [
        "[[states]]",
        'id = "todo"',
        'name = "To do"',
        'category = "todo"',
        "[[states]]",
        'id = "agent_review"',
        'name = "Agent review"',
        'category = "review"',
        'on_enter = [{ effect = "review", profile = "reviewer" }]',
        "[[states]]",
        'id = "done"',
        'name = "Done"',
        'category = "done"',
        'on_enter = [{ effect = "integrate" }]',
        "[[transitions]]",
        'from = "todo"',
        'to = "agent_review"',
        'actor = ["human"]',
        "[[transitions]]",
        'from = "agent_review"',
        'to = "done"',
        'actor = ["system"]',
        'guards = ["review_passed"]',
        "",
      ].join("\n"),
    );
    await store.close();
    store = await Store.open({ dataDir, global: GLOBAL, watch: false });
    expect(store.problems()).toEqual([]);

    const runtime = localRuntime();
    expect(await settleReviews(store, project(), NOW, options(runtime))).toEqual([]);
    expect(ticket().status).toBe("agent_review");
    expect(store.inbox().notices?.map((n) => [n.kind, n.status])).toEqual([
      ["integration_failed", "agent_review"],
    ]);
    const calls = runtime.callsOf("exec").length;
    await settleReviews(store, project(), NOW, options(runtime));
    expect(runtime.callsOf("exec")).toHaveLength(calls);
    expect(store.inbox().notices).toHaveLength(1);
  });
});
