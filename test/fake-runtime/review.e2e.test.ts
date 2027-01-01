/**
 * End to end (M6.1): the engine as `board-engine` starts it, with the fake
 * runtime in place of herdr-core. An implementer submits; on entering Agent
 * review the dispatcher starts a review run in a separate worktree detached
 * at the submitted commit (§8.2), even though the implementer commits after
 * it submitted, whose agent sees the ticket and the diff
 * only (§8.1); the reviewer runs `board review submit`, and the engine stores
 * the round, turning a `pass` with a major finding into a `reject`.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main as board } from "../../packages/cli/main.ts";
import { plainGit } from "../../packages/engine/dispatch/git.ts";
import { defaultConfigDir, type Engine, startEngine } from "../../packages/engine/main.ts";
import type { Topology } from "../../packages/engine/nodes/topology.ts";
import { removeDir, tempDir } from "../../packages/engine/store/test-support.test-helpers.ts";
import { type FakeCall, FakeRuntime, type FakeTerminal } from "./runtime.ts";

const TICKET = `---
key: DASH-1
type: task
title: Add a health check
status: refined
created: 2026-11-30T10:00:00Z
updated: 2026-11-30T10:00:00Z
---
## Description

Add \`GET /health\`.

## Acceptance criteria

- [ ] \`GET /health\` answers 200
`;

const SUMMARY = "Added GET /health, secret implementer notes";
const WORKTREE = "/home/dev/.herdr-board/worktrees/dash/DASH-1";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Runs the real `board` inside a fake agent's terminal, with its run's environment. */
async function boardIn(agent: FakeTerminal, argv: string[], output: string[]): Promise<number> {
  return board(argv, {
    env: agent.env,
    home: "/nonexistent",
    configDir: "/nonexistent/.config/herdr-board",
    cwd: "/",
    out: (text) => output.push(text),
    err: (text) => output.push(text),
  });
}

async function setup(review: unknown) {
  const home = await tempDir();
  cleanups.push(() => removeDir(home));
  const configDir = defaultConfigDir(home);
  await mkdir(configDir, { recursive: true });
  // The fake worker runs here, so its agents reach the engine on loopback,
  // which a real worker can't (§7.6): the port is chosen first, for engine_url.
  const port = freePort();
  await writeFile(
    join(configDir, "config.toml"),
    [
      'data_dir = "~/data"',
      'default_node = "gpu-box"',
      "[agents.implementer]",
      'argv = ["fake-agent"]',
      "[agents.reviewer]",
      'argv = ["fake-reviewer", "--model", "other"]',
      "[nodes.self]",
      'roles = ["control"]',
      '[nodes."gpu-box"]',
      'roles = ["worker"]',
      `engine_url = "http://127.0.0.1:${port}"`,
      "",
    ].join("\n"),
  );
  const project = join(home, "data/projects/dash");
  await mkdir(join(project, "tickets"), { recursive: true });
  await writeFile(
    join(project, "project.toml"),
    // One round, so the reject below ends the loop in human review (§8.3)
    // instead of starting a rework run.
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n[review]\nmax_rounds = 1\n',
  );
  await writeFile(join(project, "tickets/DASH-1.md"), TICKET);
  // Where the reviewer writes review.json; the fake runtime's terminals don't touch disk.
  const reviewDir = join(home, "review");
  await mkdir(reviewDir, { recursive: true });
  await writeFile(join(reviewDir, "review.json"), JSON.stringify(review));

  const implementer: string[] = [];
  const reviewer: string[] = [];
  let reviewed: (code: number) => void = () => {};
  const reviewerExited = new Promise<number>((resolve) => {
    reviewed = resolve;
  });
  let refusedSubmit = -1;
  let runtime: FakeRuntime | undefined;
  let branchHead = "9e8d7b6";
  const engine = await startEngine({
    update: false,
    home,
    configDir,
    bind: `127.0.0.1:${port}`,
    runtime: (topology: Topology) => {
      runtime = new FakeRuntime({ topology }).onExec((_node, argv) => {
        const line = plainGit(argv).join(" ");
        if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
        if (argv[0] === "test") return { code: 0 };
        // `board/<KEY>` is at 9e8d7b6 when the submission reads it; the
        // implementer commits a1b2c3d right after, while its turn goes on.
        const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
        if (commit !== undefined) {
          return { stdout: `${commit.startsWith("refs/") ? branchHead : commit}\n` };
        }
        if (line.includes("rev-list --count")) {
          branchHead = "a1b2c3d";
          return { stdout: "1\n" };
        }
        if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
        if (line.includes("rev-parse --verify")) return { code: 1 };
        return {};
      });
      runtime.program("fake-agent", {
        async start(agent) {
          agent.status("working");
          await boardIn(agent, ["submit", "DASH-1", "--summary", SUMMARY], implementer);
          agent.status("idle");
        },
      });
      runtime.program("fake-reviewer", {
        async start(agent) {
          agent.status("working");
          // A reviewer may not submit an implementation.
          refusedSubmit = await boardIn(agent, ["submit", "DASH-1", "--summary", "x"], reviewer);
          const code = await boardIn(
            agent,
            ["review", "submit", "DASH-1", "--file", join(reviewDir, "review.json")],
            reviewer,
          );
          agent.status("idle");
          reviewed(code);
        },
      });
      return runtime;
    },
  });
  cleanups.push(() => engine.stop());
  return {
    engine,
    runtime: () => runtime as FakeRuntime,
    implementer,
    reviewer,
    reviewerExited,
    refusedSubmit: () => refusedSubmit,
  };
}

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port as number;
  server.stop(true);
  return port;
}

