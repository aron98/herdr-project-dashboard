/**
 * The pull request lifecycle (§8.5) against a fake GitHub, with real git:
 * the fake runtime runs each command on this machine, the project's
 * `git@github.com:example/dash.git` is a bare repository here (a `url.…
 * insteadOf` in the node's git config), and the App's push to
 * `https://github.com/example/dash.git` goes to it too. A ticket goes from
 * its submission to `done` through a draft, the review posted on it, ready,
 * the approval, auto-merge and the merge; a pull request merged by hand,
 * one closed without merging, Cancel and a failing step are followed as
 * §8.5 says.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_WORKFLOW,
  type GlobalConfig,
  type Project,
  type Run,
  serialiseWorkflowFile,
  type Ticket,
} from "@herdr-board/core";
import { appKeyPair, FakeGitHub, type FakePull } from "../../../test/fake-github/github.ts";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { type EngineServer, startServer } from "../api/server.ts";
import { briefFor } from "../dispatch/brief.ts";
import { prepareCheckout } from "../dispatch/checkout.ts";
import { submitReview } from "../dispatch/review.ts";
import { planRework } from "../dispatch/rework.ts";
import { submitRun } from "../dispatch/submit.ts";
import { NodesService, READINESS_CHECK } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { ProjectRemover } from "../projects/removal.ts";
import type { ExecResult } from "../runtime/types.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { board } from "../views/board.ts";
import { inboxItems } from "../views/inbox.ts";
import { ticketDetail } from "../views/tickets.ts";
import { GitHubAppService } from "./github/credentials.ts";
import { patchLines } from "./github/pulls.ts";
import { PUSH_TOKEN_ENV } from "./github/push.ts";
import { integrationOf } from "./integration.ts";
import { closedIssue, PullRequestFollower, prBody, reviewPost } from "./pull-requests.ts";

const TOKEN = "test-token-0123456789";
const REPO = "example/dash";
const REMOTE = "git@github.com:example/dash.git";
const PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  checks: "write",
  metadata: "read",
};

let clock: Date;
let root: string;
let home: string;
let bare: string;
let dataDir: string;
let keyFile: string;
let store: Store;
let github: FakeGitHub;
let app: GitHubAppService;
let runtime: FakeRuntime;
let follower: PullRequestFollower;
let server: EngineServer | undefined;
/** The App's pushes as the node ran them. */
let pushes: { argv: string[]; env: Record<string, string> | undefined }[];
let personToken: string | undefined;
/** How often the query of single checks was refused (see `checksRefused`). */
let checksAsked = 0;
/** While set, GitHub answers every request about the repository with its rate limit (429). */
let limited: boolean;
/** While set, GitHub answers GraphQL with its `RATE_LIMITED` error (200), the budget reset then. */
let graphqlLimited: Date | undefined;
/** While set, GitHub answers the query of a pull request's single checks with this status. */
let checksRefused: 429 | 502 | undefined;
/** Runs once, while a poll waits for GitHub's answer about the next pull request's single checks. */
let duringChecks: (() => Promise<void>) | undefined;
/** Sees each request to GitHub's API first; its answer, if any, is given instead of the fake's. */
let intercept: ((method: string, path: string) => Response | undefined) | undefined;

const tick = (ms = 60_000) => {
  clock = new Date(clock.getTime() + ms);
};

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

function git(...args: string[]): string {
  const proc = Bun.spawnSync(["git", "--git-dir", bare, ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
}

/** A merge of `other` into `branch` on GitHub, first parent `branch`, as "update branch" makes it. */
function mergeInto(branch: string, other: string): void {
  const tree = git("merge-tree", "--write-tree", branch, other);
  const as = ["-c", "user.name=GitHub", "-c", "user.email=noreply@example.com"];
  const commit = git(
    ...as,
    "commit-tree",
    tree,
    "-p",
    branch,
    "-p",
    other,
    "-m",
    `Merge ${other} into ${branch}`,
  );
  if (commit === "") throw new Error(`can't merge ${other} into ${branch}`);
  git("update-ref", `refs/heads/${branch}`, commit);
}

/** The files a pull request changes, with patches, from the bare repository. */
function filesOf(pull: FakePull): { filename: string; patch: string }[] {
  const diff = git("diff", "--no-color", `${pull.base}...${pull.head_sha}`);
  return diff
    .split(/^diff --git /m)
    .filter((part) => part.trim() !== "")
    .map((part) => {
      const filename = /^a\/(\S+) b\//.exec(part)?.[1] ?? "";
      const at = part.indexOf("\n@@");
      return { filename, patch: at < 0 ? "" : part.slice(at + 1) };
    });
}

const GLOBAL = (): GlobalConfig => ({
  default_node: "gpu-box",
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
  github: {
    app_id: 42,
    private_key_file: keyFile,
    ...(personToken !== undefined ? { person_token_file: join(root, "person-token") } : {}),
  },
});

async function openStore(
  status: string,
  settings = "",
  global: GlobalConfig | undefined = GLOBAL(),
): Promise<void> {
  await mkdir(join(dataDir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dataDir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "${REMOTE}"\nbase_branch = "main"\n${settings}`,
  );
  await writeFile(
    join(dataDir, "projects/dash/tickets/DASH-1.md"),
    [
      "---",
      "key: DASH-1",
      "type: task",
      "title: Say hello",
      `status: ${status}`,
      "created: 2026-11-30T10:00:00Z",
      "updated: 2026-11-30T10:00:00Z",
      "---",
      "Greet the reader.",
      "",
      "## Acceptance criteria",
      "",
      "- [ ] Says hello",
      "",
    ].join("\n"),
  );
  store = await Store.open({ dataDir, ...(global ? { global } : {}), watch: false });
  const topology = Topology.fromConfig(global ?? GLOBAL());
  runtime = new FakeRuntime({ topology }).onExec(async (_node, argv, options) => {
    // The node readiness check (§4.3) isn't run on this machine, whose PATH
    // may lack `board`: the fake runtime answers it as a ready worker.
    if (argv[3] === READINESS_CHECK) return {};
    // The App's push goes to GitHub's HTTPS address: here, to the bare repository.
    if (
      argv[0] === "git" &&
      argv.includes("push") &&
      argv.includes(`https://github.com/${REPO}.git`)
    ) {
      pushes.push({ argv, env: options.env });
      const dir = argv[argv.indexOf("-C") + 1] as string;
      const lease = argv.filter((a) => a.startsWith("--force-with-lease"));
      return sh(["git", "-C", dir, "push", "--porcelain", ...lease, bare, argv.at(-1) as string]);
    }
    return sh(argv, options.cwd);
  });
  app = new GitHubAppService({
    config: () => store.global?.github,
    home,
    apiUrl: github.url,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const instead = intercept?.(init?.method ?? "GET", url.pathname);
      if (instead !== undefined) return instead;
      if (limited && (url.pathname.startsWith("/repos/") || url.pathname === "/graphql")) {
        return new Response(JSON.stringify({ message: "secondary rate limit" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "120" },
        });
      }
      if (duringChecks !== undefined && String(init?.body).includes("BoardPullRequestChecks")) {
        const act = duringChecks;
        duringChecks = undefined;
        // What GitHub answers is what it had when asked.
        const answer = await github.fetch(input, init);
        await act();
        return answer;
      }
      if (checksRefused !== undefined && String(init?.body).includes("BoardPullRequestChecks")) {
        checksAsked += 1;
        return new Response(JSON.stringify({ message: "refused" }), {
          status: checksRefused,
          headers: checksRefused === 429 ? { "Retry-After": "120" } : {},
        });
      }
      if (graphqlLimited !== undefined && url.pathname === "/graphql") {
        const errors = [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }];
        return new Response(JSON.stringify({ data: null, errors }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(graphqlLimited.getTime() / 1000)),
          },
        });
      }
      return github.fetch(input, init);
    }) as typeof fetch,
    now: () => clock,
  });
  follower = new PullRequestFollower({ store, runtime, github: app, now: () => clock });
}

function project(): Project {
  return store.project("dash") as Project;
}

function ticket(): Ticket {
  return store.ticket("dash", "DASH-1") as Ticket;
}

async function moveTo(status: string): Promise<void> {
  await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status }), "human");
}

let runs = 0;

/** An implementation run: the checkout, a commit, the run, and its submission. */
async function implement(file = "feature.txt", text = "hello\n"): Promise<Run> {
  runs += 1;
  const checkout = await prepareCheckout(runtime, {
    node: "gpu-box",
    project: project(),
    ticket: "DASH-1",
    brief: "# DASH-1\n",
  });
  await writeFile(join(checkout.worktree, file), text);
  await must(["git", "-C", checkout.worktree, "add", file]);
  await must(["git", "-C", checkout.worktree, "commit", "-q", "-m", `Work ${runs}`]);
  const run = await store.writeRun({
    id: `r_impl_${runs}`,
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "gpu-box",
    terminal: `gpu-box/t${runs}`,
    worktree: checkout.worktree,
    branch: "board/DASH-1",
    state: "working",
    ...(checkout.expectedHead !== undefined ? { expected_head: checkout.expectedHead } : {}),
    ...(checkout.diverged ? { diverged: true as const } : {}),
    started_at: clock.toISOString(),
    ended_at: null,
  });
  if (ticket().status !== "in_progress") await moveTo("in_progress");
  tick(1000);
  const submitted = await submitRun(store, runtime, run, "DASH-1", `Said hello (${runs})`, clock);
  return submitted.run;
}

/** A review run that submits `verdict`, with a finding in the diff and one outside it. */
async function review(verdict: "pass" | "reject", risk: "low" | "med" = "med") {
  const implemented = store
    .runs()
    .filter((r) => r.kind === "implement")
    .at(-1) as Run;
  const reviewer = await store.writeRun({
    id: `r_rev_${runs}`,
    kind: "review",
    project: "dash",
    ticket: "DASH-1",
    profile: "reviewer",
    node: "gpu-box",
    terminal: "gpu-box/t99",
    worktree: "/elsewhere/DASH-1-review",
    branch: "board/DASH-1",
    state: "working",
    base: `main@${git("rev-parse", "main")}`,
    head: implemented.head as string,
    started_at: clock.toISOString(),
    ended_at: null,
  });
  tick(1000);
  return submitReview(
    store,
    { runtime, topology: Topology.fromConfig(store.global ?? GLOBAL()), github: app },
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

async function serve(): Promise<void> {
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    now: () => clock,
    runtime,
    github: app,
    nodes: new NodesService(Topology.fromConfig(store.global ?? GLOBAL()), runtime, {
      now: () => clock,
    }),
  });
}

