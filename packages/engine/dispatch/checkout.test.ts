/**
 * Checkout preparation (§7.5) through the fake runtime: the calls it makes
 * on the target node, and, with an `exec` that runs them on this machine,
 * what they do to a real clone.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig } from "@herdr-board/core";
import { type FakeCall, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Topology } from "../nodes/topology.ts";
import type { ExecResult } from "../runtime/types.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import {
  CheckoutError,
  type CheckoutRequest,
  clonePath,
  prepareCheckout,
  preparePlanCheckout,
  prepareReviewCheckout,
  type ReviewCheckoutRequest,
  removePlanWorktree,
  worktreeOfBranch,
} from "./checkout.ts";

const GLOBAL: GlobalConfig = {
  nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
};
const topology = Topology.fromConfig(GLOBAL);
const HOME = "/home/dev";

const request: CheckoutRequest = {
  node: "gpu-box",
  project: {
    slug: "dash",
    repo: "git@example.com:example/dash.git",
    base_branch: "main",
    nodes: { "gpu-box": { clone: "~/src/dash" } },
  },
  ticket: "DASH-1",
  brief: "# DASH-1: Add a health check\n",
};

/** A scripted node: which checks succeed, and the worktree list. */
interface Node {
  cloned: boolean;
  branch: boolean;
  worktrees: string;
  fail?: { argv: string; result: Partial<ExecResult> };
}

function scripted(node: Node): FakeRuntime {
  return new FakeRuntime({ topology }).onExec((_name, argv) => {
    const line = argv.join(" ");
    if (node.fail && line.includes(node.fail.argv)) return node.fail.result;
    if (argv[0] === "sh" && argv[2]?.includes("$HOME")) return { stdout: HOME };
    if (argv[0] === "test") return { code: node.cloned ? 0 : 1 };
    if (line.includes("worktree list")) return { stdout: node.worktrees };
    if (line.includes("rev-parse --verify")) return { code: node.branch ? 0 : 1 };
    return {};
  });
}

function execs(runtime: FakeRuntime): string[][] {
  return runtime.calls
    .filter((c): c is Extract<FakeCall, { op: "exec" }> => c.op === "exec")
    .map((c) => {
      expect(c.node).toBe("gpu-box");
      // Shell scripts: show only their arguments.
      return c.argv[0] === "sh" && c.argv.length > 3 ? ["sh", ...c.argv.slice(4)] : c.argv;
    });
}

