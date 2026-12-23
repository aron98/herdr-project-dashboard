/** The board's `⏲` and `⏰` (§3.1, §10) with a fake clock, in the host's time zone (D39). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Card } from "@herdr-board/core";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { board } from "./board.ts";

let dir: string;
let store: Store | undefined;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/ops/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/ops/project.toml"),
    'name = "Ops"\nkey_prefix = "OPS"\nrepo = "git@example.com:example/ops.git"\n',
  );
});

afterEach(async () => {
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

async function ticket(key: string, status: string, dates: string): Promise<void> {
  await writeFile(
    join(dir, `projects/ops/tickets/${key}.md`),
    `---\nkey: ${key}\ntype: task\ntitle: ${key}\nstatus: ${status}\n${dates}created: 2026-11-20T10:00:00Z\nupdated: 2026-11-20T10:00:00Z\n---\n## Acceptance criteria\n\n- [ ] Done\n`,
  );
}

async function cards(now: Date): Promise<Map<string, Card>> {
  store ??= await Store.open({ dataDir: dir, commitInterval: 3_600_000, watch: false });
  const project = store.project("ops");
  if (!project) throw new Error("no project ops");
  const view = board(store, project, now);
  const all = view.lanes.flatMap((lane) => Object.values(lane.cells).flat());
  return new Map(all.map((c) => [c.key, c]));
}

/** Midnight starting 3 December 2026 in the host's time zone, as `new Date` reads it. */
const MIDNIGHT = new Date(2026, 11, 3).getTime();

describe("deferred and due", () => {
  test("a date alone is not before, and due from, midnight in the host's time zone", async () => {
    await ticket("OPS-1", "refined", "not_before: 2026-12-03\n");
    await ticket("OPS-2", "in_progress", "due: 2026-12-03\n");

    let c = await cards(new Date(MIDNIGHT - 1));
    expect(c.get("OPS-1")).toMatchObject({ state: "deferred", deferred: true, overdue: false });
    expect(c.get("OPS-2")).toMatchObject({ deferred: false, overdue: false });

    c = await cards(new Date(MIDNIGHT));
    expect(c.get("OPS-1")).toMatchObject({ state: "ready", deferred: false });
    expect(c.get("OPS-2")).toMatchObject({ overdue: true });
  });

  test("a date-time is compared as it is", async () => {
    await ticket("OPS-1", "todo", "not_before: 2026-12-03T08:00:00Z\ndue: 2026-12-04T08:00:00Z\n");

    let c = await cards(new Date("2026-12-03T07:59:59Z"));
    expect(c.get("OPS-1")).toMatchObject({ state: "deferred", deferred: true, overdue: false });
    c = await cards(new Date("2026-12-03T08:00:00Z"));
    expect(c.get("OPS-1")).toMatchObject({ state: "ready", deferred: false, overdue: false });
    c = await cards(new Date("2026-12-04T08:00:00Z"));
    expect(c.get("OPS-1")).toMatchObject({ overdue: true });
  });

  test("without dates, a card is neither deferred nor overdue", async () => {
    await ticket("OPS-1", "todo", "");
    expect((await cards(new Date(MIDNIGHT))).get("OPS-1")).toMatchObject({
      deferred: false,
      overdue: false,
    });
  });
});

describe("node warning", () => {
  test("an open 'node unreachable' notice warns on the card until the ticket moves on", async () => {
    await ticket("OPS-1", "refined", "");
    await ticket("OPS-2", "refined", "");
    store ??= await Store.open({ dataDir: dir, commitInterval: 3_600_000, watch: false });
    await store.writeInbox({
      notices: [
        {
          kind: "agent_stopped",
          project: "ops",
          ticket: "OPS-1",
          status: "refined",
          reason: "node unreachable",
          since: "2026-12-03T08:00:00Z",
        },
        // Raised in a state the ticket has left: resolved.
        {
          kind: "agent_stopped",
          project: "ops",
          ticket: "OPS-2",
          status: "in_progress",
          reason: "node unreachable",
          since: "2026-12-03T08:00:00Z",
        },
      ],
      dismissed: [],
    });
    const c = await cards(new Date(MIDNIGHT));
    expect(c.get("OPS-1")?.node_warning).toBe("node unreachable");
    expect(c.get("OPS-2")?.node_warning).toBeNull();
  });
});

describe("merging (⧗, §3.1)", () => {
  test("a review state that integrates, after done, blocked, working and deferred (D45)", async () => {
    await ticket("OPS-1", "merging", "");
    await ticket("OPS-2", "human_review", "");
    await ticket("OPS-3", "agent_review", "");
    // Neither open dependencies nor a date ahead count in a review state.
    await ticket("OPS-4", "merging", "not_before: 2027-01-01\ndepends_on: [OPS-2]\n");
    await ticket("OPS-5", "merging", "");
    await ticket("OPS-6", "merging", "");
    await ticket("OPS-7", "done", "");
    store = await Store.open({ dataDir: dir, commitInterval: 3_600_000, watch: false });
    for (const [key, state] of [
      ["OPS-5", "working"],
      ["OPS-6", "blocked"],
    ] as const) {
      await store.writeRun({
        id: `r_${key}`,
        kind: "implement",
        project: "ops",
        ticket: key,
        profile: "implementer",
        node: "self",
        terminal: "self/t1",
        worktree: null,
        branch: `board/${key}`,
        state,
        started_at: "2026-12-01T08:00:00Z",
        ended_at: null,
      });
    }
    const c = await cards(new Date(MIDNIGHT));
    expect(Object.fromEntries([...c].map(([key, card]) => [key, card.state]))).toEqual({
      "OPS-1": "merging",
      "OPS-2": "review",
      "OPS-3": "review",
      "OPS-4": "merging",
      "OPS-5": "working",
      "OPS-6": "blocked",
      "OPS-7": "done",
    });
  });
});