async function decide(decision: "approve" | "changes" | "cancel", comment?: string) {
  if (!server) await serve();
  const response = await fetch(new URL("/v1/tickets/DASH-1/decision", server?.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ decision, ...(comment ? { comment } : {}) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const items = () =>
  inboxItems(store, clock)
    .filter((i) => i.ticket === "DASH-1")
    .map((i) => i.kind);

const pull = (number = 1) => github.pull(REPO, number);
const record = () => store.prs.get("dash", "DASH-1");

beforeEach(async () => {
  clock = new Date("2026-12-01T12:00:00Z");
  runs = 0;
  pushes = [];
  personToken = undefined;
  limited = false;
  graphqlLimited = undefined;
  checksRefused = undefined;
  duringChecks = undefined;
  intercept = undefined;
  root = await realpath(await tempDir());
  home = join(root, "home");
  bare = join(root, "github", "dash.git");
  dataDir = join(root, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  // The remote, with one commit on main.
  const seed = join(root, "seed");
  await must(["git", "init", "-q", "-b", "main", seed]);
  await writeFile(join(seed, "README.md"), "one\n");
  await must(["git", "-C", seed, "add", "README.md"]);
  await must(["git", "-C", seed, "commit", "-q", "-m", "Initial commit"]);
  await must(["git", "clone", "-q", "--bare", seed, bare]);
  await writeFile(
    join(home, ".gitconfig"),
    `[url "${bare}"]\n\tinsteadOf = ${REMOTE}\n[user]\n\tname = Test\n\temail = test@example.com\n`,
  );

  const keys = appKeyPair();
  keyFile = join(root, "github-app.pem");
  await writeFile(keyFile, keys.privateKey, { mode: 0o600 });
  github = new FakeGitHub({
    appId: 42,
    publicKey: keys.publicKey,
    now: () => clock,
    headOf: (_repo, branch) =>
      git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`) || undefined,
    filesOf: (_repo, p) => filesOf(p),
    contains: (_repo, ref, commit) =>
      git("rev-list", "--max-count=1", commit, `^${ref}`, "--") === "",
    parentsOf: (_repo, sha) => git("rev-list", "--parents", "-n1", sha).split(" ").slice(1),
    mergeBase: (_repo, p) => mergeInto(p.head, p.base),
    inPull: (_repo, p, sha) =>
      Bun.spawnSync(
        [
          "git",
          "--git-dir",
          bare,
          "merge-base",
          "--is-ancestor",
          sha,
          git("rev-parse", `refs/heads/${p.head}`),
        ],
        {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
        },
      ).exitCode === 0,
  });
  github.install({ id: 9, account: "example", permissions: PERMISSIONS });
  github.repo(REPO);
  github.defaultChecks = "PENDING";
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  await follower?.stop();
  await store?.close();
  await removeDir(root);
});

describe("a ticket's life on its pull request (§8.5)", () => {
  test("from submission to done: draft, review, ready, approval, auto-merge, merge", async () => {
    personToken = "ghp_person_token";
    await writeFile(join(root, "person-token"), `${personToken}\n`, { mode: 0o600 });
    github.personToken(personToken, "octocat");
    await openStore("refined");
    expect(integrationOf(project(), store.global)).toEqual({
      mode: "pr",
      effective: "pr",
      problem: null,
    });

    // The submission: pushed with a token for that push only, and a draft opens.
    const run = await implement();
    expect(ticket().status).toBe("agent_review");
    await follower.pass();
    const sha = (run.head as string).split("@")[1] as string;
    expect(git("rev-parse", "refs/heads/board/DASH-1")).toBe(sha);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.argv).toContain("--force-with-lease=refs/heads/board/DASH-1:");
    expect(pushes[0]?.env?.[PUSH_TOKEN_ENV]).toStartWith("ghs_fake");
    expect(github.liveTokens().some((t) => t.token === pushes[0]?.env?.[PUSH_TOKEN_ENV])).toBe(
      false,
    );
    expect(pull()).toMatchObject({
      author: "app",
      title: "DASH-1: Say hello",
      head: "board/DASH-1",
      base: "main",
      draft: true,
      state: "open",
      head_sha: sha,
    });
    expect(pull().body).toContain("Greet the reader.");
    expect(pull().body).toContain("- [ ] Says hello");
    expect(pull().body).toContain("Said hello (1)");
    expect(pull().body.endsWith("herdr-board: DASH-1")).toBe(true);
    expect(record()).toMatchObject({ number: 1, state: "open", draft: true, pushed: sha });

    // The review: posted at the reviewed commit, inline where it can be.
    await review("pass", "med");
    expect(ticket().status).toBe("human_review");
    await follower.pass();
    expect(pull().reviews).toHaveLength(1);
    const posted = pull().reviews[0];
    expect(posted).toMatchObject({ user: "app", event: "COMMENT", commit_id: sha });
    expect(posted?.body.split("\n")[0]).toBe("**Agent review: pass** (round 1)");
    expect(posted?.body).toContain("- [x] Says hello: feature.txt");
    expect(posted?.body).toContain("**nit** (`README.md:1`): Mention it in the README");
    expect(posted?.comments).toEqual([
      { path: "feature.txt", line: 1, body: "**minor**: Say it louder" },
    ]);
    // The round links to it in the ticket's Review tab (§3.1).
    expect(ticketDetail(store, project(), ticket()).reviews.map((r) => r.url)).toEqual([
      "https://github.com/example/dash/pull/1#pullrequestreview-1",
    ]);
    // Human review: ready for review.
    expect(pull().draft).toBe(false);

    // Approve: the person's approval, auto-merge with squash; the ticket waits in merging.
    const approved = await decide("approve");
    expect(approved.status).toBe(200);
    expect((approved.body.ticket as Ticket).status).toBe("merging");
    expect(pull().reviews.at(-1)).toMatchObject({ user: "octocat", event: "APPROVE" });
    expect(pull().auto_merge).toEqual({ method: "squash" });
    expect(items()).toEqual([]);
    // The approval isn't posted twice.
    await follower.pass();
    expect(pull().reviews.filter((r) => r.event === "APPROVE")).toHaveLength(1);
    expect(record()?.decisions_posted).toBe(1);

    // The checks pass: GitHub merges it, and the poll moves the ticket to done.
    await follower.pollNow();
    expect(ticket().status).toBe("merging");
    github.setChecks(REPO, 1, "SUCCESS");
    expect(pull().merged_with).toBe("squash");
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("done");
    expect(record()).toMatchObject({ state: "merged" });
    // The person approved: no auto_done.
    expect(items()).toEqual([]);
  });

  test("without the person's token, the App posts decisions as comment reviews (Q7)", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    const changes = await decide("changes", "Use a friendlier greeting.");
    expect((changes.body.ticket as Ticket).status).toBe("in_progress");
    await follower.pass();
    expect(pull().reviews.at(-1)).toMatchObject({ user: "app", event: "COMMENT" });
    expect(pull().reviews.at(-1)?.body).toBe(
      "**Changes requested** by the person in the board.\n\nUse a friendlier greeting.",
    );

    // The rework's submission updates the same pull request.
    await implement("feature.txt", "hello, friend\n");
    await follower.pass();
    expect(github.pulls.get(REPO)?.length).toBe(1);
    expect(pull().body).toContain("Said hello (2)");
    expect(pull().head_sha).toBe(git("rev-parse", "refs/heads/board/DASH-1"));
    expect(pushes).toHaveLength(2);
  });

  test("a low-risk pass closes the ticket by itself once its pull request merged, with auto_done", async () => {
    github.defaultChecks = null;
    await openStore("refined");
    await implement();
    await follower.pass();
    // Nothing waits: GitHub merges at once, and the ticket goes on to done.
    await review("pass", "low");
    expect(pull()).toMatchObject({ state: "closed", merged_with: "squash", draft: false });
    expect(ticket().status).toBe("done");
    expect(items()).toEqual(["auto_done"]);
  });

  test("a pull request merged by hand moves the ticket to done from any state", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    const reviewer = await store.writeRun({
      id: "r_rev_open",
      kind: "review",
      project: "dash",
      ticket: "DASH-1",
      profile: "reviewer",
      node: "gpu-box",
      terminal: "gpu-box/t50",
      worktree: "/elsewhere/DASH-1-review",
      branch: "board/DASH-1",
      state: "working",
      started_at: clock.toISOString(),
      ended_at: null,
    });
    // A run still starting: no terminal yet.
    const starting = await store.writeRun({
      id: "r_rev_starting",
      kind: "review",
      project: "dash",
      ticket: "DASH-1",
      profile: "reviewer",
      node: "gpu-box",
      terminal: null,
      worktree: null,
      branch: null,
      state: "starting",
      started_at: clock.toISOString(),
      ended_at: null,
    });
    tick();
    github.mergeByHand(REPO, 1);
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("done");
    // Its review run still under way is ended.
    expect(store.runs().find((r) => r.id === reviewer.id)?.state).toBe("cancelled");
    // The starting one too, at once, so its submission is refused…
    expect(store.run(starting.id)?.state).toBe("cancelled");
    expect(items()).toEqual([]);
    // …and its agent is ended once its start records the terminal, as start.ts does.
    await store.updateRun(starting.id, (r) => ({
      ...r,
      terminal: "gpu-box/t51",
      state: r.state === "starting" ? "working" : r.state,
    }));
    expect(store.run(starting.id)?.state).toBe("cancelled");
    await follower.pass();
    expect(runtime.calls).toContainEqual({ op: "kill", terminal: "gpu-box/t51" });
  });

  // As after the upgrade from `merge`, or a ticket closed while the project worked as none.
  test.each(["done", "cancelled"])(
    "a ticket closed without a pull request never gets one: %s",
    async (closed) => {
      await openStore("refined");
      await implement();
      await moveTo(closed);
      await follower.pass();
      tick(7 * 3_600_000);
      await follower.pass();
      expect(pushes).toEqual([]);
      expect(github.pulls.get(REPO)).toBeUndefined();
      expect(record()).toBeUndefined();
      expect(items()).toEqual([]);
    },
  );

  test("a merge the ticket can't follow (it entered its state afterwards) is a pr_merged item", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    // Merged by hand, then Request changes before the poll sees it.
    tick();
    github.mergeByHand(REPO, 1);
    tick();
    await decide("changes", "One more thing.");
    expect(ticket().status).toBe("in_progress");
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("in_progress");
    expect(record()).toMatchObject({ state: "merged", move_pending: false });
    expect(items()).toContain("pr_merged");
    expect(store.inbox().notices?.find((n) => n.kind === "pr_merged")?.reason).toContain(
      "merged before the ticket entered",
    );
  });

  test("a new pull request after a merged one: each round links to the one its review is on", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    tick();
    github.mergeByHand(REPO, 1);
    tick();
    await decide("changes", "One more thing.");
    tick();
    await follower.pollNow();
    tick();
    await implement("feature.txt", "hello, once more\n");
    await follower.pass();
    expect(record()).toMatchObject({ number: 2, state: "open" });
    await review("pass");
    await follower.pass();
    expect(ticketDetail(store, project(), ticket()).reviews.map((r) => r.url)).toEqual([
      "https://github.com/example/dash/pull/1#pullrequestreview-1",
      "https://github.com/example/dash/pull/2#pullrequestreview-1",
    ]);
  });

  test("a move that fails after a merge is tried again, not lost", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    tick();
    github.mergeByHand(REPO, 1);
    tick();
    const update = store.updateTicket.bind(store);
    let failures = 1;
    store.updateTicket = (async (...args: Parameters<Store["updateTicket"]>) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("disk full");
      }
      return update(...args);
    }) as Store["updateTicket"];
    await follower.pollNow();
    expect(ticket().status).toBe("agent_review");
    expect(record()).toMatchObject({ state: "merged", move_pending: true });
    expect(items()).toContain("pr_failed");
    // The poll no longer reads a merged pull request: the pass tries the move again.
    tick(61_000);
    await follower.pass();
    expect(ticket().status).toBe("done");
    expect(record()?.move_pending).toBe(false);
    expect(items()).toEqual([]);
  });

  test("writes wait for the forge's rate limit, without a pr_failed item", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    limited = true;
    await follower.pass();
    expect(pull().reviews).toEqual([]);
    expect(items()).not.toContain("pr_failed");
    expect(follower.problems()[0]?.message).toContain("rate limit");
    // Nothing is sent before the wait is over.
    limited = false;
    const sent = github.requests.length;
    await follower.pass();
    await follower.pollNow();
    expect(github.requests.length).toBe(sent);
    tick(121_000);
    await follower.pass();
    expect(pull().reviews).toHaveLength(1);
    expect(pull().draft).toBe(false);
  });

  test("a GraphQL RATE_LIMITED error waits for the budget's reset, without a pr_failed item", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    graphqlLimited = new Date(clock.getTime() + 300_000);
    await follower.pass();
    // The review went (REST); ready for review (GraphQL) waits.
    expect(pull().reviews).toHaveLength(1);
    expect(pull().draft).toBe(true);
    expect(items()).not.toContain("pr_failed");
    expect(follower.problems()[0]?.message).toContain("rate limit");
    graphqlLimited = undefined;
    // Not a step's minute of backoff: the forge-wide wait, until the reset.
    tick(61_000);
    const sent = github.requests.length;
    await follower.pass();
    expect(github.requests.length).toBe(sent);
    expect(pull().draft).toBe(true);
    tick(240_000);
    await follower.pass();
    expect(pull().draft).toBe(false);
    expect(items()).not.toContain("pr_failed");
  });

  test("a review of a commit the branch no longer has is posted at the head, and the steps go on", async () => {
    await openStore("refined");
    const run = await implement();
    await follower.pass();
    const reviewed = (run.head as string).split("@")[1] as string;
    // A later push rewrites the branch before the review is posted.
    const seed = join(root, "rewrite");
    await must(["git", "clone", "-q", bare, seed]);
    await must(["git", "-C", seed, "checkout", "-q", "-b", "board/DASH-1", "origin/main"]);
    await writeFile(join(seed, "feature.txt"), "hello, rebased\n");
    await must(["git", "-C", seed, "add", "feature.txt"]);
    await must(["git", "-C", seed, "commit", "-q", "-m", "Rebased"]);
    await must(["git", "-C", seed, "push", "-q", "--force", "origin", "board/DASH-1"]);
    const head = git("rev-parse", "refs/heads/board/DASH-1");
    await review("pass");
    expect(ticket().status).toBe("human_review");
    await follower.pass();
    expect(pull().reviews).toHaveLength(1);
    const posted = pull().reviews[0];
    expect(posted).toMatchObject({ user: "app", event: "COMMENT", commit_id: head, comments: [] });
    expect(posted?.body.split("\n")[0]).toBe("**Agent review: pass** (round 1)");
    expect(posted?.body).toContain("**minor** (`feature.txt:1`): Say it louder");
    expect(posted?.body).toContain(`This review read ${reviewed}`);
    expect(record()?.review_urls).toEqual({
      1: "https://github.com/example/dash/pull/1#pullrequestreview-1",
    });
    expect(items()).not.toContain("pr_failed");
    // The later steps aren't held: ready for review.
    expect(pull().draft).toBe(false);
    expect(record()?.reviews_posted).toBe(1);
  });

  test("a review stored while the pull request is closed isn't posted when it reopens", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    tick();
    github.closeByHand(REPO, 1);
    tick();
    await follower.pollNow();
    expect(record()?.state).toBe("closed");
    await review("reject");
    await follower.pass();
    expect(record()?.reviews_posted).toBe(1);
    expect(pull().reviews).toEqual([]);
    expect(ticketDetail(store, project(), ticket()).reviews[0]).not.toHaveProperty("url");
    // The next submission reopens it; the old review isn't posted then.
    await implement("feature.txt", "hello again\n");
    await follower.pass();
    expect(pull().state).toBe("open");
    expect(pull().reviews).toEqual([]);
  });

  test("a pull request closed without merging sends the ticket back to human review; Approve reopens it", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    await decide("approve");
    expect(ticket().status).toBe("merging");

    tick();
    github.closeByHand(REPO, 1);
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("human_review");
    // pr_closed stands for the ticket's human_review item.
    expect(items()).toEqual(["pr_closed"]);
    expect(store.inbox().notices?.[0]?.reason).toContain("closed without merging");

    tick();
    const again = await decide("approve");
    expect(again.status).toBe(200);
    expect(pull()).toMatchObject({ state: "open", auto_merge: { method: "squash" } });
    expect(ticket().status).toBe("merging");
    expect(items()).toEqual([]);
  });

  test("Request changes in merging turns auto-merge off", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    await decide("approve");
    expect(pull().auto_merge).not.toBeNull();
    const changes = await decide("changes", "Not yet.");
    expect((changes.body.ticket as Ticket).status).toBe("in_progress");
    await follower.pass();
    expect(pull().auto_merge).toBeNull();
    expect(pull().state).toBe("open");
  });

  test("Cancel closes the pull request with the comment; a merge afterwards is a pr_merged item", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    const cancelled = await decide("cancel", "Not needed after all.");
    expect((cancelled.body.ticket as Ticket).status).toBe("cancelled");
    await follower.pass();
    expect(pull().state).toBe("closed");
    expect(pull().comments.at(-1)?.body).toBe(
      "**Cancelled** by the person in the board.\n\nNot needed after all.",
    );
    expect(record()?.closed_by_board).toBe(true);
    // Closed by the board: no pr_closed item.
    tick();
    await follower.pollNow();
    expect(items()).toEqual([]);
  });

  test("a cancelled ticket whose pull request merged stays cancelled, with a pr_merged item", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await moveTo("cancelled");
    // The engine can't close it (the App lost its installation)…
    github.uninstall(9);
    await follower.pass();
    expect(items()).toEqual(["pr_failed"]);
    // …and someone merges it meanwhile.
    github.install({ id: 9, account: "example", permissions: PERMISSIONS });
    github.mergeByHand(REPO, 1);
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("cancelled");
    expect(items()).toEqual(["pr_merged"]);
    expect(store.inbox().notices?.find((n) => n.kind === "pr_merged")?.reason).toBe(
      `the pull request of the cancelled ticket was merged: https://github.com/${REPO}/pull/1`,
    );
  });

  test("a step that fails holds no move: one pr_failed item, tried again after a wait", async () => {
    await openStore("refined");
    github.uninstall(9);
    await implement();
    await follower.pass();
    expect(ticket().status).toBe("agent_review");
    expect(items()).toEqual(["pr_failed"]);
    expect(store.inbox().notices?.[0]?.reason).toStartWith("pushing the submission failed:");
    // Not before the wait is over.
    github.install({ id: 9, account: "example", permissions: PERMISSIONS });
    await follower.pass();
    expect(github.pulls.get(REPO)).toBeUndefined();
    tick(61_000);
    await follower.pass();
    expect(pull().draft).toBe(true);
    expect(items()).toEqual([]);
  });

  test("a pr_failed item raised before a restart goes once the step works", async () => {
    await openStore("refined");
    github.uninstall(9);
    await implement();
    await follower.pass();
    expect(items()).toEqual(["pr_failed"]);
    // The engine restarts: the new follower knows of no failing step.
    await follower.stop();
    follower = new PullRequestFollower({ store, runtime, github: app, now: () => clock });
    github.install({ id: 9, account: "example", permissions: PERMISSIONS });
    tick(61_000);
    await follower.pass();
    expect(pull().draft).toBe(true);
    expect(items()).toEqual([]);
  });

  test("a push the remote refuses (commits the board didn't push) isn't tried again", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    // Someone replaces the branch on the forge after the next run's preparation.
    await review("reject");
    const seed = join(root, "other");
    await must(["git", "clone", "-q", bare, seed]);
    await must(["git", "-C", seed, "checkout", "-q", "-b", "board/DASH-1", "origin/main"]);
    await writeFile(join(seed, "other.txt"), "someone's\n");
    await must(["git", "-C", seed, "add", "other.txt"]);
    await must(["git", "-C", seed, "commit", "-q", "-m", "Someone's"]);
    const run = await implement("feature.txt", "hello again\n");
    await must(["git", "-C", seed, "push", "-q", "--force", "origin", "board/DASH-1"]);
    await follower.pass();
    expect(items()).toEqual(["pr_failed"]);
    expect(store.inbox().notices?.[0]?.reason).toContain("commits the board didn't push");
    expect(record()?.refused_run).toBe(run.id);
    tick(7 * 3_600_000);
    await follower.pass();
    expect(pushes).toHaveLength(2);
  });

  test("without a record, Approve takes only a pull request at the latest submission", async () => {
    await openStore("refined");
    github.defaultChecks = null;
    const run = await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    const submitted = run.head?.split("@")[1] as string;
    const branch = "refs/heads/board/DASH-1";
    // runtime/prs.json is lost, and the branch shows another commit.
    await store.prs.update("dash", "DASH-1", () => undefined);
    const other = git("commit-tree", `${submitted}^{tree}`, "-p", submitted, "-m", "Theirs");
    git("update-ref", branch, other);
    const refused = await decide("approve");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("isn't at its latest submission");
    expect(pull()).toMatchObject({ state: "open", auto_merge: null });
    expect(ticket().status).toBe("human_review");

    git("update-ref", branch, submitted);
    expect((await decide("approve")).status).toBe(200);
    expect(pull()).toMatchObject({ state: "closed", merged_with: "squash" });
  });

  test("a project without a GitHub remote, or without the App, works as none", async () => {
    await openStore("human_review", "", { ...GLOBAL(), github: undefined } as GlobalConfig);
    expect(integrationOf(project(), store.global)).toEqual({
      mode: "pr",
      effective: "none",
      problem:
        "pull requests need the board's GitHub App ([github], §12.1): tickets close without a pull request",
    });
    expect(
      integrationOf({ repo: "git@gitlab.example.com:team/dash.git" }, store.global).problem,
    ).toBe("gitlab.example.com isn't a supported forge: tickets close without a pull request");
    expect(integrationOf({ repo: REMOTE, integrate: { mode: "merge" } }, undefined)).toEqual({
      mode: "merge",
      effective: "merge",
      problem: null,
    });
    // Approve closes the ticket at once, through merging.
    const approved = await decide("approve");
    expect((approved.body.ticket as Ticket).status).toBe("done");
  });
});

describe("rework from the forge (§8.5)", () => {
  /** A ticket approved into merging, its pull request waiting for its checks. */
  async function toMerging(): Promise<void> {
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    const approved = await decide("approve");
    expect((approved.body.ticket as Ticket).status).toBe("merging");
  }

  const fixes = () => store.fixRequests("dash").filter((f) => f.ticket === "DASH-1");

  async function reworkPlanned(): Promise<string | undefined> {
    const topology = Topology.fromConfig(store.global ?? GLOBAL());
    const reachability = await new NodesService(topology, runtime, { now: () => clock }).check();
    return planRework(store, project(), { topology, reachability, now: clock })?.ticket.key;
  }

  const FAILING = [
    {
      name: "test",
      required: true,
      conclusion: "FAILURE",
      url: "https://github.com/example/dash/actions/runs/7/job/77",
      title: "2 tests failed",
      summary: "greet.test.ts: expected hello",
      job: 77,
    },
    { name: "lint", required: true, conclusion: "SUCCESS" },
    { name: "coverage", required: false, conclusion: "FAILURE" },
  ];

  test("failing required checks: one fix request with their output and log, and a rework run", async () => {
    github.installations[0] = {
      ...github.installations[0],
      permissions: { ...PERMISSIONS, actions: "read" },
    } as (typeof github.installations)[0];
    github.jobLogs.set(77, Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\n"));
    await openStore("refined");
    await toMerging();
    expect(pull().auto_merge).not.toBeNull();
    github.setCheckRuns(REPO, 1, FAILING);
    tick();
    await follower.pollNow();

    expect(ticket().status).toBe("in_progress");
    expect(pull().auto_merge).toBeNull();
    expect(fixes()).toHaveLength(1);
    const fix = fixes()[0];
    expect(fix).toMatchObject({
      ticket: "DASH-1",
      number: 1,
      reason: "checks",
      pr: "https://github.com/example/dash/pull/1",
      head: `board/DASH-1@${pull().head_sha}`,
      base: `main@${git("rev-parse", "main")}`,
      at: clock.toISOString(),
    });
    // Only the failing required check, with its output and the last 200 lines of its log.
    expect(fix?.checks).toHaveLength(1);
    expect(fix?.checks[0]).toMatchObject({
      name: "test",
      conclusion: "failure",
      url: "https://github.com/example/dash/actions/runs/7/job/77",
      output: "2 tests failed\n\ngreet.test.ts: expected hello",
    });
    const log = fix?.checks[0]?.log?.split("\n") ?? [];
    expect(log).toHaveLength(200);
    expect(log[0]).toBe("line 51");
    expect(log.at(-1)).toBe("line 250");
    expect(record()?.blocked).toEqual({
      reason: "checks",
      checks: ["test"],
      head: pull().head_sha,
    });

    // Committed as system, in the data folder.
    const file = JSON.parse(
      await Bun.file(join(dataDir, "projects/dash/reviews/DASH-1/fix-1.json")).text(),
    );
    expect(file).toEqual(fix);

    // The dispatcher starts one rework run, whose brief carries the checks.
    expect(await reworkPlanned()).toBe("DASH-1");
    const brief = briefFor(store, project(), ticket());
    expect(brief).toContain("## Fix requested by the pull request");
    expect(brief).toContain("### test (failure)");
    expect(brief).toContain("greet.test.ts: expected hello");
    expect(brief).toContain("line 250");
    expect(brief).not.toContain("coverage");

    // Polling again makes no second fix request.
    tick();
    await follower.pollNow();
    expect(fixes()).toHaveLength(1);

    // The fix run submits: its push updates the pull request, and the fix
    // goes through agent review again; the request is answered.
    await implement("feature.txt", "hello, fixed\n");
    expect(await reworkPlanned()).toBeUndefined();
    await follower.pass();
    expect(pull().head_sha).toBe(git("rev-parse", "refs/heads/board/DASH-1"));
    expect(ticket().status).toBe("agent_review");
    // The review that follows answers it: later runs no longer quote it.
    await review("reject");
    expect(ticket().status).toBe("in_progress");
    expect(briefFor(store, project(), ticket())).not.toContain("Fix requested");
  });

  test("a conflict asks for a rebase onto origin/<base_branch>", async () => {
    await openStore("refined");
    await toMerging();
    github.setMergeable(REPO, 1, "CONFLICTING");
    tick();
    await follower.pollNow();

    expect(ticket().status).toBe("in_progress");
    expect(fixes()).toEqual([
      expect.objectContaining({
        number: 1,
        reason: "conflict",
        checks: [],
        base: `main@${git("rev-parse", "main")}`,
      }),
    ]);
    expect(await reworkPlanned()).toBe("DASH-1");
    expect(briefFor(store, project(), ticket())).toContain(
      "Rebase `board/DASH-1` onto `origin/main`, resolve the conflicts, run the tests, then submit.",
    );
  });

  test("the ticket and its card show the pull request, its checks and merge state (§3.1, §13.3)", async () => {
    await openStore("refined");
    await toMerging();
    if (!server) await serve();
    const read = async (path: string) => {
      const response = await fetch(new URL(path, server?.url), {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      return (await response.json()) as Record<string, unknown>;
    };
    const card = async () => {
      const board = (await read("/v1/projects/dash/board")) as {
        lanes: { cells: Record<string, { key: string; pr: unknown }[]> }[];
      };
      return board.lanes
        .flatMap((l) => Object.values(l.cells).flat())
        .find((c) => c.key === "DASH-1")?.pr;
    };

    github.setCheckRuns(REPO, 1, [
      { name: "test", required: true, conclusion: null, url: "https://ci.example/test" },
      { name: "lint", required: true, conclusion: "SUCCESS" },
      { name: "coverage", required: false, conclusion: "FAILURE" },
    ]);
    tick();
    await follower.pollNow();
    const url = "https://github.com/example/dash/pull/1";
    expect((await read("/v1/tickets/DASH-1")).pr).toEqual({
      forge: "github",
      repo: REPO,
      number: 1,
      url,
      state: "ready",
      auto_merge: true,
      head: pull().head_sha,
      checks: [
        { name: "test", required: true, state: "pending", url: "https://ci.example/test" },
        { name: "lint", required: true, state: "passing", url: null },
        { name: "coverage", required: false, state: "failing", url: null },
      ],
      merge: "blocked",
      blocked_reason: "required checks pending: test",
      polled_at: clock.toISOString(),
      error: null,
    });
    expect(await card()).toEqual({
      number: 1,
      url,
      state: "ready",
      checks: "failing",
      merge: "blocked",
    });

    // The next poll reads the checks again.
    github.setCheckRuns(REPO, 1, [
      { name: "test", required: true, conclusion: "SUCCESS", url: "https://ci.example/test" },
      { name: "lint", required: true, conclusion: "SUCCESS" },
      { name: "slow", required: false, conclusion: null },
    ]);
    tick();
    await follower.pollNow();
    const detail = (await read("/v1/tickets/DASH-1")).pr as { checks: { state: string }[] };
    expect(detail.checks.map((c) => c.state)).toEqual(["passing", "passing", "pending"]);
    expect(await card()).toMatchObject({ checks: "pending" });

    // Merged: the card says so, and the ticket is done.
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: "SUCCESS" }]);
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("done");
    expect(await card()).toMatchObject({ state: "merged", checks: "passing" });
  });

  const shown = () => ticketDetail(store, project(), ticket()).pr;
  const shownOnCard = () =>
    board(store, project(), clock)
      .lanes.flatMap((l) => Object.values(l.cells).flat())
      .find((c) => c.key === "DASH-1")?.pr;

  test("a draft GitHub reports BLOCKED isn't blocked, nor one that waits for Approve (§8.5)", async () => {
    personToken = "person";
    await writeFile(join(root, "person-token"), "person\n", { mode: 0o600 });
    github.personToken("person", "someone");
    await openStore("refined");
    await implement();
    await follower.pass();
    pull().needs_approval = true;
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: "SUCCESS" }]);
    for (const state of ["BLOCKED", "DRAFT", "CLEAN"] as const) {
      github.draftMergeState = state;
      tick();
      await follower.pollNow();
      expect(record()).toMatchObject({ draft: true, merge_state: state });
      expect(shown()).toMatchObject({ state: "draft", merge: "draft", blocked_reason: null });
      expect(shownOnCard()).toMatchObject({ state: "draft", checks: "passing", merge: "draft" });
    }

    // Human review: ready, and the approval is the one Approve posts.
    await review("pass");
    await follower.pass();
    expect(ticket().status).toBe("human_review");
    expect(shown()).toMatchObject({ state: "ready", merge: "unknown" });
    tick();
    await follower.pollNow();
    expect(record()).toMatchObject({ draft: false, merge_state: "BLOCKED" });
    expect(shown()).toMatchObject({
      merge: "waiting",
      blocked_reason: "waits for your decision: Approve posts your approval on it",
    });
    expect(shownOnCard()).toMatchObject({ merge: "waiting" });

    // Approved while a check runs again: what was read before no longer holds.
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: null }]);
    await decide("approve");
    expect(ticket().status).toBe("merging");
    expect(shown()).toMatchObject({ merge: "unknown", blocked_reason: null });
    // Another approval still missing once it integrates is something the board can't do.
    pull().needs_approval = true;
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: "SUCCESS" }]);
    tick();
    await follower.pollNow();
    expect(shown()?.merge).toBe("blocked");
    expect(shown()?.blocked_reason).toStartWith("waits for something the board can't do");
    expect(items()).toEqual(["pr_blocked"]);
  });

  test("checks of an earlier head are never shown for a new one", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: "FAILURE" }]);
    tick();
    await follower.pollNow();
    const first = pull().head_sha;
    expect(shown()).toMatchObject({ head: first, checks: [{ name: "test", state: "failing" }] });

    // A second submission; before a poll, nothing of the first head's shows.
    await implement("feature.txt", "hello again\n");
    await follower.pass();
    const second = git("rev-parse", "refs/heads/board/DASH-1");
    expect(second).not.toBe(first);
    expect(shown()).toMatchObject({ head: second, checks: null });
    expect(shownOnCard()?.checks).toBeNull();

    // Its checks run, but can't be read one by one.
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: null }]);
    checksRefused = 502;
    tick();
    await follower.pollNow();
    expect(record()).toMatchObject({ head: second, polled_head: second, checks: "PENDING" });
    expect(record()?.check_runs).toBeUndefined();
    expect(shown()).toMatchObject({ checks: null, polled_at: clock.toISOString() });
    expect(shownOnCard()?.checks).toBe("pending");

    checksRefused = undefined;
    tick();
    await follower.pollNow();
    expect(shown()?.checks).toMatchObject([{ name: "test", state: "pending" }]);
  });

  /** Polls a minute later, and gives the single checks as the ticket shows them. */
  async function polledChecks(): Promise<Record<string, string> | null> {
    tick();
    await follower.pollNow();
    expect(shown()?.polled_at).toBe(clock.toISOString());
    const checks = shown()?.checks ?? null;
    return checks && Object.fromEntries(checks.map((c) => [c.name, c.state]));
  }

  const RED = { name: "coverage", required: false, conclusion: "FAILURE" };
  const check = (name: string, conclusion: string | null, required = true) => ({
    name,
    required,
    conclusion,
  });

  test("a check that finishes beside a failed one shows at the next poll (§8.5)", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    expect(ticket().status).toBe("human_review");
    // GitHub's rollup is FAILURE from the first failed check to the last.
    github.setCheckRuns(REPO, 1, [RED, check("test", null)]);
    expect(await polledChecks()).toEqual({ coverage: "failing", test: "pending" });
    expect(shown()?.blocked_reason).toBe("required checks pending: test");

    github.setCheckRuns(REPO, 1, [RED, check("test", "SUCCESS")]);
    expect(await polledChecks()).toEqual({ coverage: "failing", test: "passing" });
    expect(shown()?.blocked_reason).toStartWith("waits for your decision");
    expect(shownOnCard()).toMatchObject({ checks: "failing", merge: "waiting" });

    github.setCheckRuns(REPO, 1, [RED, check("test", "FAILURE")]);
    expect(await polledChecks()).toEqual({ coverage: "failing", test: "failing" });
    expect(shown()?.blocked_reason).toBe("required checks failing: test");
    expect(record()).toMatchObject({ checks: "FAILURE", blocked: { checks: ["test"] } });
  });

  test("finished checks that run again, are added or become required, at the same head and rollup", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    github.setCheckRuns(REPO, 1, [RED, check("test", "FAILURE")]);
    expect(await polledChecks()).toEqual({ coverage: "failing", test: "failing" });
    const rollup = () => record()?.checks;

    // Run again: pending, then passing.
    github.setCheckRuns(REPO, 1, [RED, check("test", null)]);
    expect(await polledChecks()).toEqual({ coverage: "failing", test: "pending" });
    github.setCheckRuns(REPO, 1, [RED, check("test", "SUCCESS")]);
    expect(await polledChecks()).toEqual({ coverage: "failing", test: "passing" });
    // Both run again and finished between two polls, the other way round.
    github.setCheckRuns(REPO, 1, [check("coverage", "SUCCESS", false), check("test", "FAILURE")]);
    expect(await polledChecks()).toEqual({ coverage: "passing", test: "failing" });
    // Added later.
    github.setCheckRuns(REPO, 1, [RED, check("test", "SUCCESS"), check("scan", null)]);
    expect(await polledChecks()).toEqual({ coverage: "failing", test: "passing", scan: "pending" });
    // The base branch's rules now require it.
    github.setCheckRuns(REPO, 1, [{ ...RED, required: true }, check("test", "SUCCESS")]);
    await polledChecks();
    expect(shown()?.checks?.map((c) => c.required)).toEqual([true, true]);
    expect(record()?.blocked).toMatchObject({ checks: ["coverage"] });
    expect(rollup()).toBe("FAILURE");

    // Added and finished between two polls, all passing.
    github.setCheckRuns(REPO, 1, [check("test", "SUCCESS")]);
    expect(await polledChecks()).toEqual({ test: "passing" });
    github.setCheckRuns(REPO, 1, [check("test", "SUCCESS"), check("scan", "SUCCESS")]);
    expect(await polledChecks()).toEqual({ test: "passing", scan: "passing" });
    expect(rollup()).toBe("SUCCESS");
  });

  test("the merge state and a conflict follow each poll at the same head", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    github.setCheckRuns(REPO, 1, [check("test", "FAILURE")]);
    github.setMergeable(REPO, 1, "CONFLICTING");
    await polledChecks();
    expect(shown()?.merge).toBe("conflict");
    expect(record()?.blocked).toMatchObject({ reason: "conflict" });

    // Resolved by a change of the base, while the single checks can't be read.
    github.setMergeable(REPO, 1, "MERGEABLE");
    checksRefused = 502;
    expect(await polledChecks()).toBeNull();
    expect(shown()?.merge).toBe("draft");
    expect(record()?.blocked).toBeNull();
    checksRefused = undefined;
    await polledChecks();
    expect(record()?.blocked).toMatchObject({ reason: "checks", checks: ["test"] });
  });

  test("checks not read for the rate budget aren't shown as the last poll's (§8.5)", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    github.setCheckRuns(REPO, 1, [check("test", null), check("lint", "SUCCESS")]);
    expect(await polledChecks()).toEqual({ test: "pending", lint: "passing" });

    // Under 10 %, a pending pull request's checks aren't read: lint may run again by now.
    github.budget.remaining = 400;
    github.setCheckRuns(REPO, 1, [check("test", null), check("lint", null)]);
    expect(await polledChecks()).toBeNull();
    expect(record()?.check_runs).toBeUndefined();
    expect(shown()).toMatchObject({
      merge: "blocked",
      blocked_reason: "checks pending; which ones hasn't been read yet",
    });
    expect(shownOnCard()?.checks).toBe("pending");

    // With the budget back, they are.
    github.budget.remaining = 5000;
    tick(3_600_000);
    expect(await polledChecks()).toEqual({ test: "pending", lint: "pending" });
  });

  /** DASH-2 with a pull request of its own, beside DASH-1's. */
  async function second(): Promise<void> {
    await store.createTicket("dash", (key) => ({ ...ticket(), key }), "human");
    const other = { ...pull(), number: 2, node_id: "PR_2", head: "board/DASH-2" };
    github.pulls.get(REPO)?.push(other);
    await store.prs.update("dash", "DASH-2", () => ({
      ...(record() as NonNullable<ReturnType<typeof record>>),
      number: 2,
      id: "PR_2",
      check_runs: undefined,
    }));
  }

  test("single checks are read within the rate budget, and not after a refusal (§8.5)", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: null }]);
    await second();
    expect(follower.followed()).toHaveLength(2);
    const reads = async () => {
      const [pages, asked] = [github.checkPages, checksAsked];
      await follower.pollNow();
      return github.checkPages - pages + (checksAsked - asked);
    };
    tick();
    expect(await reads()).toBe(2);

    // The first refusal ends the reads, and nothing is sent until the wait is over.
    checksRefused = 429;
    tick();
    expect(await reads()).toBe(1);
    checksRefused = undefined;
    const sent = github.requests.length;
    tick();
    await follower.pollNow();
    expect(github.requests.length).toBe(sent);
    tick(61_000);
    expect(await reads()).toBe(2);

    // The poll's own request used the budget up.
    github.budget.remaining = 1;
    tick();
    expect(await reads()).toBe(0);
    expect(follower.problems()[0]?.message).toContain("rate limit");

    // Under 10 % of it only failing checks are read, for the fix request.
    github.budget.remaining = 400;
    tick(3_600_000);
    expect(await reads()).toBe(0);
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: "FAILURE" }]);
    tick(3_600_000);
    expect(await reads()).toBe(1);

    // The first read of single checks used it up: the second isn't sent.
    github.setCheckRuns(REPO, 2, [{ name: "test", required: true, conclusion: "FAILURE" }]);
    github.setCheckRuns(REPO, 1, [
      { name: "test", required: true, conclusion: "FAILURE" },
      { name: "slow", required: true, conclusion: null },
    ]);
    await implement("feature.txt", "hello again\n");
    await follower.pass();
    github.budget.remaining = 2;
    tick(3_600_000);
    expect(await reads()).toBe(1);
  });

  describe("what is done to the pull request while a poll reads its checks stays (§8.5)", () => {
    /** In human review, with `conclusion` for its one required check. */
    async function inReview(conclusion: string | null): Promise<void> {
      await openStore("refined");
      await implement();
      await follower.pass();
      await review("pass");
      await follower.pass();
      expect(ticket().status).toBe("human_review");
      github.setCheckRuns(REPO, 1, [check("test", conclusion)]);
      await serve();
    }

    /** Polls, with `act` done during the checks query. */
    async function pollDuring(act: () => Promise<unknown>): Promise<void> {
      let acted = false;
      duringChecks = async () => {
        await act();
        acted = true;
      };
      tick();
      await follower.pollNow();
      expect(acted).toBe(true);
    }

    test("Approve: auto-merge is on in the record, and no reason from before it shows", async () => {
      await inReview(null);
      await pollDuring(() => decide("approve"));
      expect(ticket().status).toBe("merging");
      expect(pull().auto_merge).not.toBeNull();
      expect(record()).toMatchObject({ auto_merge: true, state: "open" });
      expect(record()?.merge_state).toBeUndefined();
      expect(shown()).toMatchObject({
        auto_merge: true,
        merge: "unknown",
        blocked_reason: null,
        checks: [{ name: "test", state: "pending" }],
      });
      expect(items()).toEqual([]);
    });

    test("Approve, then Request changes: auto-merge ends off at the forge", async () => {
      await inReview(null);
      await pollDuring(() => decide("approve"));
      expect(pull().auto_merge).not.toBeNull();
      await decide("changes", "Not yet.");
      await follower.pass();
      expect(pull().auto_merge).toBeNull();
      expect(record()?.auto_merge).toBe(false);
    });

    test("a push: the new head stays, without the old one's checks", async () => {
      await inReview("FAILURE");
      const first = pull().head_sha;
      await decide("changes", "Louder.");
      await follower.pass();
      await pollDuring(async () => {
        await implement("feature.txt", "hello again\n");
        await follower.pass();
      });
      const second = git("rev-parse", "refs/heads/board/DASH-1");
      expect(second).not.toBe(first);
      expect(record()?.head).toBe(second);
      expect(shown()).toMatchObject({ head: second, checks: null, merge: "unknown" });
      expect(shownOnCard()?.checks).toBeNull();
    });

    test("an Approve that merges at once: it stays merged", async () => {
      await inReview("SUCCESS");
      await pollDuring(() => decide("approve"));
      expect(pull().state).toBe("closed");
      expect(record()?.state).toBe("merged");
      expect(shown()?.state).toBe("merged");
      expect(ticket().status).toBe("done");
      expect(items()).toEqual([]);
    });

    test("Cancel: it stays closed, by the board", async () => {
      await inReview(null);
      await pollDuring(async () => {
        await decide("cancel", "Not needed.");
        await follower.pass();
      });
      expect(pull().state).toBe("closed");
      expect(record()).toMatchObject({ state: "closed", closed_by_board: true });
      expect(ticket().status).toBe("cancelled");
      expect(items()).toEqual([]);
    });

    test("Request changes: the board doesn't merge a pull request the poll found ready", async () => {
      await inReview(null);
      // The board merges by itself where auto-merge isn't allowed.
      github.repo(REPO).allow_auto_merge = false;
      await decide("approve");
      expect(record()?.merge_when_ready).toBe(true);
      github.setCheckRuns(REPO, 1, [check("test", "SUCCESS")]);
      await pollDuring(() => decide("changes", "Not yet."));
      expect(pull().state).toBe("open");
      expect(ticket().status).toBe("in_progress");
      expect(items()).toEqual([]);
    });

    test("Approve before the latest submission is pushed: the one before never merges", async () => {
      await inReview("SUCCESS");
      const before = pull().head_sha;
      await decide("changes", "Louder.");
      await follower.pass();
      const run = await implement("feature.txt", "hello again\n");
      await review("pass");
      expect(ticket().status).toBe("human_review");
      expect((await decide("approve")).status).toBe(200);
      tick();
      await follower.pollNow();
      expect(pull()).toMatchObject({ state: "open", head_sha: before, auto_merge: null });
      expect(ticket().status).toBe("merging");
      for (let i = 0; i < 2; i += 1) {
        tick();
        await follower.pass();
        github.setCheckRuns(REPO, 1, [check("test", "SUCCESS")]);
        await follower.pollNow();
      }
      expect(record()).toMatchObject({ state: "merged", pushed: run.head?.split("@")[1] });
      expect(ticket().status).toBe("done");
      expect(items()).toEqual([]);
    });

    test("a pull request closed on the forge is followed before the others' checks are read", async () => {
      await inReview(null);
      await second();
      github.setCheckRuns(REPO, 2, [check("test", null)]);
      const { all } = store.prs;
      store.prs.all = () => all.call(store.prs).reverse();
      pull().state = "closed";
      let before: string[] = [];
      await pollDuring(async () => {
        before = items();
      });
      expect(before).toContain("pr_closed");
    });

    test("Approve while the poll reads another pull request's checks", async () => {
      await inReview(null);
      // DASH-2's are read first: DASH-1's own come later in the same poll.
      await second();
      github.setCheckRuns(REPO, 2, [check("test", null)]);
      const { all } = store.prs;
      store.prs.all = () => all.call(store.prs).reverse();
      expect(follower.followed().map((f) => f.ticket.key)).toEqual(["DASH-2", "DASH-1"]);
      await pollDuring(() => decide("approve"));
      expect(pull().auto_merge).not.toBeNull();
      expect(record()?.auto_merge).toBe(true);
      expect(items()).toEqual([]);
    });
  });

  test("a budget used up between pages of checks waits for its reset (§8.5)", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    github.setCheckRuns(
      REPO,
      1,
      Array.from({ length: 130 }, (_, i) => ({
        name: `check-${i}`,
        required: true,
        conclusion: "FAILURE",
      })),
    );
    github.budget.remaining = 2;
    github.checkPages = 0;
    tick();
    await follower.pollNow();
    expect(github.checkPages).toBe(1);
    expect(record()?.check_runs).toBeUndefined();
    expect(follower.problems()[0]?.message).toContain("rate limit");
  });

  test("a failing check that isn't required starts no fix run", async () => {
    await openStore("refined");
    await toMerging();
    github.setCheckRuns(REPO, 1, [
      { name: "test", required: true, conclusion: null },
      { name: "coverage", required: false, conclusion: "FAILURE" },
    ]);
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("merging");
    expect(fixes()).toEqual([]);
    expect(pull().auto_merge).not.toBeNull();

    // The required one fails after it: the rollup stays, the fix request comes.
    github.setCheckRuns(REPO, 1, [check("test", "FAILURE"), RED]);
    tick();
    await follower.pollNow();
    expect(fixes().map((f) => f.checks.map((c) => c.name))).toEqual([["test"]]);
    expect(ticket().status).toBe("in_progress");
  });

  test("max_fix_runs stops the loop: human review with pr_blocked, and Approve counts afresh", async () => {
    await openStore("refined", '[review]\nhuman = "never"\n\n[integrate]\nmax_fix_runs = 1\n');
    await implement();
    await follower.pass();
    // The passing review closes the ticket by itself: it waits in merging.
    await review("pass");
    expect(ticket().status).toBe("merging");
    github.setCheckRuns(REPO, 1, FAILING);
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("in_progress");
    expect(fixes()).toHaveLength(1);

    // The fix run, its review, back in merging: the checks fail again.
    await implement("feature.txt", "hello, fixed\n");
    await follower.pass();
    await review("pass");
    expect(ticket().status).toBe("merging");
    tick();
    await follower.pollNow();
    // The limit: no further fix request, the person is asked.
    expect(fixes()).toHaveLength(1);
    expect(ticket().status).toBe("human_review");
    expect(await reworkPlanned()).toBeUndefined();
    expect(items()).toEqual(["pr_blocked"]);
    const blocked = inboxItems(store, clock).find((i) => i.kind === "pr_blocked");
    expect(blocked?.reason).toContain("failing required checks (test)");
    expect(blocked?.reason).toContain("the 1 fix run since the person's latest decision");
    expect(pull().auto_merge).toBeNull();
    expect(record()?.auto_merge).toBe(false);
    // Polling again changes nothing.
    tick();
    await follower.pollNow();
    expect(fixes()).toHaveLength(1);
    expect(ticket().status).toBe("human_review");
    // The item follows why it can't merge now: a conflict instead of checks.
    github.setMergeable(REPO, 1, "CONFLICTING");
    tick();
    await follower.pollNow();
    const conflict = inboxItems(store, clock).filter((i) => i.kind === "pr_blocked");
    expect(conflict).toHaveLength(1);
    expect(conflict[0]?.reason).toContain("has conflicts with main");
    expect(conflict[0]?.reason).toContain("the 1 fix run since the person's latest decision");
    expect(fixes()).toHaveLength(1);
    // The person is asked: auto-merge is off, so checks that pass on a
    // re-run don't merge it meanwhile.
    github.setMergeable(REPO, 1, "MERGEABLE");
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: "SUCCESS" }]);
    tick();
    await follower.pollNow();
    expect(pull().state).toBe("open");
    expect(ticket().status).toBe("human_review");
    expect(items()).not.toContain("pr_blocked");
    github.setCheckRuns(REPO, 1, FAILING);

    // Approve again counts afresh: the next failure is a fix request.
    const approved = await decide("approve");
    expect((approved.body.ticket as Ticket).status).toBe("merging");
    tick();
    await follower.pollNow();
    expect(fixes()).toHaveLength(2);
    expect(ticket().status).toBe("in_progress");
    expect(items()).toEqual([]);
  });

  test("a workflow without pr_fix_needed out of merging: pr_blocked names it, nothing stored", async () => {
    await mkdir(join(dataDir, "projects/dash"), { recursive: true });
    await writeFile(
      join(dataDir, "projects/dash/workflow.toml"),
      serialiseWorkflowFile({
        transitions: DEFAULT_WORKFLOW.transitions.filter(
          (t) => !(t.guards ?? []).includes("pr_fix_needed"),
        ),
      }),
    );
    await openStore("refined");
    await toMerging();
    expect(pull().auto_merge).not.toBeNull();
    github.setCheckRuns(REPO, 1, FAILING);
    tick();
    await follower.pollNow();

    // No fix request, auto-merge as it was, and the person is told why.
    expect(ticket().status).toBe("merging");
    expect(fixes()).toEqual([]);
    expect(pull().auto_merge).not.toBeNull();
    expect(items()).toEqual(["pr_blocked"]);
    const blocked = inboxItems(store, clock).find((i) => i.kind === "pr_blocked");
    expect(blocked?.reason).toContain("no system transition with pr_fix_needed out of Merging");
    // Polling again is no failure, and makes nothing more.
    tick();
    await follower.pollNow();
    tick();
    await follower.pollNow();
    expect(items()).toEqual(["pr_blocked"]);
    expect(fixes()).toEqual([]);
    expect(ticket().status).toBe("merging");
  });

  test("checks past the first 100 contexts: a failing required one on page 2", async () => {
    await openStore("refined");
    await toMerging();
    const passing = Array.from({ length: 130 }, (_, i) => ({
      name: `check-${i + 1}`,
      required: i % 2 === 0,
      conclusion: "SUCCESS",
    }));
    github.setCheckRuns(REPO, 1, [
      ...passing,
      { name: "late", required: true, conclusion: "FAILURE", summary: "it broke" },
    ]);
    github.checkPages = 0;
    tick();
    await follower.pollNow();

    expect(github.checkPages).toBe(2);
    expect(ticket().status).toBe("in_progress");
    expect(fixes()).toHaveLength(1);
    expect(fixes()[0]?.checks.map((c) => c.name)).toEqual(["late"]);
    expect(record()?.blocked).toMatchObject({ reason: "checks", checks: ["late"] });
  });

  test("a pull request that waits for an approval stays in merging with pr_blocked", async () => {
    await openStore("refined");
    await toMerging();
    pull().needs_approval = true;
    github.setChecks(REPO, 1, "SUCCESS");
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("merging");
    expect(items()).toEqual(["pr_blocked"]);
    expect(fixes()).toEqual([]);

    // Approved on GitHub: it merges, and the item goes with the ticket's move.
    github.approveByHand(REPO, 1);
    tick();
    await follower.pollNow();
    expect(ticket().status).toBe("done");
    expect(items()).toEqual([]);
  });
});

