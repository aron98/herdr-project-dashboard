/** `board pause | resume` and `board project pause | resume | delete` (§7.1, §13.4), against the engine's API. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemovalPreview } from "@herdr-board/core";
import { type EngineServer, Store, startServer } from "@herdr-board/engine";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { main } from "./main.ts";

const TOKEN = "test-token-0123456789";
const PREVIEW: RemovalPreview = {
  project: "dash",
  name: "Dashboard",
  tickets: 1,
  open_tickets: 1,
  runs: [],
  chats: 0,
  schedules: 0,
  worktrees: [],
  unmerged: [
    {
      node: "gpu-box",
      ticket: "DASH-1",
      branch: "board/DASH-1",
      commits: 2,
      uncommitted: 0,
      worktree: null,
    },
  ],
  issues: [],
  pull_requests: [],
  unknown_nodes: [],
  seen: "seen-1",
};

let dir: string;
let store: Store;
let server: EngineServer;
let ended: string[];
let removed: unknown[];

beforeEach(async () => {
  dir = await tempDir();
  ended = [];
  removed = [];
  await mkdir(join(dir, "data/projects/dash"), { recursive: true });
  await writeFile(
    join(dir, "data/projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:octo/dash.git"\n',
  );
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  const refuse = () => Promise.reject(new Error("not here"));
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    dispatcher: {
      restart: refuse,
      plan: refuse,
      endPaused: async (project) => {
        ended.push(project);
        return [];
      },
    },
    remover: {
      preview: async () => PREVIEW,
      remove: async (slug, request) => {
        removed.push({ slug, ...request });
        return {
          project: slug,
          commit: "abc",
          restore: `git -C /data checkout abc -- projects/${slug}`,
          waiting_nodes: [],
          closed_pull_requests: [],
        };
      },
    },
  });
});

afterEach(async () => {
  await server.stop();
  await store.close();
  await removeDir(dir);
});

async function board(
  argv: string[],
  answers: { yes?: boolean; text?: string } = {},
): Promise<{ code: number; out: string; err: string; asked: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const code = await main(argv, {
    env: { BOARD_URL: server.url.origin, BOARD_TOKEN: TOKEN },
    home: dir,
    configDir: join(dir, "config"),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    ask: async (q) => {
      asked.push(q);
      return answers.yes;
    },
    prompt: async (q) => {
      asked.push(q);
      return answers.text;
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), asked };
}

async function working(): Promise<void> {
  await store.writeRun({
    id: "r1",
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t1",
    worktree: null,
    branch: null,
    state: "working",
    started_at: new Date().toISOString(),
    ended_at: null,
  });
}

test("pause and resume everything", async () => {
  expect(await board(["pause"])).toMatchObject({
    code: 0,
    out: "Paused every project.",
    asked: [],
  });
  expect(store.pauseOf("dash")).toMatchObject({ all: true });
  const one = await board(["project", "resume", "dash"]);
  expect(one.code).toBe(1);
  expect(one.err).toContain("board resume");
  expect(await board(["resume"])).toMatchObject({ code: 0, out: "Resumed everything." });
  expect(store.pauseOf("dash")).toBeUndefined();
});

test("pause asks what becomes of the running agents, unless a flag says it", async () => {
  await working();
  const no = await board(["project", "pause", "dash"]);
  expect(no.asked).toHaveLength(1);
  expect(no.out).toBe("Paused dash. 1 agent finishes its run: DASH-1 on gpu-box.");
  expect(ended).toEqual([]);
  expect((await board(["project", "pause", "dash", "--finish"])).asked).toEqual([]);
  expect((await board(["project", "pause", "dash"], { yes: true })).out).toBe(
    "Paused dash. No agent is left.",
  );
  expect((await board(["project", "pause", "dash", "--end"])).asked).toEqual([]);
  expect(ended).toEqual(["dash", "dash"]);
  expect((await board(["project", "pause", "dash", "--end", "--finish"])).code).toBe(2);
});

test("delete shows what isn't merged, and needs the project's name", async () => {
  const shown = await board(["project", "delete", "dash", "--dry-run"]);
  expect(shown.out).toContain("board/DASH-1 on gpu-box: 2 commits that aren't merged");

  for (const text of [undefined, "other"]) {
    const not = await board(["project", "delete", "dash"], text === undefined ? {} : { text });
    expect(not.code).toBe(1);
    expect(not.out).toContain("2 commits that aren't merged");
    expect(not.err).toContain("not deleted");
  }
  expect(removed).toEqual([]);

  const gone = await board(["project", "delete", "dash"], { text: "Dashboard" });
  expect(gone.code).toBe(0);
  expect(gone.out).toContain("git -C /data checkout abc -- projects/dash");
  const json = await board([
    "project",
    "delete",
    "dash",
    "--name",
    "dash",
    "--close-pull-requests",
    "--json",
  ]);
  expect(JSON.parse(json.out)).toMatchObject({ project: "dash", commit: "abc" });
  expect(json.err).toContain("2 commits that aren't merged");
  expect(removed).toEqual([
    { slug: "dash", name: "Dashboard", seen: "seen-1", closePullRequests: false },
    { slug: "dash", name: "dash", seen: "seen-1", closePullRequests: true },
  ]);
});
