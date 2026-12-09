import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deriveInbox } from "@herdr-board/core";
import { inboxInput } from "../views/inbox.ts";
import { enteredTimes, statusHistory } from "./history.ts";
import { DataFolder } from "./layout.ts";
import { Store } from "./store.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';

let dir: string;
let store: Store | undefined;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(join(dir, "projects/dash/project.toml"), PROJECT);
});
afterEach(async () => {
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

function ticket(key: string, status: string, updated: string, extra = ""): string {
  return `---\nkey: ${key}\ntype: task\ntitle: T ${key}\nstatus: ${status}\n${extra}created: 2026-11-01T00:00:00Z\nupdated: ${updated}\n---\nBody\n`;
}

async function put(key: string, status: string, updated: string, extra = ""): Promise<void> {
  await writeFile(
    join(dir, `projects/dash/tickets/${key}.md`),
    ticket(key, status, updated, extra),
  );
}

async function git(...args: string[]): Promise<void> {
  const child = Bun.spawn(["git", "-C", dir, ...args], {
    stdout: "ignore",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  });
  if ((await child.exited) !== 0) {
    throw new Error(`git ${args.join(" ")}: ${await new Response(child.stderr).text()}`);
  }
}

async function commit(message: string): Promise<void> {
  await git("add", "-A");
  await git("commit", "-q", "--allow-empty", "-m", message);
}

const tickets = (...list: [string, string][]) => list.map(([key, status]) => ({ key, status }));

describe("enteredTimes", () => {
  test("the updated time of the oldest version in the current state", async () => {
    await git("init", "-q");
    await put("DASH-1", "todo", "2026-11-01T00:00:00Z");
    await put("DASH-2", "todo", "2026-11-01T00:00:00Z");
    await commit("create");
    await put("DASH-1", "refined", "2026-11-05T00:00:00Z");
    await commit("refine");
    await put("DASH-1", "refined", "2026-11-06T00:00:00Z", "priority: 1\n");
    await commit("edit");
    await put("DASH-1", "todo", "2026-11-07T00:00:00Z");
    await commit("back");
    await put("DASH-1", "refined", "2026-11-08T00:00:00Z");
    await commit("again");
    await put("DASH-1", "refined", "2026-11-09T00:00:00Z", "priority: 2\n");
    await commit("edit again");

    const entered = await enteredTimes(
      new DataFolder(dir),
      "dash",
      tickets(["DASH-1", "refined"], ["DASH-2", "todo"]),
    );
    // Leaving and coming back counts from the return, not the first visit.
    expect(entered.get("DASH-1")).toBe("2026-11-08T00:00:00Z");
    // Created in its state.
    expect(entered.get("DASH-2")).toBe("2026-11-01T00:00:00Z");
  });

  test("nothing for a state change that isn't committed yet, or an uncommitted ticket", async () => {
    await git("init", "-q");
    await put("DASH-1", "todo", "2026-11-01T00:00:00Z");
    await commit("create");
    await put("DASH-1", "refined", "2026-11-05T00:00:00Z");
    await put("DASH-2", "todo", "2026-11-05T00:00:00Z");
    const entered = await enteredTimes(
      new DataFolder(dir),
      "dash",
      tickets(["DASH-1", "refined"], ["DASH-2", "todo"]),
    );
    expect([...entered]).toEqual([]);
  });

  test("an invalid old version ends the walk at the version after it", async () => {
    await git("init", "-q");
    await writeFile(join(dir, "projects/dash/tickets/DASH-1.md"), "---\nkey: DASH-1\n---\n");
    await commit("broken");
    await put("DASH-1", "todo", "2026-11-03T00:00:00Z");
    await commit("fixed");
    await put("DASH-1", "todo", "2026-11-04T00:00:00Z");
    await commit("edit");
    const entered = await enteredTimes(new DataFolder(dir), "dash", tickets(["DASH-1", "todo"]));
    expect(entered.get("DASH-1")).toBe("2026-11-03T00:00:00Z");
  });

  test("a deleted and recreated file walks back only to the recreation", async () => {
    await git("init", "-q");
    await put("DASH-1", "todo", "2026-11-01T00:00:00Z");
    await commit("create");
    await rm(join(dir, "projects/dash/tickets/DASH-1.md"));
    await commit("delete");
    await put("DASH-1", "todo", "2026-11-03T00:00:00Z");
    await commit("recreate");
    const entered = await enteredTimes(new DataFolder(dir), "dash", tickets(["DASH-1", "todo"]));
    expect(entered.get("DASH-1")).toBe("2026-11-03T00:00:00Z");
  });

  test("nothing without a git repository", async () => {
    await put("DASH-1", "todo", "2026-11-01T00:00:00Z");
    const entered = await enteredTimes(new DataFolder(dir), "dash", tickets(["DASH-1", "todo"]));
    expect([...entered]).toEqual([]);
  });
});

describe("the store and the inbox", () => {
  test("a notice raised before the ticket left and came back stays resolved", async () => {
    await git("init", "-q");
    await put("DASH-1", "human_review", "2026-11-01T00:00:00Z");
    await commit("create");
    await put("DASH-1", "in_progress", "2026-11-03T00:00:00Z");
    await commit("changes");
    await put("DASH-1", "human_review", "2026-11-05T00:00:00Z");
    await commit("back");
    // A later edit that keeps the state doesn't count as entering it.
    await put("DASH-1", "human_review", "2026-11-09T00:00:00Z", "priority: 1\n");
    await commit("edit");
    await mkdir(join(dir, "runtime"), { recursive: true });
    const notice = (since: string) => ({
      kind: "integration_failed",
      project: "dash",
      ticket: "DASH-1",
      status: "human_review",
      since,
    });
    await writeFile(
      join(dir, "runtime/inbox.json"),
      JSON.stringify({
        notices: [notice("2026-11-02T00:00:00Z"), notice("2026-11-06T00:00:00Z")],
        dismissed: [],
      }),
    );
    store = await Store.open({ dataDir: dir });
    expect(store.enteredAt("dash", "DASH-1")).toBe("2026-11-05T00:00:00Z");
    const items = deriveInbox(inboxInput(store, new Date("2026-11-10T00:00:00Z")));
    // The old notice is resolved; the new one is open (and replaces human_review).
    expect(items.map((i) => [i.kind, i.since])).toEqual([
      ["integration_failed", "2026-11-06T00:00:00Z"],
    ]);
  });

  test("human_review is as old as the ticket's stay in review", async () => {
    await git("init", "-q");
    await put("DASH-1", "human_review", "2026-11-05T00:00:00Z");
    await commit("create");
    await put("DASH-1", "human_review", "2026-11-09T00:00:00Z", "priority: 1\n");
    await commit("edit");
    store = await Store.open({ dataDir: dir });
    const items = deriveInbox(inboxInput(store, new Date("2026-11-10T00:00:00Z")));
    expect(items.map((i) => [i.kind, i.since])).toEqual([["human_review", "2026-11-05T00:00:00Z"]]);
  });

  test("writing a ticket in a new state sets its entry time", async () => {
    await put("DASH-1", "todo", "2026-11-01T00:00:00Z");
    store = await Store.open({ dataDir: dir });
    expect(store.enteredAt("dash", "DASH-1")).toBeUndefined();
    const t = store.ticket("dash", "DASH-1");
    if (!t) throw new Error("no ticket");
    await store.writeTicket(
      "dash",
      { ...t, title: "Renamed", updated: "2026-11-02T00:00:00Z" },
      "human",
    );
    expect(store.enteredAt("dash", "DASH-1")).toBeUndefined();
    await store.writeTicket(
      "dash",
      { ...t, status: "refined", updated: "2026-11-03T00:00:00Z" },
      "human",
    );
    expect(store.enteredAt("dash", "DASH-1")).toBe("2026-11-03T00:00:00Z");
  });
});

describe("statusHistory", () => {
  const folder = () => new DataFolder(dir);
  const current = (status: string, updated: string) => ({
    key: "DASH-1",
    status,
    created: "2026-11-01T00:00:00Z",
    updated,
  });

  test("one entry per committed version in another state, with its commit's authors", async () => {
    await git("init", "-q");
    await put("DASH-1", "todo", "2026-11-01T00:00:00Z");
    await commit("Update DASH-1\n\nDASH-1: manual\n");
    await put("DASH-1", "todo", "2026-11-02T00:00:00Z", "priority: 1\n");
    await commit("Update DASH-1\n\nDASH-1: human\n");
    await put("DASH-1", "refined", "2026-11-03T00:00:00Z");
    await commit("Update DASH-1, DASH-2\n\nDASH-1: human, agent:r-1\nDASH-2: system\n");
    // An invalid version is skipped.
    await writeFile(join(dir, "projects/dash/tickets/DASH-1.md"), "not a ticket\n");
    await commit("Update DASH-1\n\nDASH-1: manual\n");
    await put("DASH-1", "in_progress", "2026-11-04T00:00:00Z");
    await commit("Update DASH-1\n\nDASH-1: agent:r-2\n");

    const history = await statusHistory(
      folder(),
      "dash",
      current("in_progress", "2026-11-04T00:00:00Z"),
      [],
    );
    expect(history).toEqual([
      {
        at: "2026-11-04T00:00:00Z",
        exact: false,
        from: "refined",
        to: "in_progress",
        by: ["agent:r-2"],
      },
      {
        at: "2026-11-03T00:00:00Z",
        exact: false,
        from: "todo",
        to: "refined",
        by: ["human", "agent:r-1"],
      },
      { at: "2026-11-01T00:00:00Z", exact: true, from: null, to: "todo", by: ["manual"] },
    ]);
  });

  test("a state not committed yet comes first, by the pending authors", async () => {
    await git("init", "-q");
    await put("DASH-1", "todo", "2026-11-01T00:00:00Z");
    await commit("Update DASH-1\n\nDASH-1: manual\n");
    const history = await statusHistory(
      folder(),
      "dash",
      current("refined", "2026-11-05T00:00:00Z"),
      ["human"],
    );
    expect(history[0]).toEqual({
      at: "2026-11-05T00:00:00Z",
      exact: false,
      from: "todo",
      to: "refined",
      by: ["human"],
    });
    expect(history).toHaveLength(2);
  });

  // Created in todo at 00:00 and moved to refined at 00:05, before the batch
  // was committed: git never saw todo, so the creation state isn't known.
  test("a ticket created and moved in one batch doesn't claim an exact creation state", async () => {
    await git("init", "-q");
    await put("DASH-1", "refined", "2026-11-01T00:05:00Z");
    await commit("Update DASH-1\n\nDASH-1: human\n");
    const history = await statusHistory(
      folder(),
      "dash",
      current("refined", "2026-11-01T00:05:00Z"),
      [],
    );
    expect(history).toEqual([
      { at: "2026-11-01T00:05:00Z", exact: false, from: null, to: "refined", by: ["human"] },
    ]);
    // Not committed at all: the same holds for the ticket as it is.
    await rm(join(dir, ".git"), { recursive: true });
    const uncommitted = await statusHistory(
      folder(),
      "dash",
      current("refined", "2026-11-01T00:05:00Z"),
      ["human"],
    );
    expect(uncommitted).toEqual([
      { at: "2026-11-01T00:05:00Z", exact: false, from: null, to: "refined", by: ["human"] },
    ]);
  });

  // A transition at 10:00:00 and a title edit at 10:00:25 in one batch: the
  // committed version says 10:00:25, the engine's record says 10:00:00.
  test("the engine's record times the change into the current state", async () => {
    await git("init", "-q");
    await put("DASH-1", "todo", "2026-11-01T00:00:00Z");
    await commit("Update DASH-1\n\nDASH-1: manual\n");
    await put("DASH-1", "refined", "2026-11-02T10:00:25Z");
    await commit("Update DASH-1\n\nDASH-1: human\n");
    const now = current("refined", "2026-11-02T10:00:25Z");
    const history = await statusHistory(folder(), "dash", now, [], "2026-11-02T10:00:00Z");
    expect(history[0]).toMatchObject({ at: "2026-11-02T10:00:00Z", exact: true, to: "refined" });
    // Without the record, the version's time stands in, as an upper bound.
    const plain = await statusHistory(folder(), "dash", now, []);
    expect(plain[0]).toMatchObject({ at: "2026-11-02T10:00:25Z", exact: false });
    // A record from an earlier stay in the state (before the change before) isn't used.
    const stale = await statusHistory(folder(), "dash", now, [], "2026-10-30T00:00:00Z");
    expect(stale[0]).toMatchObject({ at: "2026-11-02T10:00:25Z", exact: false });
    // Nor one for a ticket still in the state it was created in.
    await rm(join(dir, ".git"), { recursive: true });
    const created = await statusHistory(
      folder(),
      "dash",
      current("todo", "2026-11-01T00:00:00Z"),
      [],
      "2026-11-01T05:00:00Z",
    );
    expect(created).toEqual([
      { at: "2026-11-01T00:00:00Z", exact: true, from: null, to: "todo", by: [] },
    ]);
  });
});
