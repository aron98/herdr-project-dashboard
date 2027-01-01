/** The schedule endpoints (§13.3) against `test/fixtures/read-api`, with a fake clock. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Health, Pulse, ScheduleView } from "@herdr-board/core";
import { Scheduler } from "../schedule/scheduler.ts";
import { git } from "../store/git.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import type { ErrorBody } from "./errors.ts";
import { type EngineServer, startServer } from "./server.ts";

const FIXTURE = join(import.meta.dir, "../../../test/fixtures/read-api");
const TOKEN = "test-token-0123456789";

let dir: string;
let store: Store | undefined;
let server: EngineServer | undefined;
let scheduler: Scheduler | undefined;
let clock: Date;

beforeEach(async () => {
  dir = await tempDir();
  clock = new Date("2026-12-01T12:00:00Z");
  await cp(FIXTURE, dir, { recursive: true });
});
afterEach(async () => {
  await scheduler?.stop();
  scheduler = undefined;
  await server?.stop();
  server = undefined;
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

async function start(global?: GlobalConfig): Promise<Store> {
  store = await Store.open({
    dataDir: dir,
    commitInterval: 3_600_000,
    watch: false,
    ...(global ? { global } : {}),
  });
  await store.commit();
  scheduler = new Scheduler({ store, now: () => clock, timeZone: "UTC" });
  server = startServer({
    store,
    scheduler,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    now: () => clock,
  });
  return store;
}

async function call<T>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
  if (!server) throw new Error("start the server first");
  const response = await fetch(new URL(path, server.url), {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await response.json()) as T;
  if (response.status !== status) {
    throw new Error(
      `${method} ${path}: ${response.status}, expected ${status}: ${JSON.stringify(json)}`,
    );
  }
  return json;
}

const DAILY = {
  id: "daily-report",
  cron: "0 7 * * *",
  timezone: "Europe/Berlin",
  spawn_into: "todo",
  template: { type: "task", title: "Report {{date}}", labels: ["area:ops"] },
  body: "## Description\nWrite the report.\n",
};

async function lastCommit(): Promise<string> {
  await store?.commit();
  return (await git(dir, ["log", "-1", "--format=%an%n%B"])).trim();
}

describe("schedule endpoints", () => {
  test("GET lists the project's schedules with their next run", async () => {
    await start();
    const { schedules } = await call<{ schedules: ScheduleView[] }>(
      "GET",
      "/v1/projects/dash/schedules",
    );
    expect(schedules).toEqual([
      expect.objectContaining({
        id: "weekly-deps",
        cron: "0 6 * * 1",
        timezone: "Europe/Berlin",
        spawn_into: "refined",
        enabled: true,
        template: { type: "task", title: "Update dependencies ({{date}})" },
        next_run: "2026-12-07T05:00:00.000Z",
      }),
    ]);
    const one = await call<{ schedule: ScheduleView }>(
      "GET",
      "/v1/projects/dash/schedules/weekly-deps",
    );
    expect(one.schedule.id).toBe("weekly-deps");
    await call("GET", "/v1/projects/dash/schedules/nope", undefined, 404);
    await call("GET", "/v1/projects/nope/schedules", undefined, 404);
  });

  test("POST creates a schedule file, committed as human", async () => {
    await start();
    const { schedule } = await call<{ schedule: ScheduleView }>(
      "POST",
      "/v1/projects/dash/schedules",
      DAILY,
      201,
    );
    expect(schedule as unknown).toEqual({
      ...DAILY,
      next_run: "2026-12-02T06:00:00.000Z",
      version: expect.any(String),
    });
    const text = await readFile(join(dir, "projects/dash/schedules/daily-report.md"), "utf8");
    expect(text).toContain("id: daily-report");
    expect(text).toContain("Write the report.");
    expect(await lastCommit()).toContain("human");
    // The scheduler saw it at once: its first run is its next cron time.
    expect(scheduler?.records().dash?.["daily-report"]?.last_run).toBe(clock.toISOString());
  });

  test("POST refuses invalid schedules and existing ids", async () => {
    await start();
    const bad = async (body: unknown, field: string) => {
      const error = await call<ErrorBody>("POST", "/v1/projects/dash/schedules", body, 400);
      expect(error.error.code).toBe("invalid_schedule");
      const problems = (error.error.details?.problems ?? []) as { field?: string }[];
      expect(problems.map((p) => p.field)).toContain(field);
    };
    await bad({ ...DAILY, cron: "0 7 * * 9" }, "cron");
    await bad({ ...DAILY, cron: "every day" }, "cron");
    await bad({ ...DAILY, spawn_into: "nowhere" }, "spawn_into");
    await bad({ ...DAILY, timezone: "Mars/Olympus" }, "timezone");
    await bad({ ...DAILY, template: { title: "no type" } }, "template.type");
    await bad({ ...DAILY, template: { ...DAILY.template, status: "done" } }, "template.status");
    await bad({ ...DAILY, id: "../escape" }, "id");
    const taken = await call<ErrorBody>(
      "POST",
      "/v1/projects/dash/schedules",
      { ...DAILY, id: "weekly-deps" },
      409,
    );
    expect(taken.error.code).toBe("schedule_exists");
  });

  test("PATCH changes a schedule with a merge patch", async () => {
    await start();
    const { schedule } = await call<{ schedule: ScheduleView }>(
      "PATCH",
      "/v1/projects/dash/schedules/weekly-deps",
      { enabled: false, skip_if_open: false, template: { risk: "low" } },
    );
    expect(schedule).toMatchObject({
      enabled: false,
      skip_if_open: false,
      template: { type: "task", title: "Update dependencies ({{date}})", risk: "low" },
      next_run: null,
    });
    const text = await readFile(join(dir, "projects/dash/schedules/weekly-deps.md"), "utf8");
    expect(text).toContain("enabled: false");
    expect(text).toContain("Update all direct dependencies.");

    const renamed = await call<ErrorBody>(
      "PATCH",
      "/v1/projects/dash/schedules/weekly-deps",
      { id: "other" },
      400,
    );
    expect(renamed.error.code).toBe("invalid_schedule");
    await call("PATCH", "/v1/projects/dash/schedules/weekly-deps", { cron: "0 6 * * 9" }, 400);
    await call("PATCH", "/v1/projects/dash/schedules/nope", { enabled: true }, 404);
  });

  test("a template asks only for sets config.toml defines, never default or readonly", async () => {
    await start({ permissions: { registries: { network: ["registry.npmjs.org"] } } });
    const asking = (permissions: string[]) => ({
      ...DAILY,
      template: { ...DAILY.template, permissions },
    });
    const unknown = await call<ErrorBody>(
      "POST",
      "/v1/projects/dash/schedules",
      asking(["gpu"]),
      400,
    );
    expect(unknown.error).toMatchObject({
      code: "unknown_permission_set",
      details: { sets: ["gpu"], defined: ["registries"] },
    });
    for (const builtin of ["default", "readonly"]) {
      const refused = await call<ErrorBody>(
        "POST",
        "/v1/projects/dash/schedules",
        asking([builtin]),
        400,
      );
      expect(refused.error.code).toBe("unknown_permission_set");
      expect(refused.error.message).toContain(`${builtin} is built in`);
    }
    const { schedule } = await call<{ schedule: ScheduleView }>(
      "POST",
      "/v1/projects/dash/schedules",
      asking(["registries"]),
      201,
    );
    expect(schedule.template.permissions).toEqual(["registries"]);
    const patched = await call<ErrorBody>(
      "PATCH",
      "/v1/projects/dash/schedules/daily-report",
      { template: { permissions: ["registries", "gpu"] } },
      400,
    );
    expect(patched.error.code).toBe("unknown_permission_set");
  });

  test("a set a schedule already asks for stays when config.toml drops it", async () => {
    await start({ permissions: { registries: { network: ["registry.npmjs.org"] } } });
    await call(
      "POST",
      "/v1/projects/dash/schedules",
      { ...DAILY, template: { ...DAILY.template, permissions: ["registries"] } },
      201,
    );
    store?.setGlobal({});
    const { schedule } = await call<{ schedule: ScheduleView }>(
      "PATCH",
      "/v1/projects/dash/schedules/daily-report",
      { enabled: false },
    );
    expect(schedule.template.permissions).toEqual(["registries"]);
  });

  test("PATCH records the write time: a changed cron starts from the write", async () => {
    await start();
    await scheduler?.tick();
    expect(scheduler?.records().dash?.["weekly-deps"]?.last_run).toBe(clock.toISOString());
    clock = new Date("2026-12-09T12:00:00Z");
    await call("PATCH", "/v1/projects/dash/schedules/weekly-deps", { cron: "0 6 * * *" });
    // Monday 7 December passed under the old cron: not a missed run of the new one.
    expect(scheduler?.records().dash?.["weekly-deps"]).toMatchObject({
      cron: "0 6 * * *",
      last_run: clock.toISOString(),
    });
    expect(await scheduler?.tick()).toEqual([]);
  });

  test("PATCH refuses a schedule whose file is invalid on disk", async () => {
    const s = await start();
    const path = join(dir, "projects/dash/schedules/weekly-deps.md");
    await writeFile(path, "---\nid: weekly-deps\n---\n");
    const error = await call<ErrorBody>(
      "PATCH",
      "/v1/projects/dash/schedules/weekly-deps",
      { enabled: false },
      409,
    );
    expect(error.error.code).toBe("invalid_file");
    expect(s.problems().map((p) => p.path)).toContain("projects/dash/schedules/weekly-deps.md");
  });

  test("a change or deletion based on an old version is refused", async () => {
    const s = await start();
    const path = "/v1/projects/dash/schedules/weekly-deps";
    const read = async () => (await call<{ schedule: ScheduleView }>("GET", path)).schedule;
    const old = (await read()).version;
    await call("PATCH", `${path}?version=${old}`, { cron: "0 7 * * 1" });
    const { version } = await read();
    expect(version).not.toBe(old);

    for (const [method, body] of [["PATCH", { enabled: false }], ["DELETE"]] as const) {
      const refused = await call<ErrorBody>(method, `${path}?version=${old}`, body, 409);
      expect(refused.error).toMatchObject({
        code: "schedule_conflict",
        details: { schedule: "weekly-deps", version },
      });
    }
    expect(await read()).toMatchObject({ enabled: true, cron: "0 7 * * 1", version });

    // The same schedule read from its file again has the same version.
    await s.commit();
    await server?.stop();
    await scheduler?.stop();
    await s.close();
    await start();
    expect((await read()).version).toBe(version);
    await call("DELETE", `${path}?version=${version}`);
  });

  test("DELETE removes a schedule; its tickets stay", async () => {
    const s = await start();
    expect(await call("DELETE", "/v1/projects/dash/schedules/weekly-deps")).toEqual({
      id: "weekly-deps",
      deleted: true,
    });
    expect(s.schedules("dash")).toEqual([]);
    await call("DELETE", "/v1/projects/dash/schedules/weekly-deps", undefined, 404);
    expect(await lastCommit()).toContain("projects/dash/schedules/weekly-deps.md");
  });

  test("the pulse shows the scheduler's next run, and the status its problems", async () => {
    const s = await start();
    const pulse = await call<Pulse>("GET", "/v1/pulse");
    expect(pulse.rows.find((r) => r.project === "dash")?.next_run).toEqual({
      schedule: "weekly-deps",
      at: "2026-12-07T05:00:00.000Z",
    });

    await s.updateSchedule("dash", "weekly-deps", (x) => ({ ...x, spawn_into: "gone" }), "human");
    await scheduler?.tick();
    clock = new Date("2026-12-07T05:00:00Z");
    await scheduler?.tick();
    const health = await call<Health>("GET", "/v1/health");
    expect(health.status).toBe("degraded");
    expect(health.problems.invalid_files).toContainEqual({
      path: "projects/dash/schedules/weekly-deps.md",
      message: expect.stringContaining("spawn_into gone"),
    });
  });
});
