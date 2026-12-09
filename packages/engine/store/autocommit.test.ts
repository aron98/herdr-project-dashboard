/** The store's git history and hand edits (§5.6), with a temporary git repository. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EventEmitter } from "node:events";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseTicket, type Ticket } from "@herdr-board/core";
import { git } from "./git.ts";
import {
  DeletedTicketError,
  InvalidFileError,
  Store,
  type StoreOptions,
  UnknownProjectError,
} from "./store.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';

function ticketText(key: string, title = `Do ${key}`): string {
  return `---
key: ${key}
type: task
title: ${title}
status: backlog
created: 2026-11-29T16:40:00Z
updated: 2026-11-29T16:40:00Z
---

Body of ${key}.
`;
}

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

async function open(options: Partial<StoreOptions> = {}): Promise<Store> {
  await store?.close();
  store = await Store.open({ dataDir: dir, commitInterval: 60_000, watchDebounce: 20, ...options });
  return store;
}

/** Commit messages, newest first. */
async function messages(): Promise<string[]> {
  const out = await git(dir, ["log", "--format=%B%x00"]).catch(() => "");
  return out
    .split("\0")
    .map((m) => m.trim())
    .filter((m) => m !== "");
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const until = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/** Gives the watcher time to see (and ignore) the engine's own writes. */
const settle = () => Bun.sleep(200);

const SCHEDULE = `---
id: weekly
cron: "0 6 * * 1"
timezone: Europe/Berlin
spawn_into: refined
template:
  type: task
  title: Update dependencies
---
Body.
`;

const REVIEW = JSON.stringify({
  ticket: "DASH-1",
  round: 1,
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

const DRAFT = JSON.stringify({
  id: "d1",
  project: "dash",
  run: "r_plan",
  prompt: "p",
  created: "2026-11-30T00:00:00Z",
  tickets: [{ ref: "a", type: "task", title: "A", body: "" }],
});

const ticketPath = (key: string) => `projects/dash/tickets/${key}.md`;

/** A ticket parsed from {@link ticketText}. */
function fixture(key: string): Ticket {
  const parsed = parseTicket(ticketText(key));
  if (!parsed.ok) throw new Error("bad fixture");
  return parsed.value;
}

function ticket(s: Store, key: string): Ticket {
  const t = s.ticket("dash", key);
  if (!t) throw new Error(`no ticket ${key}`);
  return t;
}

describe("auto-commit", () => {
  test("a new data folder becomes a repository; what was there is committed", async () => {
    await open();
    await store?.commit();
    const [first] = await messages();
    expect(first).toContain(".gitignore: system");
    expect(first).toContain("projects/dash/project.toml: manual");
    expect(await git(dir, ["status", "--porcelain"])).toBe("");
  });

  test("names the tickets that changed and who changed them", async () => {
    const s = await open();
    await s.commit();
    const key = await s.nextKey("dash", "human");
    const base = fixture(key);
    await s.writeTicket("dash", base, "human");
    await s.writeTicket("dash", { ...base, title: "Agent's title" }, "agent:r-12");
    await s.writeTicket("dash", { ...base, key: "DASH-2", title: "Planned" }, "system");
    await settle();
    await s.commit();
    expect((await messages())[0]).toBe(
      "Update DASH-1, DASH-2\n\nDASH-1: human, agent:r-12\nDASH-2: system",
    );
  });

  test("commits at most once per interval", async () => {
    const s = await open({ commitInterval: 300 });
    await s.commit();
    const before = (await messages()).length;
    // The interval starts with the first change. Under load, any step may take
    // longer than the interval, so the test checks when the commit came, not
    // that none has come yet after some delay.
    const started = performance.now();
    const key = await s.nextKey("dash", "human");
    await s.writeTicket("dash", fixture(key), "human");
    await waitFor(async () => (await messages()).length > before, "the batch commit");
    expect(performance.now() - started).toBeGreaterThanOrEqual(300);
    // Both changes, the key and the ticket, are in that one commit.
    expect(await messages()).toHaveLength(before + 1);
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: human");
  });

  test("commits pending changes when the store closes", async () => {
    const s = await open();
    await s.commit();
    const key = await s.nextKey("dash", "human");
    await s.writeTicket("dash", fixture(key), "human");
    await s.close();
    store = undefined;
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: human");
  });
});

describe("opening fails", () => {
  test("nothing is committed after a failed open, and the lock is free", async () => {
    // Loading fails after the history has opened: settings it can't read.
    await chmod(join(dir, "projects/dash/project.toml"), 0o000);
    try {
      await expect(open({ commitInterval: 30 })).rejects.toThrow();
      store = undefined;
    } finally {
      await chmod(join(dir, "projects/dash/project.toml"), 0o644);
    }
    // A timer left armed would now be able to commit.
    await Bun.sleep(200);
    expect(await messages()).toEqual([]);
    await open();
  });
});

describe("hand edits", () => {
  test("a changed ticket is reloaded and committed as manual", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Edited by hand"));
    await waitFor(() => ticket(s, "DASH-1").title === "Edited by hand", "the reload");
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: manual");
  });

  test("a hand edit after an engine write is listed with both authors", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    await s.writeTicket("dash", { ...ticket(s, "DASH-1"), title: "By the engine" }, "human");
    await settle();
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Then by hand"));
    await waitFor(() => ticket(s, "DASH-1").title === "Then by hand", "the reload");
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: human, manual");
  });

  test("new and deleted ticket files are picked up", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    await put(ticketPath("DASH-5"), ticketText("DASH-5"));
    await rm(join(dir, ticketPath("DASH-1")));
    await waitFor(
      () => s.ticket("dash", "DASH-5") !== undefined && s.ticket("dash", "DASH-1") === undefined,
      "the reload",
    );
    // The counter never hands out a key that appeared by hand.
    expect(await s.nextKey("dash", "human")).toBe("DASH-6");
    await settle();
    await s.commit();
    expect((await messages())[0]).toBe(
      "Update DASH-1, DASH-5, DASH-6\n\nDASH-1: manual\nDASH-5: manual\nDASH-6: human",
    );
  });

  test("an invalid file is kept as it is, reported and committed", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    const broken = ticketText("DASH-1").replace("status: backlog\n", "");
    await put(ticketPath("DASH-1"), broken);
    await waitFor(() => s.problemsWith(ticketPath("DASH-1")).length > 0, "the problem");

    // The last valid version is still shown, with the problem as its error badge.
    expect(ticket(s, "DASH-1").title).toBe("Do DASH-1");
    expect(s.problems().map((p) => p.path)).toEqual([ticketPath("DASH-1")]);
    // The engine doesn't overwrite it.
    await expect(s.writeTicket("dash", ticket(s, "DASH-1"), "human")).rejects.toBeInstanceOf(
      InvalidFileError,
    );
    expect(await readFile(join(dir, ticketPath("DASH-1")), "utf8")).toBe(broken);
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: manual");

    // Fixed by hand: the problem goes and the ticket is reloaded.
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Fixed"));
    await waitFor(() => ticket(s, "DASH-1").title === "Fixed", "the fix");
    expect(s.problems()).toEqual([]);
  });

  test("an invalid new ticket file is reported and not loaded", async () => {
    const s = await open();
    await put(ticketPath("DASH-3"), "not a ticket");
    await waitFor(() => s.problemsWith(ticketPath("DASH-3")).length > 0, "the problem");
    expect(s.ticket("dash", "DASH-3")).toBeUndefined();
  });

  test("project settings are reloaded; invalid ones keep the loaded project", async () => {
    const s = await open();
    await put("projects/dash/project.toml", PROJECT.replace("Dashboard", "Renamed"));
    await waitFor(() => s.project("dash")?.name === "Renamed", "the reload");

    await put("projects/dash/project.toml", 'name = "Broken"\n');
    await waitFor(() => s.problemsWith("projects/dash/project.toml").length > 0, "the problem");
    expect(s.project("dash")?.name).toBe("Renamed");

    await put("projects/dash/project.toml", PROJECT);
    await waitFor(() => s.project("dash")?.name === "Dashboard", "the fix");
    expect(s.problems()).toEqual([]);
  });

  test("a project reload keeps the last valid version of a ticket invalid on disk", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Valid"));
    await put("projects/dash/schedules/weekly.md", SCHEDULE);
    const s = await open();
    await put(ticketPath("DASH-1"), "not a ticket");
    await put("projects/dash/schedules/weekly.md", "not a schedule");
    await waitFor(() => s.problemsWith(ticketPath("DASH-1")).length > 0, "the problem");
    await waitFor(
      () => s.problemsWith("projects/dash/schedules/weekly.md").length > 0,
      "the schedule problem",
    );

    await put("projects/dash/project.toml", PROJECT.replace("Dashboard", "Renamed"));
    await waitFor(() => s.project("dash")?.name === "Renamed", "the project reload");
    expect(ticket(s, "DASH-1").title).toBe("Valid");
    expect(s.schedules("dash").map((x) => x.id)).toEqual(["weekly"]);
    expect(
      s
        .problems()
        .map((p) => p.path)
        .sort(),
    ).toEqual(["projects/dash/schedules/weekly.md", ticketPath("DASH-1")]);
  });

  test("a project folder deleted by hand is unloaded and reported", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    await rm(join(dir, "projects/dash"), { recursive: true });
    await waitFor(() => s.project("dash") === undefined, "the unload");
    expect(() => s.reviews("dash")).toThrow(UnknownProjectError);
    expect(s.problems()).toEqual([
      { path: "projects/dash", message: "the project folder was deleted; the project is unloaded" },
    ]);
    await s.commit();
    expect((await messages())[0]).toBe(
      "Update DASH-1\n\nDASH-1: manual\nprojects/dash/project.toml: manual",
    );

    // Put back, it is loaded again and the problem goes.
    await put("projects/dash/project.toml", PROJECT);
    await waitFor(() => s.project("dash") !== undefined, "the reload");
    expect(s.problems()).toEqual([]);
  });

  test("engine writes racing the watcher are never taken for hand edits", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open({ watchDebounce: 1 });
    await s.commit();
    const base = ticket(s, "DASH-1");
    for (let i = 0; i < 40; i++) {
      await s.writeTicket("dash", { ...base, title: `Write ${i}` }, "agent:r-1");
      if (i % 3 === 0) await Bun.sleep(2);
    }
    await settle();
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: agent:r-1");
  });

  test("reloads reach the change feed", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    await put("projects/dash/schedules/weekly.md", SCHEDULE);
    const s = await open();
    const subjects = (since: string) =>
      s.changes.since(since).changes.map(({ seq: _seq, at: _at, ...subject }) => subject);

    // A hand edit, valid or not, names its ticket.
    let start = s.changes.cursor();
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "By hand"));
    await waitFor(() => ticket(s, "DASH-1").title === "By hand", "the reload");
    await put(ticketPath("DASH-1"), "broken");
    await waitFor(() => s.problemsWith(ticketPath("DASH-1")).length > 0, "the problem");
    expect(subjects(start)).toEqual([
      { kind: "ticket", project: "dash", key: "DASH-1" },
      { kind: "ticket", project: "dash", key: "DASH-1" },
    ]);

    start = s.changes.cursor();
    await put("projects/dash/schedules/weekly.md", SCHEDULE.replace("0 6", "0 7"));
    await waitFor(() => subjects(start).length > 0, "the schedule change");
    expect(subjects(start)).toEqual([{ kind: "schedule", project: "dash", id: "weekly" }]);

    // A settings edit reloads the project.
    start = s.changes.cursor();
    await put("projects/dash/project.toml", PROJECT.replace("Dashboard", "Renamed"));
    await waitFor(() => s.project("dash")?.name === "Renamed", "the project reload");
    expect(subjects(start)).toEqual([{ kind: "project", project: "dash" }]);

    // So does unloading a deleted project.
    start = s.changes.cursor();
    await rm(join(dir, "projects/dash"), { recursive: true });
    await waitFor(() => s.project("dash") === undefined, "the unload");
    expect(subjects(start)).toContainEqual({ kind: "project", project: "dash" });
  });

  test("hand-edited reviews and drafts are reloaded and reach the change feed", async () => {
    const s = await open();
    let start = s.changes.cursor();
    await put("projects/dash/reviews/DASH-1/round-1.json", REVIEW);
    await waitFor(() => s.reviews("dash").length === 1, "the review");
    expect(s.changes.since(start).changes).toMatchObject([
      { kind: "ticket", project: "dash", key: "DASH-1" },
    ]);
    await put("projects/dash/reviews/DASH-1/round-2.json", "{");
    await waitFor(
      () => s.problemsWith("projects/dash/reviews/DASH-1/round-2.json").length > 0,
      "the review problem",
    );
    expect(s.reviews("dash")).toHaveLength(1);

    start = s.changes.cursor();
    await put("projects/dash/drafts/d1.json", DRAFT);
    await waitFor(() => s.drafts("dash").length === 1, "the draft");
    expect(s.changes.since(start).changes).toMatchObject([
      { kind: "draft", project: "dash", id: "d1" },
      { kind: "project", project: "dash" },
    ]);
    await rm(join(dir, "projects/dash/drafts/d1.json"));
    await waitFor(() => s.drafts("dash").length === 0, "the draft's removal");
  });

  test("entry times: a hand-made state change clears it; a project reload keeps it", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    await put(ticketPath("DASH-2"), ticketText("DASH-2"));
    const s = await open();
    for (const key of ["DASH-1", "DASH-2"]) {
      await s.writeTicket(
        "dash",
        { ...ticket(s, key), status: "todo", updated: "2026-11-30T00:00:00Z" },
        "human",
      );
    }
    expect(s.enteredAt("dash", "DASH-1")).toBe("2026-11-30T00:00:00Z");

    // Moved by hand: its entry time isn't known until it is committed.
    await put(ticketPath("DASH-1"), ticketText("DASH-1").replace("backlog", "refined"));
    await waitFor(() => ticket(s, "DASH-1").status === "refined", "the reload");
    expect(s.enteredAt("dash", "DASH-1")).toBeUndefined();

    // Not yet committed, DASH-2's entry time survives a project reload.
    await put("projects/dash/project.toml", PROJECT.replace("Dashboard", "Renamed"));
    await waitFor(() => s.project("dash")?.name === "Renamed", "the project reload");
    expect(s.enteredAt("dash", "DASH-2")).toBe("2026-11-30T00:00:00Z");
  });

  test("a project added by hand is loaded", async () => {
    const s = await open();
    await put("projects/ops/project.toml", PROJECT.replace("DASH", "OPS"));
    await waitFor(() => s.project("ops") !== undefined, "the new project");
  });

  test("edits made while the engine was stopped are committed as manual", async () => {
    await open();
    await store?.close();
    store = undefined;
    await put(ticketPath("DASH-2"), ticketText("DASH-2"));
    const s = await open();
    expect(s.ticket("dash", "DASH-2")).toBeDefined();
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-2\n\nDASH-2: manual");
  });

  test("without the watcher, a hand edit is still committed as manual and reloaded", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open({ watch: false });
    await s.commit();
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Unwatched"));
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: manual");
    expect(ticket(s, "DASH-1").title).toBe("Unwatched");
  });
});