describe("prepareCheckout (§7.5) with the fake runtime", () => {
  test("a missing clone is cloned from repo; a new worktree and branch from base_branch", async () => {
    const runtime = scripted({ cloned: false, branch: false, worktrees: "" });
    const checkout = await prepareCheckout(runtime, request);
    expect(checkout).toEqual({
      node: "gpu-box",
      clone: "/home/dev/src/dash",
      worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1",
      branch: "board/DASH-1",
      base: "origin/main",
      cloned: true,
      reused: false,
    });
    expect(execs(runtime)).toEqual([
      ["sh", "-c", 'printf "%s" "$HOME"'],
      ["test", "-e", "/home/dev/src/dash/.git"],
      ["git", "clone", "--", "git@example.com:example/dash.git", "/home/dev/src/dash"],
      ["git", "-C", "/home/dev/src/dash", "fetch", "--prune", "origin"],
      ["git", "-C", "/home/dev/src/dash", "worktree", "prune"],
      ["git", "-C", "/home/dev/src/dash", "worktree", "list", "--porcelain"],
      [
        "git",
        "-C",
        "/home/dev/src/dash",
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/board/DASH-1",
      ],
      [
        "git",
        "-C",
        "/home/dev/src/dash",
        "worktree",
        "add",
        "--no-track",
        "-b",
        "board/DASH-1",
        "/home/dev/.herdr-board/worktrees/dash/DASH-1",
        "origin/main",
      ],
      ["sh", "/home/dev/.herdr-board/worktrees/dash/DASH-1", "/.board/ticket.md"],
      [
        "sh",
        "/home/dev/.herdr-board/worktrees/dash/DASH-1",
        ".board/ticket.md",
        "# DASH-1: Add a health check\n",
      ],
    ]);
    const clone = runtime.callsOf("exec").find((c) => c.argv[1] === "clone");
    expect(clone).toMatchObject({ options: { timeoutSeconds: 600 } });
  });

  test("an existing clone isn't cloned again; worktree_root is configurable", async () => {
    const runtime = scripted({ cloned: true, branch: false, worktrees: "" });
    const checkout = await prepareCheckout(runtime, {
      ...request,
      worktreeRoot: "/srv/worktrees/",
    });
    expect(checkout).toMatchObject({
      cloned: false,
      worktree: "/srv/worktrees/dash/DASH-1",
    });
    expect(execs(runtime).some((argv) => argv[1] === "clone")).toBe(false);
  });

  test("without base_branch, the remote's default branch", async () => {
    const runtime = scripted({ cloned: true, branch: false, worktrees: "" });
    const { base_branch: _, ...project } = request.project;
    const checkout = await prepareCheckout(runtime, { ...request, project });
    expect(checkout.base).toBe("origin/HEAD");
  });

  test("a rework run reuses the ticket's worktree and branch", async () => {
    const worktrees = [
      "worktree /home/dev/src/dash",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/main",
      "",
      "worktree /elsewhere/DASH-1",
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/board/DASH-1",
      "",
    ].join("\n");
    const runtime = scripted({ cloned: true, branch: true, worktrees });
    const checkout = await prepareCheckout(runtime, request);
    expect(checkout).toMatchObject({ worktree: "/elsewhere/DASH-1", base: null, reused: true });
    expect(execs(runtime).some((argv) => argv.includes("add"))).toBe(false);
    // The brief is written again, with the latest review.
    expect(execs(runtime).at(-1)?.[1]).toBe("/elsewhere/DASH-1");
  });

  test("a branch whose worktree is gone gets a worktree again", async () => {
    const runtime = scripted({ cloned: true, branch: true, worktrees: "" });
    const checkout = await prepareCheckout(runtime, request);
    expect(checkout).toMatchObject({ base: null, reused: true });
    expect(execs(runtime)).toContainEqual([
      "git",
      "-C",
      "/home/dev/src/dash",
      "worktree",
      "add",
      "/home/dev/.herdr-board/worktrees/dash/DASH-1",
      "board/DASH-1",
    ]);
  });

  test("a failing step: CheckoutError naming it, with git's message", async () => {
    const runtime = scripted({
      cloned: true,
      branch: false,
      worktrees: "",
      fail: { argv: "fetch", result: { code: 128, stderr: "fatal: could not read from remote\n" } },
    });
    const error = await prepareCheckout(runtime, request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CheckoutError);
    expect(error).toMatchObject({
      step: "fetch",
      unreachable: false,
      message: "fetch on gpu-box failed: fatal: could not read from remote",
    });
  });

  test("an unreachable node: CheckoutError marked unreachable", async () => {
    const runtime = scripted({ cloned: true, branch: false, worktrees: "" });
    runtime.machine("gpu-box", "unreachable");
    const error = await prepareCheckout(runtime, request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CheckoutError);
    expect(error).toMatchObject({ step: "home", unreachable: true });
  });

  test("the clone path: the node's [nodes.<name>] clone, its alias, else the default", () => {
    const project = { slug: "dash", nodes: { self: { clone: "/src/dash" } } };
    expect(clonePath(project, "gpu-box")).toBe("~/.herdr-board/repos/dash");
    expect(clonePath(project, "control", ["self"])).toBe("/src/dash");
  });

  test("worktreeOfBranch reads git's porcelain list", () => {
    expect(
      worktreeOfBranch("worktree /a\nHEAD 1\nbranch refs/heads/board/X-1\n", "board/X-1"),
    ).toBe("/a");
    expect(worktreeOfBranch("worktree /a\nHEAD 1\ndetached\n", "board/X-1")).toBeUndefined();
  });
});

