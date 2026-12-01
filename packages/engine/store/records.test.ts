import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "./store.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';

let dir: string;
let store: Store | undefined;

beforeEach(async () => {
  dir = await tempDir();
  await put("projects/dash/project.toml", PROJECT);
});
afterEach(async () => {
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

async function put(path: string, text: string): Promise<void> {
  await mkdir(join(dir, path, ".."), { recursive: true });
  await writeFile(join(dir, path), text);
}

const review = (ticket: string, round: number) =>
  JSON.stringify({
    ticket,
    round,
    run: "r1",
    profile: "reviewer",
    base: "main@1",
    head: "board/x@2",
    verdict: "pass",
    risk: "low",
    criteria: [],
    findings: [],
    submitted: "2026-11-30T00:00:00Z",
  });

const run = (id: string, state: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    id,
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "self",
    terminal: "self/t1",
    worktree: null,
    branch: null,
    state,
    started_at: "2026-11-30T00:00:00Z",
    ended_at: null,
    ...extra,
  });

test("reviews: valid rounds load; misplaced and invalid ones are reported", async () => {
  await put("projects/dash/reviews/DASH-1/round-2.json", review("DASH-1", 2));
  await put("projects/dash/reviews/DASH-1/round-1.json", review("DASH-1", 1));
  await put("projects/dash/reviews/DASH-1/round-3.json", review("DASH-1", 4));
  await put("projects/dash/reviews/DASH-2/round-1.json", review("DASH-1", 1));
  await put("projects/dash/reviews/DASH-3/round-1.json", "{");
  await put("projects/dash/reviews/DASH-3/notes.txt", "ignored");
  store = await Store.open({ dataDir: dir });
  expect(store.reviews("dash").map((r) => [r.ticket, r.round])).toEqual([
    ["DASH-1", 1],
    ["DASH-1", 2],
  ]);
  expect(store.problems().map((p) => p.path)).toEqual([
    "projects/dash/reviews/DASH-1/round-3.json",
    "projects/dash/reviews/DASH-2/round-1.json",
    "projects/dash/reviews/DASH-3/round-1.json",
  ]);
});

test("drafts: the id must match the file name and the project its folder", async () => {
  const draft = (id: string, project = "dash") =>
    JSON.stringify({
      id,
      project,
      run: "r_plan",
      prompt: "p",
      created: "2026-11-30T00:00:00Z",
      tickets: [{ ref: "a", type: "task", title: "A", body: "" }],
    });
  await put("projects/dash/drafts/d1.json", draft("d1"));
  await put("projects/dash/drafts/d2.json", draft("other"));
  await put("projects/dash/drafts/d3.json", draft("d3", "gateway"));
  await put("projects/dash/drafts/d4.json", JSON.stringify({ id: "d4" }));
  store = await Store.open({ dataDir: dir });
  expect(store.drafts("dash").map((d) => d.id)).toEqual(["d1"]);
  const problems = store.problems();
  expect(problems.map((p) => p.path)).toEqual([
    "projects/dash/drafts/d2.json",
    "projects/dash/drafts/d3.json",
    "projects/dash/drafts/d4.json",
  ]);
  expect(problems[2]?.field).toBeString();
});

test("runs: the last line of a run wins; bad lines are reported with their number", async () => {
  await put(
    "runtime/runs.jsonl",
    [
      run("r1", "working"),
      "not json",
      run("r2", "working"),
      run("r3", "submitted"),
      "",
      run("r1", "stopped", { ended_at: "2026-11-30T01:00:00Z" }),
    ].join("\n"),
  );
  store = await Store.open({ dataDir: dir });
  expect(store.runs().map((r) => [r.id, r.state])).toEqual([
    ["r1", "stopped"],
    ["r2", "working"],
  ]);
  expect(store.problems()).toEqual([
    { path: "runtime/runs.jsonl", line: 2, message: "not valid JSON" },
    expect.objectContaining({ path: "runtime/runs.jsonl", line: 4, field: "ended_at" }),
  ]);
});

test("inbox.json: missing is empty; invalid is reported and never overwritten", async () => {
  store = await Store.open({ dataDir: dir });
  expect(store.inbox()).toEqual({ notices: [], dismissed: [] });
  await store.writeInbox({ notices: [], dismissed: [] });
  await store.close();

  await put("runtime/inbox.json", '{"dismissed": "no"}');
  store = await Store.open({ dataDir: dir });
  expect(store.inbox()).toEqual({ notices: [], dismissed: [] });
  expect(store.problems()).toEqual([
    expect.objectContaining({ path: "runtime/inbox.json", field: "dismissed" }),
  ]);
  await expect(store.writeInbox({ notices: [], dismissed: [] })).rejects.toThrow("invalid");
  expect(await readFile(join(dir, "runtime/inbox.json"), "utf8")).toBe('{"dismissed": "no"}');
});