test("a submission starts a review run in its own worktree, and its review is stored", async () => {
  const t = await setup({
    verdict: "pass",
    risk: "low",
    criteria: [{ text: "`GET /health` answers 200", met: true }],
    findings: [{ severity: "major", file: "src/health.ts", line: 3, title: "Hard-coded version" }],
  });
  expect(await t.reviewerExited).toBe(0);
  const runtime = t.runtime();
  await runtime.settle();
  const { store } = t.engine as Engine;

  expect(t.implementer).toEqual(["Submitted DASH-1: now agent_review (1 commit)"]);
  expect(t.refusedSubmit()).toBe(1);
  expect(t.reviewer.slice(1)).toEqual([
    "Submitted review round 1 of DASH-1: reject",
    "pass turned into reject: major finding: Hard-coded version",
  ]);

  // The review run: its own worktree at the submitted commit, the reviewer profile.
  const runs = store.runs();
  expect(runs.map((r) => r.kind)).toEqual(["implement", "review"]);
  const run = runs[1];
  if (!run) throw new Error("no review run");
  expect(run).toMatchObject({
    kind: "review",
    ticket: "DASH-1",
    profile: "reviewer",
    node: "gpu-box",
    worktree: `${WORKTREE}-review`,
    branch: "board/DASH-1",
    base: "main@3f2c1a0",
    head: "board/DASH-1@9e8d7b6",
  });
  expect(run.submitted_at).toBeString();

  const start = runtime.callsOf("start")[1] as Extract<FakeCall, { op: "start" }>;
  expect(start.argv.slice(0, 3)).toEqual(["fake-reviewer", "--model", "other"]);
  expect(start.argv.at(-1)).toContain('board review submit DASH-1 --file "$TMPDIR/review.json"');
  expect(start.options.cwd).toBe(`${WORKTREE}-review`);
  expect(start.options.labels).toMatchObject({ "board.run": run.id, "herdr.tab": "DASH-1" });
  const reviewerToken = start.options.env?.BOARD_TOKEN;
  expect(reviewerToken).not.toBe(runtime.callsOf("start")[0]?.options.env?.BOARD_TOKEN);

  // The implementation run recorded the commit it submitted.
  expect(runs[0]?.head).toBe("board/DASH-1@9e8d7b6");

  // The worktree is detached at the submitted commit, not at the branch's
  // later head; the brief names the diff, not the summary.
  const execs = runtime.callsOf("exec").map((c) => plainGit(c.argv));
  expect(execs.map((a) => a.join(" "))).toContain(
    "git -C /home/dev/.herdr-board/repos/dash rev-parse --verify 9e8d7b6^{commit}",
  );
  expect(execs.some((a) => a.join(" ").includes("a1b2c3d"))).toBe(false);
  expect(execs.map((a) => a.join(" "))).toContain(
    `git -C /home/dev/.herdr-board/repos/dash worktree add --detach ${WORKTREE}-review 9e8d7b6`,
  );
  const brief = execs.find(
    (a) => a[0] === "sh" && a[4] === `${WORKTREE}-review` && a[5] === ".board/ticket.md",
  )?.[6];
  expect(brief).toContain("- Diff: `git diff 3f2c1a0 9e8d7b6`");
  expect(brief).toContain("`GET /health` answers 200");
  expect(brief).not.toContain("secret implementer notes");

  // The round, as stored and committed by the run.
  const stored = JSON.parse(
    await readFile(join(store.dataDir, "projects/dash/reviews/DASH-1/round-1.json"), "utf8"),
  );
  expect(stored).toMatchObject({
    ticket: "DASH-1",
    round: 1,
    run: run.id,
    profile: "reviewer",
    base: "main@3f2c1a0",
    head: "board/DASH-1@9e8d7b6",
    verdict: "reject",
    risk: "low",
  });
  await store.commit();
  const log = Bun.spawnSync(["git", "-C", store.dataDir, "log", "--format=%B"]).stdout.toString();
  expect(log).toContain(`agent:${run.id}`);

  // The last round rejected: the ticket waits for the person (§8.3).
  expect(store.ticket("dash", "DASH-1")?.status).toBe("human_review");

  // One review run per entry into Agent review: more passes start no other.
  await t.engine.dispatcher.pass();
  expect(store.runs().filter((r) => r.kind === "review")).toHaveLength(1);
});