/** Reads a ticket's title from its file on disk. */
async function titleOnDisk(key: string): Promise<string> {
  const parsed = parseTicket(await readFile(join(dir, ticketPath(key)), "utf8"));
  if (!parsed.ok) throw new Error(`${key} is invalid on disk`);
  return parsed.value.title;
}

describe("one queue for every mutation", () => {
  test("writes queued around a project reload are never rolled back", async () => {
    for (let n = 1; n <= 30; n++) await put(ticketPath(`DASH-${n}`), ticketText(`DASH-${n}`));
    const s = await open({ watch: false });
    await s.commit();
    const base = ticket(s, "DASH-1");
    const write = (i: number) => s.writeTicket("dash", { ...base, title: `W${i}` }, "agent:r-1");

    await put("projects/dash/project.toml", PROJECT.replace("Dashboard", "Renamed"));
    // Writes before, and many during, a slow reload (30 tickets and git history).
    const before = [1, 2, 3].map(write);
    const reload = s.processEdits([join(dir, "projects/dash/project.toml")]);
    const during = Array.from({ length: 17 }, (_, i) => write(i + 4));
    await Promise.all([...before, reload, ...during]);

    expect(s.project("dash")?.name).toBe("Renamed");
    expect(ticket(s, "DASH-1").title).toBe("W20");
    expect(await titleOnDisk("DASH-1")).toBe("W20");
    await s.commit();
    expect((await messages())[0]).toBe(
      "Update DASH-1\n\nDASH-1: agent:r-1\nprojects/dash/project.toml: manual",
    );
  });

  test("a ticket reload and an engine write never undo each other", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open({ watch: false });
    await s.commit();
    const base = ticket(s, "DASH-1");
    const path = join(dir, ticketPath("DASH-1"));
    // Hand edits, their reloads and engine writes, interleaved.
    const pending: Promise<void>[] = [];
    for (let i = 1; i <= 15; i++) {
      await put(ticketPath("DASH-1"), ticketText("DASH-1", `Hand ${i}`));
      pending.push(s.processEdits([path]));
      pending.push(s.writeTicket("dash", { ...base, title: `Engine ${i}` }, "human"));
      pending.push(s.processEdits([path]));
    }
    await Promise.all(pending);

    expect(ticket(s, "DASH-1").title).toBe("Engine 15");
    expect(await titleOnDisk("DASH-1")).toBe("Engine 15");
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: manual, human");
  });

  test("a write handles the file's pending hand edit first, and refuses an invalid one", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    await put(ticketPath("DASH-2"), ticketText("DASH-2"));
    // A long debounce: the watcher hasn't handled the edits when the writes come.
    const s = await open({ watchDebounce: 60_000 });
    await s.commit();
    const start = s.changes.cursor();

    const broken = "not a ticket";
    await put(ticketPath("DASH-1"), broken);
    await expect(
      s.writeTicket("dash", { ...ticket(s, "DASH-1"), title: "Engine" }, "human"),
    ).rejects.toBeInstanceOf(InvalidFileError);
    expect(await readFile(join(dir, ticketPath("DASH-1")), "utf8")).toBe(broken);
    expect(s.problemsWith(ticketPath("DASH-1")).length).toBeGreaterThan(0);

    const stale = ticket(s, "DASH-2");
    await put(ticketPath("DASH-2"), ticketText("DASH-2", "By hand"));
    await s.writeTicket("dash", { ...stale, title: "Engine" }, "human");
    expect(await titleOnDisk("DASH-2")).toBe("Engine");
    expect(s.changes.since(start).changes).toMatchObject([
      { kind: "ticket", key: "DASH-1" },
      { kind: "ticket", key: "DASH-2" },
      { kind: "ticket", key: "DASH-2" },
    ]);
    await s.commit();
    expect((await messages())[0]).toBe(
      "Update DASH-1, DASH-2\n\nDASH-1: manual\nDASH-2: manual, human",
    );
  });

  test("a counter raised by a hand-made ticket counts as that ticket's change", async () => {
    const s = await open();
    await s.commit();
    await put(ticketPath("DASH-9"), ticketText("DASH-9"));
    await waitFor(() => s.ticket("dash", "DASH-9") !== undefined, "the new ticket");
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-9\n\nDASH-9: manual");
    expect(await readFile(join(dir, "projects/dash/key-counter"), "utf8")).toBe("9\n");
    expect(await git(dir, ["status", "--porcelain"])).toBe("");
  });

  test("a failure while handling hand edits is reported until handling succeeds", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Unreadable"));
    await chmod(join(dir, ticketPath("DASH-1")), 0o000);
    try {
      await waitFor(
        () => s.problems().some((p) => p.message.startsWith("reloading hand edits failed")),
        "the reported failure",
      );
      expect(s.problems().find((p) => p.path === "projects")?.message).toContain("EACCES");
    } finally {
      await chmod(join(dir, ticketPath("DASH-1")), 0o644);
    }
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Readable"));
    await waitFor(() => ticket(s, "DASH-1").title === "Readable", "the reload");
    expect(s.problems()).toEqual([]);
  });

  test("a write to a ticket deleted by hand is refused, pending or handled", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    await put(ticketPath("DASH-2"), ticketText("DASH-2"));
    const s = await open();
    await s.commit();
    const one = ticket(s, "DASH-1");
    const two = ticket(s, "DASH-2");

    // Handled: the watcher has unloaded it.
    await rm(join(dir, ticketPath("DASH-1")));
    await waitFor(() => s.ticket("dash", "DASH-1") === undefined, "the deletion");
    await expect(
      s.writeTicket("dash", { ...one, title: "Engine" }, "human"),
    ).rejects.toBeInstanceOf(DeletedTicketError);
    expect(await Bun.file(join(dir, ticketPath("DASH-1"))).exists()).toBe(false);

    // Pending: the write comes before the watcher has seen the deletion.
    const slow = await open({ watchDebounce: 60_000 });
    await rm(join(dir, ticketPath("DASH-2")));
    await expect(
      slow.writeTicket("dash", { ...two, title: "Engine" }, "human"),
    ).rejects.toBeInstanceOf(DeletedTicketError);
    expect(await Bun.file(join(dir, ticketPath("DASH-2"))).exists()).toBe(false);

    // Made again by hand, it can be written again; a new ticket can always be.
    await put(ticketPath("DASH-2"), ticketText("DASH-2"));
    await slow.writeTicket("dash", { ...two, title: "Engine" }, "human");
    expect(await titleOnDisk("DASH-2")).toBe("Engine");
    const key = await slow.nextKey("dash", "human");
    await slow.writeTicket("dash", { ...fixture(key), key }, "human");
    expect(slow.ticket("dash", key)).toBeDefined();
    await slow.commit();
    expect((await messages())[1]).toBe("Update DASH-1\n\nDASH-1: manual");
    expect((await messages())[0]).toBe(
      `Update DASH-2, ${key}\n\nDASH-2: manual, human\n${key}: human`,
    );
  });

  test("a watcher failure is reported until the watcher is started again", async () => {
    const s = await open({ watchRetry: 400 });
    await s.commit();
    const internal = s as unknown as { watcher: { watcher: EventEmitter } | undefined };
    internal.watcher?.watcher.emit("error", new Error("ENOSPC: too many watches"));
    const failed = (p: { message: string }) =>
      p.message.startsWith("watching for hand edits failed");
    expect(s.problems().filter(failed)).toMatchObject([
      { path: "projects", message: expect.stringContaining("ENOSPC") },
    ]);
    // Handling edits successfully doesn't hide that nothing is watching.
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    await s.processEdits([join(dir, ticketPath("DASH-1"))]);
    expect(s.problems().some(failed)).toBe(true);
    await put(ticketPath("DASH-3"), ticketText("DASH-3"));

    await waitFor(() => !s.problems().some(failed), "the restarted watcher");
    // What changed while nothing watched is found by git and reloaded.
    await s.commit();
    await waitFor(() => s.ticket("dash", "DASH-3") !== undefined, "the missed edit");
    // And the new watcher works.
    await put(ticketPath("DASH-4"), ticketText("DASH-4"));
    await waitFor(() => s.ticket("dash", "DASH-4") !== undefined, "the watched edit");
    expect(s.problems()).toEqual([]);
  });

  test("a folder that appears inside a project has its files read at once", async () => {
    // Without the watcher, the folder's event is all there is to go on.
    const s = await open({ watch: false });
    await s.commit();
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    await put("projects/dash/schedules/weekly.md", SCHEDULE);
    await put("projects/dash/schedules/.weekly.md.swp", "swap");
    await s.processEdits([
      join(dir, "projects/dash/tickets"),
      join(dir, "projects/dash/schedules"),
    ]);
    expect(s.ticket("dash", "DASH-1")?.title).toBe("Do DASH-1");
    expect(s.schedules("dash").map((x) => x.id)).toEqual(["weekly"]);
    expect(s.problems()).toEqual([]);

    // With the watcher, a folder made and filled at once.
    const watched = await open();
    await mkdir(join(dir, "projects/dash/reviews/DASH-1"), { recursive: true });
    await writeFile(join(dir, "projects/dash/reviews/DASH-1/round-1.json"), REVIEW);
    await waitFor(() => watched.reviews("dash").length === 1, "the new review");
  });

  test("editor swap and backup files are neither reloaded nor committed", async () => {
    const s = await open();
    await s.commit();
    await put("projects/dash/tickets/.DASH-1.md.swp", "swap");
    await put("projects/dash/tickets/DASH-1.md~", "backup");
    await put("projects/dash/tickets/#DASH-1.md#", "autosave");
    await settle();
    expect(s.problems()).toEqual([]);
    expect(await s.commit()).toBeUndefined();
    expect(await git(dir, ["status", "--porcelain"])).toBe("");
  });
});
