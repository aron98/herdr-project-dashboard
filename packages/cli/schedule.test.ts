/** `board schedule …` (§13.4) against the engine's API over a copy of `test/fixtures/read-api`. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type EngineServer, Scheduler, Store, startServer } from "@herdr-board/engine";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { main } from "./main.ts";

const FIXTURE = join(import.meta.dir, "../../test/fixtures/read-api");
const TOKEN = "test-token-0123456789";

let dir: string;
let store: Store | undefined;
let server: EngineServer | undefined;
let scheduler: Scheduler | undefined;
const clock = new Date("2026-12-01T12:00:00Z");

beforeEach(async () => {
  dir = await tempDir();
  await cp(FIXTURE, dir, { recursive: true });
  store = await Store.open({ dataDir: dir, commitInterval: 3_600_000, watch: false });
  scheduler = new Scheduler({ store, now: () => clock, timeZone: "UTC" });
  server = startServer({
    store,
    scheduler,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    now: () => clock,
  });
});

afterEach(async () => {
  await scheduler?.stop();
  await server?.stop();
  await store?.close();
  await removeDir(dir);
});

async function board(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env: { BOARD_URL: server?.url.origin ?? "", BOARD_TOKEN: TOKEN },
    home: dir,
    configDir: join(dir, "config"),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function ok(...argv: string[]): Promise<string> {
  const result = await board(...argv);
  if (result.code !== 0) throw new Error(`board ${argv.join(" ")}: ${result.code} ${result.err}`);
  return result.out;
}

test("schedule new | list | show | edit | disable | enable | delete", async () => {
  expect(
    await ok(
      "schedule",
      "new",
      "dash",
      "daily",
      "--cron",
      "0 7 * * *",
      "--timezone",
      "Europe/Berlin",
      "--spawn-into",
      "todo",
      "--title",
      "Report {{date}}",
      "--label",
      "area:ops",
      "--body",
      "Write it.\n",
    ),
  ).toBe("Created schedule daily; next run 2026-12-02T06:00:00.000Z");
  const file = await readFile(join(dir, "projects/dash/schedules/daily.md"), "utf8");
  expect(file).toContain("cron: 0 7 * * *");
  expect(file).toContain("title: Report {{date}}");

  expect((await ok("schedule", "list", "dash")).split("\n")).toEqual([
    expect.stringMatching(/^ID\s+CRON\s+TIMEZONE\s+SPAWN INTO\s+NEXT RUN\s+TITLE$/),
    expect.stringMatching(
      /^daily\s+0 7 \* \* \*\s+Europe\/Berlin\s+todo\s+2026-12-02T06:00:00.000Z\s+Report \{\{date\}\}$/,
    ),
    expect.stringMatching(
      /^weekly-deps\s+0 6 \* \* 1\s+Europe\/Berlin\s+refined\s+2026-12-07T05:00:00.000Z\s+Update dependencies/,
    ),
  ]);
  const shown = await ok("schedule", "show", "dash", "daily");
  expect(shown).toContain("spawn into: todo");
  expect(shown).toContain("labels: area:ops");
  expect(shown).toContain("Write it.");
  const json = JSON.parse(await ok("--json", "schedule", "show", "dash", "daily"));
  expect(json.schedule).toMatchObject({ id: "daily", template: { type: "task" } });

  expect(
    await ok(
      "schedule",
      "edit",
      "dash",
      "daily",
      "--cron",
      "0 8 * * 1-5",
      "--clear",
      "labels,timezone",
    ),
  ).toBe("Updated schedule daily; next run 2026-12-02T08:00:00.000Z");
  const edited = JSON.parse(await ok("--json", "schedule", "show", "dash", "daily")).schedule;
  expect(edited.timezone).toBeUndefined();
  expect(edited.template.labels).toBeUndefined();

  expect(await ok("schedule", "disable", "dash", "daily")).toBe(
    "Disabled schedule daily (disabled)",
  );
  expect(await ok("schedule", "enable", "dash", "daily")).toContain(
    "Enabled schedule daily; next run",
  );
  expect(await ok("schedule", "delete", "dash", "daily")).toBe(
    "Deleted schedule daily; the tickets it created stay",
  );
  expect((await board("schedule", "show", "dash", "daily")).code).toBe(1);
});

test("schedule errors: the engine's problems, and usage", async () => {
  const bad = await board(
    "schedule",
    "new",
    "dash",
    "x",
    "--cron",
    "0 7 * * 9",
    "--spawn-into",
    "nowhere",
    "--title",
    "X",
  );
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("invalid_schedule");
  expect(bad.err).toContain("cron: invalid cron expression");
  expect(bad.err).toContain("spawn_into: must be a state");

  expect((await board("schedule", "new", "dash", "x", "--cron", "0 7 * * *")).code).toBe(2);
  expect((await board("schedule", "edit", "dash", "weekly-deps")).code).toBe(2);
  expect((await board("schedule", "edit", "dash", "weekly-deps", "--enabled", "maybe")).code).toBe(
    2,
  );
  expect((await board("schedule", "frobnicate")).code).toBe(2);
  const help = await board("schedule", "--help");
  expect(help.code).toBe(0);
  expect(help.out).toContain("board schedule new <project> <id>");
});
