/** The scheduler's rules (§10), each with a fake clock. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Schedule, ScheduleRunsFile, Ticket } from "@herdr-board/core";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { Scheduler } from "./scheduler.ts";

let dir: string;
let store: Store | undefined;
let clock: Date;

const WEEKLY = `---
id: weekly-deps
cron: "0 6 * * 1"
timezone: Europe/Berlin
spawn_into: refined
template:
  type: task
  title: "Update dependencies ({{date}})"
  labels: [area:deps]
  risk: low
---
## Description
Update the dependencies of {{date}}.

## Acceptance criteria
- [ ] Lockfile updated, tests pass
`;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/ops/schedules"), { recursive: true });
  await writeFile(
    join(dir, "projects/ops/project.toml"),
    'name = "Ops"\nkey_prefix = "OPS"\nrepo = "git@example.com:example/ops.git"\n',
  );
  await writeSchedule("weekly-deps", WEEKLY);
  // Sunday evening, Berlin; the first run is Monday 06:00 Berlin (05:00 UTC).
  clock = new Date("2026-12-06T20:00:00Z");
});

afterEach(async () => {
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

async function writeSchedule(id: string, text: string): Promise<void> {
  await writeFile(join(dir, `projects/ops/schedules/${id}.md`), text);
}

async function open(): Promise<Store> {
  store = await Store.open({ dataDir: dir, commitInterval: 3_600_000, watch: false });
  return store;
}

function scheduler(s: Store, timeZone = "UTC"): Scheduler {
  return new Scheduler({ store: s, now: () => clock, timeZone });
}

function at(iso: string): Date {
  clock = new Date(iso);
  return clock;
}

function scheduled(s: Store, id = "weekly-deps"): Ticket[] {
  return s
    .tickets("ops")
    .filter((t) => t.schedule === id)
    .sort((a, b) => a.created.localeCompare(b.created));
}

function scheduleOf(s: Store, id = "weekly-deps"): Schedule {
  const found = s.schedules("ops").find((x) => x.id === id);
  if (!found) throw new Error(`no schedule ${id}`);
  return found;
}

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error("empty");
  return item;
}

async function close(s: Store, ticket: Ticket, status = "done"): Promise<void> {
  await s.updateTicket("ops", ticket.key, (t) => ({ ...t, status }), "human");
}

async function runsFile(): Promise<ScheduleRunsFile> {
  return JSON.parse(await readFile(join(dir, "runtime/schedules.json"), "utf8"));
}

describe("recurring runs", () => {
  test("a ticket is created at each cron time, in the schedule's time zone", async () => {
    const s = await open();
    const sched = scheduler(s);
    expect(await sched.tick()).toEqual([]);

    at("2026-12-07T04:59:59Z"); // 05:59:59 in Berlin
    expect(await sched.tick()).toEqual([]);
    expect(scheduled(s)).toEqual([]);

    at("2026-12-07T05:00:00Z"); // 06:00 in Berlin
    const [outcome] = await sched.tick();
    expect(outcome).toMatchObject({ kind: "created", schedule: "weekly-deps", ticket: "OPS-1" });
    const [ticket] = scheduled(s);
    expect(ticket).toMatchObject({
      key: "OPS-1",
      type: "task",
      status: "refined",
      schedule: "weekly-deps",
      title: "Update dependencies (2026-12-07)",
      labels: ["area:deps"],
      risk: "low",
      created: "2026-12-07T05:00:00.000Z",
      updated: "2026-12-07T05:00:00.000Z",
    });
    expect(ticket?.body).toContain("Update the dependencies of 2026-12-07.");
    expect(ticket?.body).toContain("- [ ] Lockfile updated, tests pass");

    // The same cron time doesn't run twice.
    at("2026-12-07T05:00:20Z");
    expect(await sched.tick()).toEqual([]);
    expect(scheduled(s)).toHaveLength(1);
  });

  test("{{date}} is the run's date in the schedule's time zone", async () => {
    // 00:30 in Tokyo is still the previous day in UTC.
    await writeSchedule(
      "tokyo",
      `---
id: tokyo
cron: "30 0 * * *"
timezone: Asia/Tokyo
spawn_into: todo
template:
  type: task
  title: "Report {{date}}"
---
`,
    );
    const s = await open();
    const sched = scheduler(s);
    at("2026-12-07T15:00:00Z");
    await sched.tick();
    at("2026-12-07T15:30:00Z"); // 2026-12-08 00:30 in Tokyo
    await sched.tick();
    expect(scheduled(s, "tokyo").map((t) => [t.title, t.status])).toEqual([
      ["Report 2026-12-08", "todo"],
    ]);
  });

  test("a schedule without a time zone uses the host's", async () => {
    await writeSchedule(
      "local",
      `---
id: local
cron: "0 9 * * *"
spawn_into: todo
template:
  type: task
  title: "Local {{date}}"
---
`,
    );
    const s = await open();
    const sched = scheduler(s, "America/New_York");
    at("2026-12-07T13:59:00Z");
    await sched.tick();
    expect(scheduled(s, "local")).toEqual([]);
    at("2026-12-07T14:00:00Z"); // 09:00 in New York
    await sched.tick();
    expect(scheduled(s, "local").map((t) => t.title)).toEqual(["Local 2026-12-07"]);
    expect(sched.nextRunOf(scheduleOf(s, "local"), clock)).toEqual(
      new Date("2026-12-08T14:00:00Z"),
    );
  });

  test("the next run is the next cron time, for the pulse", async () => {
    const s = await open();
    const sched = scheduler(s);
    const weekly = scheduleOf(s);
    expect(sched.nextRunOf(weekly, clock)).toEqual(new Date("2026-12-07T05:00:00Z"));
    expect(sched.nextRunOf(weekly, new Date("2026-12-07T05:00:00Z"))).toEqual(
      new Date("2026-12-14T05:00:00Z"),
    );
  });
});

describe("skip_if_open", () => {
  test("a run is skipped while the previous ticket is open, with a schedule_skipped item", async () => {
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    await sched.tick();
    const [first] = scheduled(s);

    at("2026-12-14T05:00:00Z");
    const kinds: string[] = [];
    const unsubscribe = s.changes.subscribe((change) => kinds.push(change.kind));
    const [outcome] = await sched.tick();
    unsubscribe();
    expect(outcome).toMatchObject({ kind: "skipped", open: first?.key });
    // The notice reaches the feed as an inbox change only (D55).
    expect(kinds).toEqual(["inbox"]);
    expect(scheduled(s)).toHaveLength(1);
    expect(s.inbox().notices).toEqual([
      {
        kind: "schedule_skipped",
        project: "ops",
        ticket: "OPS-1",
        schedule: "weekly-deps",
        since: "2026-12-14T05:00:00.000Z",
      },
    ]);
    const items = inboxItems(s, clock).filter((i) => i.kind === "schedule_skipped");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ project: "ops", ticket: "OPS-1" });

    // Once the ticket is done, the next run creates a new one and the item goes.
    if (!first) throw new Error("no first ticket");
    await close(s, first);
    expect(inboxItems(s, clock).filter((i) => i.kind === "schedule_skipped")).toEqual([]);
    at("2026-12-21T05:00:00Z");
    expect((await sched.tick())[0]).toMatchObject({ kind: "created", ticket: "OPS-2" });
    expect(scheduled(s).map((t) => t.title)).toEqual([
      "Update dependencies (2026-12-07)",
      "Update dependencies (2026-12-21)",
    ]);
  });

  test("a cancelled ticket doesn't hold the next run back", async () => {
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    await sched.tick();
    await close(s, first(scheduled(s)), "cancelled");
    at("2026-12-14T05:00:00Z");
    expect((await sched.tick())[0]).toMatchObject({ kind: "created" });
  });

  test("with skip_if_open: false, runs go on while a ticket is open", async () => {
    await writeSchedule(
      "weekly-deps",
      WEEKLY.replace("spawn_into:", "skip_if_open: false\nspawn_into:"),
    );
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    await sched.tick();
    at("2026-12-14T05:00:00Z");
    await sched.tick();
    expect(scheduled(s).map((t) => t.key)).toEqual(["OPS-1", "OPS-2"]);
    expect(s.inbox().notices).toEqual([]);
  });
});

describe("missed runs", () => {
  test("after downtime, at most one ticket is created for the missed runs", async () => {
    let s = await open();
    await scheduler(s).tick();
    await s.close();

    // Three Mondays pass while the engine is stopped.
    at("2026-12-23T10:00:00Z");
    s = await open();
    const sched = scheduler(s);
    const outcomes = await sched.tick();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ kind: "created", at: "2026-12-21T05:00:00.000Z" });
    // The ticket is the latest missed run's.
    expect(scheduled(s).map((t) => t.title)).toEqual(["Update dependencies (2026-12-21)"]);
    expect(await sched.tick()).toEqual([]);
    expect((await runsFile()).ops?.["weekly-deps"]?.last_run).toBe("2026-12-21T05:00:00.000Z");
  });

  test("a restart without a missed cron time makes no run", async () => {
    let s = await open();
    await scheduler(s).tick();
    await s.close();
    at("2026-12-07T04:00:00Z");
    s = await open();
    expect(await scheduler(s).tick()).toEqual([]);
    expect(scheduled(s)).toEqual([]);
  });

  test("the catch-up run is skipped too while the previous ticket is open", async () => {
    let s = await open();
    let sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    await sched.tick();
    await s.close();

    at("2026-12-30T00:00:00Z");
    s = await open();
    sched = scheduler(s);
    const outcomes = await sched.tick();
    expect(outcomes).toEqual([
      {
        kind: "skipped",
        project: "ops",
        schedule: "weekly-deps",
        open: "OPS-1",
        at: "2026-12-28T05:00:00.000Z",
      },
    ]);
    expect(s.inbox().notices).toHaveLength(1);
  });

  test("a schedule the scheduler hasn't seen starts from now, not from the past", async () => {
    const s = await open();
    at("2027-01-20T12:00:00Z");
    expect(await scheduler(s).tick()).toEqual([]);
    const file = await stat(join(dir, "projects/ops/schedules/weekly-deps.md"));
    expect((await runsFile()).ops?.["weekly-deps"]).toEqual({
      cron: "0 6 * * 1",
      timezone: "Europe/Berlin",
      enabled: true,
      last_run: "2027-01-20T12:00:00.000Z",
      modified: new Date(file.mtimeMs).toISOString(),
    });
  });

  test("a schedule deleted and made again while the engine is stopped starts from now", async () => {
    let s = await open();
    await scheduler(s).tick();
    await s.close();

    // The same id, cron and time zone: only the file is new.
    const path = join(dir, "projects/ops/schedules/weekly-deps.md");
    await rm(path);
    await writeSchedule("weekly-deps", WEEKLY);
    const made = new Date("2026-12-20T09:00:00Z");
    await utimes(path, made, made);

    at("2026-12-23T10:00:00Z");
    s = await open();
    const sched = scheduler(s);
    expect(await sched.tick()).toEqual([]);
    expect(scheduled(s)).toEqual([]);
    expect((await runsFile()).ops?.["weekly-deps"]).toMatchObject({
      last_run: "2026-12-23T10:00:00.000Z",
      modified: made.toISOString(),
    });
    at("2026-12-28T05:00:00Z");
    expect((await sched.tick())[0]).toMatchObject({ kind: "created" });
  });

  test("an edit the running engine saw keeps the missed runs of the next downtime", async () => {
    let s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-06T21:00:00Z");
    await s.updateSchedule(
      "ops",
      "weekly-deps",
      (x) => ({ ...x, template: { ...x.template, title: "Deps ({{date}})" } }),
      "human",
    );
    expect(await sched.tick()).toEqual([]);
    const modified = new Date(
      (await stat(join(dir, "projects/ops/schedules/weekly-deps.md"))).mtimeMs,
    ).toISOString();
    // The title isn't the cron: the schedule keeps its runs, with the new time.
    expect((await runsFile()).ops?.["weekly-deps"]).toMatchObject({
      last_run: "2026-12-06T20:00:00.000Z",
      modified,
    });
    await s.close();

    at("2026-12-09T10:00:00Z");
    s = await open();
    const outcomes = await scheduler(s).tick();
    expect(outcomes).toEqual([expect.objectContaining({ kind: "created" })]);
    expect(scheduled(s).map((t) => t.title)).toEqual(["Deps (2026-12-07)"]);
  });

  test("a record without the file's time, from an older engine, keeps its missed runs", async () => {
    await mkdir(join(dir, "runtime"), { recursive: true });
    const old: ScheduleRunsFile = {
      ops: {
        "weekly-deps": {
          cron: "0 6 * * 1",
          timezone: "Europe/Berlin",
          enabled: true,
          last_run: "2026-12-06T20:00:00.000Z",
        },
      },
    };
    await writeFile(join(dir, "runtime/schedules.json"), JSON.stringify(old));
    at("2026-12-09T10:00:00Z");
    const s = await open();
    expect(await scheduler(s).tick()).toEqual([
      expect.objectContaining({ kind: "created", at: "2026-12-07T05:00:00.000Z" }),
    ]);
    expect((await runsFile()).ops?.["weekly-deps"]?.modified).toBeString();
  });

  test("an edited cron starts from the edit: the old times aren't missed runs", async () => {
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-09T12:00:00Z");
    await s.updateSchedule("ops", "weekly-deps", (x) => ({ ...x, cron: "0 6 * * *" }), "human");
    expect(await sched.tick()).toEqual([]);
    at("2026-12-10T05:00:00Z");
    expect((await sched.tick())[0]).toMatchObject({
      kind: "created",
      at: "2026-12-10T05:00:00.000Z",
    });
  });
});

describe("enabled", () => {
  test("a disabled schedule makes no runs, and switching it on doesn't catch up", async () => {
    await writeSchedule(
      "weekly-deps",
      WEEKLY.replace("spawn_into:", "enabled: false\nspawn_into:"),
    );
    let s = await open();
    let sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    expect(await sched.tick()).toEqual([]);
    expect(sched.nextRunOf).toBeDefined();
    await s.close();

    // Switched on while the engine is stopped, after more cron times passed.
    await writeSchedule("weekly-deps", WEEKLY);
    at("2026-12-16T00:00:00Z");
    s = await open();
    sched = scheduler(s);
    expect(await sched.tick()).toEqual([]);
    at("2026-12-21T05:00:00Z");
    expect((await sched.tick())[0]).toMatchObject({ kind: "created" });
    expect(scheduled(s)).toHaveLength(1);
  });
});

describe("paused (§7.1)", () => {
  test.each(["ops", undefined])(
    "nothing is created while %p is paused, nor made up for once it is resumed",
    async (project) => {
      let s = await open();
      await scheduler(s).tick();
      await s.pauses.pause(project, clock, false);
      at("2026-12-07T05:00:00Z");
      expect(await scheduler(s).tick()).toEqual([]);

      // The same after a restart, which sees more cron times missed.
      await s.close();
      at("2026-12-16T00:00:00Z");
      s = await open();
      expect(await scheduler(s).tick()).toEqual([]);
      await s.pauses.resume(project);
      expect(await scheduler(s).tick()).toEqual([]);
      expect(scheduled(s)).toEqual([]);

      at("2026-12-21T05:00:00Z");
      expect((await scheduler(s).tick())[0]).toMatchObject({ kind: "created" });
    },
  );
});

describe("problems", () => {
  test("spawn_into that isn't a state: the run fails once and is reported", async () => {
    await writeSchedule(
      "weekly-deps",
      WEEKLY.replace("spawn_into: refined", "spawn_into: nowhere"),
    );
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    const [outcome] = await sched.tick();
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(s.tickets("ops")).toEqual([]);
    expect(sched.problems()).toEqual([
      {
        path: "projects/ops/schedules/weekly-deps.md",
        message: expect.stringContaining("spawn_into nowhere isn't a state"),
      },
    ]);
    // Not tried again until the next cron time.
    at("2026-12-07T06:00:00Z");
    expect(await sched.tick()).toEqual([]);
  });

  test("a failed run's problem stays until the schedule changes, in any field", async () => {
    await writeSchedule(
      "weekly-deps",
      WEEKLY.replace("spawn_into: refined", "spawn_into: nowhere"),
    );
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    expect((await sched.tick())[0]).toMatchObject({ kind: "failed" });

    // Unchanged: still a problem at later checks.
    at("2026-12-08T05:00:00Z");
    expect(await sched.tick()).toEqual([]);
    expect(sched.problems()).toHaveLength(1);

    // Fixing spawn_into clears it at once, without a run.
    await s.updateSchedule("ops", "weekly-deps", (x) => ({ ...x, spawn_into: "refined" }), "human");
    expect(await sched.tick()).toEqual([]);
    expect(sched.problems()).toEqual([]);
    expect(s.tickets("ops")).toEqual([]);
    // The cron was kept, so the next run is at the next cron time.
    at("2026-12-14T05:00:00Z");
    expect((await sched.tick())[0]).toMatchObject({ kind: "created" });
  });

  test("a template fix clears the problem of a run whose template was invalid", async () => {
    // Valid as a template, but filled in on 2026-12-07 its labels repeat.
    await writeSchedule(
      "weekly-deps",
      WEEKLY.replace("labels: [area:deps]", 'labels: ["since:{{date}}", "since:2026-12-07"]'),
    );
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    expect((await sched.tick())[0]).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("invalid ticket"),
    });
    expect(sched.problems()).toHaveLength(1);

    await s.updateSchedule(
      "ops",
      "weekly-deps",
      (x) => ({ ...x, template: { ...x.template, labels: ["area:deps"] } }),
      "human",
    );
    expect(await sched.tick()).toEqual([]);
    expect(sched.problems()).toEqual([]);
  });

  test("a cron croner can't use is reported and never runs", async () => {
    await writeSchedule("weekly-deps", WEEKLY.replace('"0 6 * * 1"', '"0 6 * * 9"'));
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-14T05:00:00Z");
    expect(await sched.tick()).toEqual([]);
    expect(sched.problems()).toEqual([
      {
        path: "projects/ops/schedules/weekly-deps.md",
        field: "cron",
        message: expect.stringContaining("invalid cron expression"),
      },
    ]);
    expect(sched.nextRunOf(scheduleOf(s), clock)).toBeNull();

    // Fixed: the problem goes, and the schedule starts from the fix.
    await s.updateSchedule("ops", "weekly-deps", (x) => ({ ...x, cron: "0 6 * * 1" }), "human");
    expect(await sched.tick()).toEqual([]);
    expect(sched.problems()).toEqual([]);
  });

  test("an invalid runtime/schedules.json is reported and never written over", async () => {
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(join(dir, "runtime/schedules.json"), "{ not json");
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    at("2026-12-07T05:00:00Z");
    // Kept in memory meanwhile, so runs go on.
    expect((await sched.tick())[0]).toMatchObject({ kind: "created" });
    expect(await readFile(join(dir, "runtime/schedules.json"), "utf8")).toBe("{ not json");
    expect(sched.problems()).toEqual([
      { path: "runtime/schedules.json", message: expect.stringContaining("not valid JSON") },
    ]);
  });

  test("a deleted schedule's record goes", async () => {
    const s = await open();
    const sched = scheduler(s);
    await sched.tick();
    expect(Object.keys((await runsFile()).ops ?? {})).toEqual(["weekly-deps"]);
    await s.deleteSchedule("ops", "weekly-deps", "human");
    await sched.tick();
    expect(await runsFile()).toEqual({});
  });
});

describe("start and stop", () => {
  test("start checks at once, and a schedule change wakes it", async () => {
    const s = await open();
    const sched = new Scheduler({ store: s, now: () => clock, timeZone: "UTC", maxWait: 60_000 });
    sched.start();
    await sched.tick();
    expect(Object.keys((await runsFile()).ops ?? {})).toEqual(["weekly-deps"]);
    await s.createSchedule(
      "ops",
      {
        id: "daily",
        cron: "0 7 * * *",
        spawn_into: "todo",
        template: { type: "task", title: "Daily" },
        body: "",
      },
      "human",
    );
    await sched.tick();
    expect(Object.keys((await runsFile()).ops ?? {}).sort()).toEqual(["daily", "weekly-deps"]);
    await sched.stop();
  });
});