describe("prepareReviewCheckout (§8.2) with the fake runtime", () => {
  const review: ReviewCheckoutRequest = {
    ...request,
    brief: ({ base, head }) => `# DASH-1\n${base}..${head}\n`,
  };

  test("a fetch, the branch's head, the merge base, then a detached worktree of its own", async () => {
    const runtime = new FakeRuntime({ topology }).onExec((_name, argv) => {
      const line = argv.join(" ");
      if (argv[0] === "sh" && argv[2]?.includes("$HOME")) return { stdout: HOME };
      if (line.includes("rev-parse")) return { stdout: "9e8d7b6\n" };
      if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
      return {};
    });
    const checkout = await prepareReviewCheckout(runtime, review);
    expect(checkout).toEqual({
      node: "gpu-box",
      clone: "/home/dev/src/dash",
      worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1-review",
      branch: "board/DASH-1",
      base: { ref: "origin/main", commit: "3f2c1a0" },
      head: "9e8d7b6",
    });
    const wt = "/home/dev/.herdr-board/worktrees/dash/DASH-1-review";
    expect(execs(runtime)).toEqual([
      ["sh", "-c", 'printf "%s" "$HOME"'],
      ["test", "-e", "/home/dev/src/dash/.git"],
      ["git", "-C", "/home/dev/src/dash", "fetch", "--prune", "origin"],
      [
        "git",
        "-C",
        "/home/dev/src/dash",
        "rev-parse",
        "--verify",
        "refs/heads/board/DASH-1^{commit}",
      ],
      ["git", "-C", "/home/dev/src/dash", "merge-base", "origin/main", "9e8d7b6"],
      ["git", "-C", "/home/dev/src/dash", "worktree", "remove", "--force", wt],
      ["git", "-C", "/home/dev/src/dash", "worktree", "prune"],
      ["git", "-C", "/home/dev/src/dash", "worktree", "add", "--detach", wt, "9e8d7b6"],
      ["sh", wt, "/.board/ticket.md"],
      ["sh", wt, ".board/ticket.md", "# DASH-1\n3f2c1a0..9e8d7b6\n"],
    ]);
  });

  test("without a clone or the ticket's branch on the node, it fails", async () => {
    const noClone = scripted({ cloned: false, branch: false, worktrees: "" });
    const error = await prepareReviewCheckout(noClone, review).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CheckoutError);
    expect(error).toMatchObject({ step: "clone", unreachable: false });
    expect(execs(noClone).some((argv) => argv.includes("clone"))).toBe(false);

    const noBranch = new FakeRuntime({ topology }).onExec((_name, argv) =>
      argv.join(" ").includes("rev-parse")
        ? { code: 128, stderr: "fatal: Needed a single revision" }
        : argv[0] === "sh"
          ? { stdout: HOME }
          : {},
    );
    const missing = await prepareReviewCheckout(noBranch, review).catch((e: unknown) => e);
    expect(missing).toMatchObject({ step: "worktree" });
    expect((missing as Error).message).toContain("Needed a single revision");
  });
});