describe("a pull request only behind its base (§8.5)", () => {
  /** Someone's commit on `branch` on GitHub; returns it. */
  async function commitOn(branch: string, file: string, from = branch): Promise<string> {
    const clone = join(root, `clone-${file}`);
    await must(["git", "clone", "-q", bare, clone]);
    await must(["git", "-C", clone, "checkout", "-q", "-B", "work", `origin/${from}`]);
    await writeFile(join(clone, file), `${file}\n`);
    await must(["git", "-C", clone, "add", file]);
    await must(["git", "-C", clone, "commit", "-q", "-m", `Add ${file}`]);
    await must(["git", "-C", clone, "push", "-q", "origin", `work:refs/heads/${branch}`]);
    return git("rev-parse", branch);
  }

  const head = () => git("rev-parse", "refs/heads/board/DASH-1");
  const updates = () => github.requests.filter((r) => r.path.endsWith("/update-branch"));
  const poll = async (ms = 60_000) => {
    tick(ms);
    await follower.pollNow();
  };

  /** A ticket in merging whose checks passed, its pull request behind `main`. */
  async function toBehind(): Promise<string> {
    github.repo(REPO, { strict: ["main"] });
    await openStore("refined");
    await implement();
    await follower.pass();
    await review("pass");
    await follower.pass();
    await commitOn("main", "base-1.txt");
    const approved = await decide("approve");
    expect((approved.body.ticket as Ticket).status).toBe("merging");
    github.setChecks(REPO, 1, "SUCCESS");
    return head();
  }

  test("is updated on the forge without a fix run, its head is the engine's own, and it merges", async () => {
    const before = await toBehind();
    await poll();

    expect(updates().map((r) => r.body)).toEqual([{ expected_head_sha: before }]);
    expect(ticket().status).toBe("merging");
    expect(store.fixRequests("dash")).toEqual([]);
    expect(pull().auto_merge).not.toBeNull();
    expect(items()).toEqual([]);
    const updated = head();
    expect(git("rev-parse", `${updated}^1`)).toBe(before);

    await poll();
    expect(record()?.own_heads).toEqual([{ head: updated, from: before }]);
    expect(record()?.update).toBeNull();
    expect(updates()).toHaveLength(1);

    // The base moves on: updated once more, from the engine's own head.
    await commitOn("main", "base-2.txt");
    github.setChecks(REPO, 1, "SUCCESS");
    await poll();
    await poll();
    expect(record()?.own_heads).toEqual([
      { head: updated, from: before },
      { head: head(), from: updated },
    ]);

    github.setChecks(REPO, 1, "SUCCESS");
    await poll();
    expect(ticket().status).toBe("done");
    expect(updates()).toHaveLength(2);
  });

  test("a base that doesn't ask for up-to-date branches, or a ticket not in merging: no update", async () => {
    await toBehind();
    await moveTo("human_review");
    await poll();
    expect(updates()).toEqual([]);
    github.repo(REPO, { strict: [] });
    await moveTo("merging");
    github.setChecks(REPO, 1, "PENDING");
    await poll();
    expect(updates()).toEqual([]);
  });

  test("behind with a failing required check is a fix request, not an update", async () => {
    await toBehind();
    github.setCheckRuns(REPO, 1, [{ name: "test", required: true, conclusion: "FAILURE" }]);
    await poll();
    expect(updates()).toEqual([]);
    expect(store.fixRequests("dash")).toHaveLength(1);
  });

  test("an update that hasn't landed is asked for again only after 5 minutes", async () => {
    const before = await toBehind();
    github.holdUpdates = true;
    await poll();
    await poll();
    expect(updates()).toHaveLength(1);
    expect(record()?.update?.from).toBe(before);
    await poll(5 * 60_000);
    expect(updates()).toHaveLength(2);
    github.landUpdates();
    // The base moved after the merge: it is still recognised as one of the base.
    await commitOn("main", "base-2.txt");
    const landed = head();
    await poll();
    expect(record()?.own_heads).toEqual([{ head: landed, from: before }]);
  });

  test("an update landing while a run is under way doesn't refuse the run's push", async () => {
    await toBehind();
    github.holdUpdates = true;
    await poll();
    // The person takes the ticket back; the update lands after the run's preparation,
    // and no poll has seen it when the run's submission is pushed.
    await moveTo("in_progress");
    const run = await implement("feature.txt", "hello again\n");
    github.landUpdates();
    expect(head()).not.toBe(run.expected_head as string);
    await follower.pass();

    expect(head()).toBe((run.head as string).split("@")[1] as string);
    expect(record()?.refused_run).toBeUndefined();
    expect(record()?.pushed_run).toBe(run.id);
    expect(record()?.own_heads).toEqual([]);
    expect(items()).not.toContain("pr_failed");
  });

  test("a branch deleted before the update lands refuses the push, saying so", async () => {
    await toBehind();
    github.holdUpdates = true;
    await poll();
    await moveTo("in_progress");
    const run = await implement("feature.txt", "hello again\n");
    // GitHub closes the pull request, which goes on showing its last head.
    git("update-ref", "-d", "refs/heads/board/DASH-1");
    github.closeByHand(REPO, 1);
    github.landUpdates();
    await follower.pass();

    const refused = () => store.inbox().notices?.find((n) => n.kind === "pr_failed")?.reason;
    expect(refused()).toContain("board/DASH-1 was deleted on the forge");
    expect(refused()).not.toContain("commits the board didn't push");
    expect(record()?.refused_run).toBe(run.id);
    expect(record()?.update).toBeNull();
    const tried = pushes.length;
    tick(7 * 3_600_000);
    await follower.pass();
    expect(pushes).toHaveLength(tried);

    // The next submission makes the branch again.
    const next = await implement("feature.txt", "hello once more\n");
    await follower.pass();
    expect(head()).toBe((next.head as string).split("@")[1] as string);
    expect(record()?.pushed_run).toBe(next.id);
    expect(items()).not.toContain("pr_failed");
  });

  test.each(["the engine's update", "someone's commit"])(
    "a pull request that still shows the old head: the branch itself tells %s",
    async (whose) => {
      const before = await toBehind();
      github.holdUpdates = true;
      await poll();
      await moveTo("in_progress");
      const run = await implement("feature.txt", "hello again\n");
      if (whose === "someone's commit") await commitOn("board/DASH-1", "theirs.txt");
      else github.landUpdates();
      const met = head();
      intercept = (_method, path) => {
        if (path !== "/graphql") return undefined;
        const { node_id, number } = pull();
        const node = {
          id: node_id,
          number,
          state: "OPEN",
          headRefOid: before,
          baseRefName: "main",
        };
        const commits = { nodes: [{ commit: { oid: before, parents: { nodes: [] } } }] };
        return Response.json({ data: { nodes: [{ ...node, commits }] } });
      };
      await follower.pass();
      if (whose === "someone's commit") {
        expect(head()).toBe(met);
        expect(record()?.refused_run).toBe(run.id);
        expect(store.inbox().notices?.find((n) => n.kind === "pr_failed")?.reason).toContain(
          "commits the board didn't push",
        );
      } else {
        expect(head()).toBe((run.head as string).split("@")[1] as string);
        expect(record()?.pushed_run).toBe(run.id);
      }
    },
  );

  test("someone's commit on top of the update still refuses the push", async () => {
    await toBehind();
    github.holdUpdates = true;
    await poll();
    await moveTo("in_progress");
    const run = await implement("feature.txt", "hello again\n");
    github.landUpdates();
    await poll();
    const theirs = await commitOn("board/DASH-1", "theirs.txt");
    await follower.pass();
    expect(head()).toBe(theirs);
    expect(record()?.refused_run).toBe(run.id);
    expect(items()).toContain("pr_failed");
  });

  test("no other update is asked for while the last one's outcome can't be told", async () => {
    const before = await toBehind();
    github.holdUpdates = true;
    await poll();
    // The base moves before the update lands, and again after: telling whether
    // the head is a merge of the base takes a request, which fails once.
    await commitOn("main", "base-2.txt");
    github.landUpdates();
    const first = head();
    await commitOn("main", "base-3.txt");
    github.setChecks(REPO, 1, "SUCCESS");
    let failed = 0;
    intercept = (_method, path) => {
      if (!path.includes("/compare/") || failed > 0) return undefined;
      failed += 1;
      return Response.json({ message: "Server Error" }, { status: 502 });
    };
    // Also once the last request is old enough to be made again.
    await poll(5 * 60_000);
    expect(failed).toBe(1);
    expect(updates()).toHaveLength(1);
    expect(record()?.update?.from).toBe(before);
    expect(record()?.own_heads ?? []).toEqual([]);

    // The next poll tells, and asks for the next update from the engine's own head.
    await poll();
    expect(record()?.own_heads).toEqual([{ head: first, from: before }]);
    expect(updates().map((r) => r.body)).toEqual([
      { expected_head_sha: before },
      { expected_head_sha: first },
    ]);
    github.landUpdates();
    await poll();
    expect(record()?.own_heads).toEqual([
      { head: first, from: before },
      { head: head(), from: first },
    ]);
  });

  /** A run submitted over an update that landed meanwhile, which no poll has seen. */
  async function submittedOverUpdate(): Promise<Run> {
    await toBehind();
    github.holdUpdates = true;
    await poll();
    await moveTo("in_progress");
    const run = await implement("feature.txt", "hello again\n");
    github.landUpdates();
    return run;
  }

  test.each(["met by the push", "known from a poll"])(
    "a push that has to look an update up waits for the rate limit %s",
    async (how) => {
      const run = await submittedOverUpdate();
      const pushedBefore = pushes.length;
      const calls: string[] = [];
      intercept = (method, path) => {
        // The push's own token (made and revoked) belongs to the push.
        if (path.startsWith("/repos/") || path === "/graphql") calls.push(`${method} ${path}`);
        return undefined;
      };
      limited = true;
      if (how === "known from a poll") {
        await follower.pollNow();
        expect(calls).toEqual(["POST /graphql"]);
      }
      for (let i = 0; i < 4; i += 1) {
        await follower.pass();
        tick(10_000);
      }
      // One request met the limit, and one push the update.
      expect(calls).toEqual(["POST /graphql"]);
      expect(pushes).toHaveLength(pushedBefore + 1);
      expect(record()?.refused_run).toBeUndefined();
      expect(items()).not.toContain("pr_failed");

      limited = false;
      tick(120_000);
      await follower.pass();
      expect(head()).toBe((run.head as string).split("@")[1] as string);
      expect(record()?.pushed_run).toBe(run.id);
    },
  );

  test.each(["a 5xx", "no answer"])(
    "an update that got %s but landed is still the engine's own",
    async (answer) => {
      const before = await toBehind();
      github.holdUpdates = true;
      intercept = (_method, path) => {
        if (!path.endsWith("/update-branch")) return undefined;
        mergeInto("board/DASH-1", "main");
        if (answer === "no answer") throw new Error("connection reset");
        return Response.json({ message: "Server Error" }, { status: 502 });
      };
      await poll();
      intercept = undefined;
      const landed = head();
      expect(landed).not.toBe(before);
      expect(record()?.update?.from).toBe(before);
      expect(items()).toEqual(["pr_failed"]);

      github.setChecks(REPO, 1, "PENDING");
      await poll();
      expect(record()?.own_heads).toEqual([{ head: landed, from: before }]);
      expect(record()?.update).toBeNull();
      expect(items()).toEqual([]);
      expect(updates()).toEqual([]);
    },
  );

  test("an update refused because the head moved since the poll is no failure", async () => {
    await toBehind();
    let theirs = "";
    intercept = (_method, path) => {
      if (path.endsWith("/update-branch") && theirs === "") {
        // Someone brings the base in between the poll and the request.
        mergeInto("board/DASH-1", "main");
        theirs = head();
      }
      return undefined;
    };
    await poll();
    expect(theirs).not.toBe("");
    expect(updates()).toHaveLength(1);
    expect(items()).toEqual([]);
    expect(record()?.update).toBeNull();
    await poll();
    // The refused request made nothing: that merge is theirs.
    expect(record()?.own_heads ?? []).toEqual([]);
    expect(items()).toEqual([]);
  });

  test("asking again as the first update lands keeps its head as the engine's own", async () => {
    const before = await toBehind();
    github.holdUpdates = true;
    await poll();
    intercept = (_method, path) => {
      if (path.endsWith("/update-branch")) github.landUpdates();
      return undefined;
    };
    await poll(5 * 60_000);
    expect(updates()).toHaveLength(2);
    expect(head()).not.toBe(before);
    expect(record()?.update?.from).toBe(before);
    expect(items()).toEqual([]);
    await poll();
    expect(record()?.own_heads).toEqual([{ head: head(), from: before }]);
  });

  test("a merge of another branch isn't taken as the engine's own", async () => {
    await toBehind();
    github.holdUpdates = true;
    await poll();
    await commitOn("other", "other.txt", "main");
    mergeInto("board/DASH-1", "other");
    await poll();
    expect(record()?.own_heads ?? []).toEqual([]);
    // It brought the base along, so nothing is asked for again.
    expect(record()?.update).toBeNull();
    expect(updates()).toHaveLength(1);
  });

  test.each(["", " after an engine restart"])(
    "an update the forge refuses is a pr_failed item, which goes once it isn't needed%s",
    async (restart) => {
      await toBehind();
      github.installations[0] = {
        ...github.installations[0],
        permissions: { ...PERMISSIONS, contents: "read" },
      } as (typeof github.installations)[0];
      for (const token of github.tokens) token.permissions = { ...PERMISSIONS, contents: "read" };
      await poll();
      expect(items()).toEqual(["pr_failed"]);
      expect(store.inbox().notices?.[0]?.reason).toContain("updating the pull request's branch");
      expect(record()?.update).toBeNull();
      expect(ticket().status).toBe("merging");

      if (restart !== "") {
        await follower.stop();
        follower = new PullRequestFollower({ store, runtime, github: app, now: () => clock });
      }
      // Someone updates it on GitHub: anyone's commits, and nothing left to do.
      mergeInto("board/DASH-1", "main");
      github.setChecks(REPO, 1, "PENDING");
      await poll();
      expect(items()).toEqual([]);
      expect(record()?.own_heads ?? []).toEqual([]);
    },
  );
});

describe("deleting a project with pull requests (§7.1)", () => {
  function remover(): ProjectRemover {
    return new ProjectRemover({
      store,
      runtime,
      topology: Topology.fromConfig(GLOBAL()),
      github: app,
      dispatcher: { whileIdle: (_slug, work) => work() },
      pullRequests: follower,
      scheduler: { readable: true, forget: async () => {} },
      sync: { hold: async () => async () => {} },
      now: () => clock,
      onError: (error) => {
        throw error;
      },
    });
  }

  test("names them, and closes them only when asked", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    const url = store.prs.get("dash", "DASH-1")?.url as string;
    const projects = remover();
    const shown = await projects.preview("dash");
    expect(shown.pull_requests).toEqual([{ ticket: "DASH-1", number: 1, url }]);
    expect(shown.unmerged).toMatchObject([{ branch: "board/DASH-1", commits: 1, uncommitted: 0 }]);

    const gone = await projects.remove("dash", {
      name: "dash",
      seen: shown.seen,
      closePullRequests: false,
    });
    expect(gone.closed_pull_requests).toEqual([]);
    expect(store.project("dash")).toBeUndefined();
    expect(store.prs.all()).toEqual([]);
    await follower.pass();
    expect(github.pull(REPO, 1).state).toBe("open");
    expect(git("rev-parse", "--verify", "refs/heads/board/DASH-1")).not.toBe("");
  });

  test("one that can't be closed leaves the project as it is; closed, its branch stays", async () => {
    await openStore("refined");
    await implement();
    await follower.pass();
    const projects = remover();
    const { seen } = await projects.preview("dash");
    const request = { name: "Dashboard", seen, closePullRequests: true };
    intercept = (method, path) =>
      method === "PATCH" && path.endsWith("/pulls/1")
        ? Response.json({ message: "Server Error" }, { status: 502 })
        : undefined;
    const refused = await projects.remove("dash", request).catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 502, code: "pr_close_failed" });
    expect(store.project("dash")).toBeDefined();
    expect(store.ticket("dash", "DASH-1")).toBeDefined();

    intercept = undefined;
    const gone = await projects.remove("dash", request);
    expect(gone.closed_pull_requests).toMatchObject([{ ticket: "DASH-1", number: 1 }]);
    expect(github.pull(REPO, 1).state).toBe("closed");
    expect(store.project("dash")).toBeUndefined();
    expect(git("rev-parse", "--verify", "refs/heads/board/DASH-1")).not.toBe("");
  });

  test("a branch whose changes were squashed into the base isn't unmerged work", async () => {
    await openStore("refined");
    const run = await implement();
    const projects = remover();
    expect((await projects.preview("dash")).unmerged).toHaveLength(1);
    const seed = join(root, "seed");
    await must(["git", "-C", seed, "fetch", "-q", run.worktree as string, "board/DASH-1"]);
    await must(["git", "-C", seed, "merge", "-q", "--squash", "FETCH_HEAD"]);
    await must(["git", "-C", seed, "commit", "-q", "-m", "Say hello (#1)"]);
    await must(["git", "-C", seed, "push", "-q", bare, "main"]);
    expect((await projects.preview("dash")).unmerged).toEqual([]);
  });
});