describe("prepareCheckout (§7.5) running git on this machine", () => {
  let root: string;
  let home: string;
  let origin: string;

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

  beforeEach(async () => {
    // Resolved, as git reports it (on macOS the temporary folder is behind a symlink).
    root = await realpath(await tempDir());
    home = join(root, "home");
    origin = join(root, "origin");
    await must(["mkdir", "-p", home, origin]);
    await must(["git", "init", "-q", "-b", "main", origin]);
    await must(["git", "-C", origin, "commit", "-q", "--allow-empty", "-m", "Initial commit"]);
  });
  afterEach(async () => {
    await removeDir(root);
  });

  test("clone, worktree, brief; .board/ticket.md isn't seen by git; a second run reuses it", async () => {
    const runtime = new FakeRuntime({ topology }).onExec((_node, argv, options) =>
      sh(argv, options.cwd),
    );
    const local: CheckoutRequest = {
      ...request,
      project: { slug: "dash", repo: origin, base_branch: "main", nodes: {} },
    };
    const first = await prepareCheckout(runtime, local);
    expect(first).toMatchObject({
      clone: join(home, ".herdr-board/repos/dash"),
      worktree: join(home, ".herdr-board/worktrees/dash/DASH-1"),
      branch: "board/DASH-1",
      cloned: true,
      reused: false,
    });
    expect(await readFile(join(first.worktree, ".board/ticket.md"), "utf8")).toBe(request.brief);
    expect((await must(["git", "-C", first.worktree, "branch", "--show-current"])).trim()).toBe(
      "board/DASH-1",
    );
    expect(await must(["git", "-C", first.worktree, "status", "--porcelain"])).toBe("");

    // The agent commits; the review rejects; the rework run gets a new brief.
    await must(["git", "-C", first.worktree, "commit", "-q", "--allow-empty", "-m", "Work"]);
    const second = await prepareCheckout(runtime, { ...local, brief: "# DASH-1, round 2\n" });
    expect(second).toMatchObject({ worktree: first.worktree, cloned: false, reused: true });
    expect(await readFile(join(first.worktree, ".board/ticket.md"), "utf8")).toBe(
      "# DASH-1, round 2\n",
    );
    expect(await must(["git", "-C", first.worktree, "log", "-1", "--format=%s"])).toBe("Work\n");
    const exclude = await readFile(join(first.clone, ".git/info/exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l === "/.board/ticket.md")).toHaveLength(1);
    expect(await must(["git", "-C", first.worktree, "status", "--porcelain"])).toBe("");
  });

  test("a planning run gets a detached worktree with .board/request.md, removed afterwards", async () => {
    const runtime = new FakeRuntime({ topology }).onExec((_node, argv, options) =>
      sh(argv, options.cwd),
    );
    const checkout = await preparePlanCheckout(runtime, {
      node: request.node,
      project: { slug: "dash", repo: origin, base_branch: "main", nodes: {} },
      run: "r_abc",
      request: "# Request\n\nPlan it.\n",
    });
    expect(checkout).toMatchObject({
      clone: join(home, ".herdr-board/repos/dash"),
      worktree: join(home, ".herdr-board/worktrees/dash/plan-r_abc"),
      base: "origin/main",
      cloned: true,
    });
    expect(await readFile(join(checkout.worktree, ".board/request.md"), "utf8")).toBe(
      "# Request\n\nPlan it.\n",
    );
    // Detached: no branch of its own, and git doesn't see the request.
    expect((await must(["git", "-C", checkout.worktree, "branch", "--show-current"])).trim()).toBe(
      "",
    );
    expect(await must(["git", "-C", checkout.clone, "branch", "--list"])).toBe("* main\n");
    expect(await must(["git", "-C", checkout.worktree, "status", "--porcelain"])).toBe("");

    await removePlanWorktree(runtime, request.node, checkout.worktree);
    expect((await sh(["test", "-e", checkout.worktree])).code).not.toBe(0);
    expect(
      await must(["git", "-C", checkout.clone, "worktree", "list", "--porcelain"]),
    ).not.toContain("plan-r_abc");
  });

  test("a review worktree is detached at the submitted commit; a commit in it doesn't move the branch", async () => {
    const runtime = new FakeRuntime({ topology }).onExec((_node, argv, options) =>
      sh(argv, options.cwd),
    );
    const project = { slug: "dash", repo: origin, base_branch: "main", nodes: {} };
    const work = await prepareCheckout(runtime, { ...request, project });
    await must(["git", "-C", work.worktree, "commit", "-q", "--allow-empty", "-m", "Work"]);
    const head = (await must(["git", "-C", work.worktree, "rev-parse", "HEAD"])).trim();
    const main = (await must(["git", "-C", origin, "rev-parse", "main"])).trim();

    const briefs: { base: string; head: string }[] = [];
    const review = await prepareReviewCheckout(runtime, {
      ...request,
      project,
      brief: (diff) => {
        briefs.push(diff);
        return "# Review DASH-1\n";
      },
    });
    expect(review).toMatchObject({
      worktree: join(home, ".herdr-board/worktrees/dash/DASH-1-review"),
      branch: "board/DASH-1",
      base: { ref: "origin/main", commit: main },
      head,
    });
    expect(briefs).toEqual([{ base: main, head }]);
    expect(await readFile(join(review.worktree, ".board/ticket.md"), "utf8")).toBe(
      "# Review DASH-1\n",
    );
    expect((await must(["git", "-C", review.worktree, "rev-parse", "HEAD"])).trim()).toBe(head);
    expect((await must(["git", "-C", review.worktree, "branch", "--show-current"])).trim()).toBe(
      "",
    );
    expect(await must(["git", "-C", review.worktree, "status", "--porcelain"])).toBe("");

    // A commit in the review worktree doesn't move the ticket's branch.
    await must(["git", "-C", review.worktree, "commit", "-q", "--allow-empty", "-m", "Sneaky"]);
    expect((await must(["git", "-C", work.worktree, "rev-parse", "board/DASH-1"])).trim()).toBe(
      head,
    );

    // The next round replaces the review worktree, at the new head.
    await must(["git", "-C", work.worktree, "commit", "-q", "--allow-empty", "-m", "Rework"]);
    const reworked = (await must(["git", "-C", work.worktree, "rev-parse", "HEAD"])).trim();
    const again = await prepareReviewCheckout(runtime, {
      ...request,
      project,
      brief: () => "# Round 2\n",
    });
    expect(again.head).toBe(reworked);
    expect((await must(["git", "-C", again.worktree, "rev-parse", "HEAD"])).trim()).toBe(reworked);
    expect(await must(["git", "-C", again.worktree, "log", "-1", "--format=%s"])).toBe("Rework\n");

    // The implementer commits after its submission: the review reads the
    // commit it submitted, not the branch's head.
    await must(["git", "-C", work.worktree, "commit", "-q", "--allow-empty", "-m", "After"]);
    const third = await prepareReviewCheckout(runtime, {
      ...request,
      project,
      commit: reworked,
      brief: () => "# Round 3\n",
    });
    expect(third.head).toBe(reworked);
    expect((await must(["git", "-C", third.worktree, "rev-parse", "HEAD"])).trim()).toBe(reworked);
    expect(await must(["git", "-C", third.worktree, "log", "-1", "--format=%s"])).toBe("Rework\n");
  });
});