describe("what the pull request says", () => {
  test("the body has the ticket, its criteria, the summary and the key", () => {
    expect(
      prBody({ key: "DASH-1", body: "Do it.\n\n## Acceptance criteria\n\n- [ ] Works\n" }, "Did"),
    ).toBe(
      "Do it.\n\n## Acceptance criteria\n\n- [ ] Works\n\n## Summary\n\nDid\n\nherdr-board: DASH-1",
    );
    expect(prBody({ key: "DASH-2", body: "" }, undefined)).toBe("herdr-board: DASH-2");
  });

  test("a linked ticket's issue is closed by it (§14.3), named in full from another repository", () => {
    const linked = { sync: { repo: "octo/dash" } };
    const external = { adapter: "github", repo: "octo/dash", number: 12 };
    const here = { kind: "github", name: "Octo/dash" } as const;
    expect(closedIssue(linked, { external }, here)).toBe("#12");
    expect(closedIssue(linked, { external }, { kind: "github", name: "octo/app" })).toBe(
      "octo/dash#12",
    );
    // Another forge closes no GitHub issue.
    expect(closedIssue(linked, { external }, { ...here, kind: "bitbucket" })).toBeUndefined();
    expect(closedIssue({}, { external }, here)).toBeUndefined();
    expect(closedIssue(linked, {}, here)).toBeUndefined();
    expect(prBody({ key: "DASH-1", body: "Do it." }, "Did", "#12")).toBe(
      "Do it.\n\n## Summary\n\nDid\n\nCloses #12\n\nherdr-board: DASH-1",
    );
  });

  test("a finding goes inline only on a line the diff shows", () => {
    const post = reviewPost(
      {
        ticket: "DASH-1",
        round: 2,
        run: "r",
        profile: "reviewer",
        base: "main@1",
        head: "board/DASH-1@2",
        submitted: "2026-12-01T12:00:00Z",
        verdict: "reject",
        risk: "high",
        criteria: [{ text: "Works", met: false }],
        findings: [
          { severity: "blocker", file: "a.ts", line: 3, title: "Breaks", detail: "Because." },
          { severity: "major", file: "a.ts", line: 99, title: "Far away" },
          { severity: "minor", title: "Nowhere" },
        ],
      },
      new Map([["a.ts", new Set([1, 2, 3])]]),
    );
    expect(post.comments).toEqual([
      { path: "a.ts", line: 3, body: "**blocker**: Breaks\n\nBecause." },
    ]);
    expect(post.body).toBe(
      [
        "**Agent review: reject** (round 2)",
        "",
        "Risk: high",
        "",
        "Acceptance criteria:",
        "",
        "- [ ] Works",
        "",
        "Findings:",
        "",
        "- **major** (`a.ts:99`): Far away",
        "- **minor**: Nowhere",
        "",
        "1 finding inline.",
      ].join("\n"),
    );
  });

  test("the lines a patch shows", () => {
    const patch = "@@ -1,2 +1,3 @@\n one\n-two\n+zwei\n+drei\n@@ -10 +11 @@\n+eleven\n";
    expect([...patchLines(patch)]).toEqual([1, 2, 3, 11]);
  });
});
